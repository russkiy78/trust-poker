// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {Point, HandKeys, HandState, NextHandView, TableMode} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Prep, CardSlot, Deps, D0} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {KeyOps} from "./KeyOps.sol";
import {G1} from "./G1.sol";
import {Ctx} from "./Ctx.sol";

/// @title Keys and shuffle rounds: the hand's own (docs/PROTOCOL.md sections 6.1, 6.2) and the
///        preparation of the next hand (section 6.10).
/// @notice While hand `h` is played, its participants submit the keys and the shuffle rounds of
///         hand `h+1` here. The checks are those of the hand's own key generation and shuffle
///         (`submitKey`, `submitShuffle`, `submitShuffleLast`), made against the preparation's
///         roster, keys and commitment instead of the hand's. Nothing in the preparation arms a
///         deadline, creates an obligation or touches the current hand (inv. 15); `startHand`
///         calls `adopt`, which takes over what is usable.
/// @dev Linked library; runs in the core's storage context.
///
///      Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///      - reentrancy-events: every external call is a STATICCALL to a verifier.
///      - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), block numbers (fit uint64).
///      - require-revert-in-loop: a key is rejected as a whole.
library PrepLib {
    /// @notice A preparation opened more than this many blocks before `startHand` is discarded
    ///         (protocol §6.10).
    uint256 internal constant MAX_AGE_BLOCKS = 10_000;

    // ------------------------------------------------------------------ the hand's keys (section 6.1)

    /// @notice Strict hand: the hand key with a key proof in the `hand` domain, no board key, no
    ///         escrow. Resilient hand: also the board key with a key proof in the `escrow` domain and
    ///         its escrow (section 6.13).
    function submitKey(Table storage t, Deps memory deps, uint256 tableId, HandKeys calldata k) external {
        Hand storage h = t.hand;
        if (h.state != HandState.KeyGen) revert ITrustPoker.WrongState();
        uint8 i = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(i);
        if (h.keyMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
        uint8 seat = h.roster[i];
        bool res = h.resilient;
        {
            address owner = t.seats[seat].owner;
            uint64 handId = t.handId;
            h.escrowHash[i] = KeyOps.verifyKeys(
                deps,
                Ctx.compute(Ctx.DOMAIN_HAND, tableId, handId, seat, owner),
                Ctx.compute(Ctx.DOMAIN_ESCROW, tableId, handId, seat, owner),
                k,
                h.n,
                res
            );
        }
        KeyOps.checkUnique(h.pk, h.bpk, h.keyMask, h.n, k, res);
        G1.storeCd(h.pk[i], k.pk);
        if (res) G1.storeCd(h.bpk[i], k.bpk);
        uint16 keys = h.keyMask | b;
        h.keyMask = keys;
        h.pendingMask &= ~b;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.KeySubmitted(tableId, t.handId, seat, k.pk, k.bpk, k.escrow);
        if (keys == HandOps.all(h.n)) _handJointKey(t, tableId);
    }

    /// @notice After the last key: `J = Σ Q`, `J ≠ O`, `Σ bpk ≠ O`. The deck chain is already D0
    ///         (set by `startHand`), so round 0 is bound to deck_0.
    function _handJointKey(Table storage t, uint256 tableId) private {
        Hand storage h = t.hand;
        Point memory J = KeyOps.jointKey(h.pk, h.bpk, h.n, h.resilient);
        G1.store(h.J, J);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.JointKeyReady(tableId, t.handId, J);
        _enterShuffleRound(t, tableId, 0);
    }

    // ------------------------------------------------------------------ the hand's shuffle (section 6.2)

    function _enterShuffleRound(Table storage t, uint256 tableId, uint8 r) private {
        Hand storage h = t.hand;
        h.state = HandState.Shuffle;
        h.shuffleRound = r;
        uint16 b = HandOps.bit(r);
        h.obligedMask = b;
        h.pendingMask = b;
        HandOps.arm(t, tableId, t.params.timeouts.shuffleRound);
    }

    /// @notice Roster index of the caller, who must shuffle the hand's current round.
    function _handShuffler(Table storage t, bool last) private view returns (uint8 r) {
        Hand storage h = t.hand;
        if (h.state != HandState.Shuffle) revert ITrustPoker.WrongState();
        r = h.shuffleRound;
        if ((r == h.n - 1) != last) revert ITrustPoker.WrongState();
        if (HandOps.rosterIndex(t, msg.sender) != r) revert ITrustPoker.NotYourTurn();
    }

    /// @notice The round of roster index `r`: input deck against the chain, shuffle proof with the
    ///         shuffler's shuffle-domain context and the hand's `J`. Returns `DeckHash(deckOut)`.
    function _verifyHandRound(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 r,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) private view returns (bytes32) {
        return KeyOps.verifyRound(
            deps, _handShuffleCtx(t, tableId, r), G1.load(t.hand.J), t.hand.deckChain, deckIn, deckOut, proof
        );
    }

    function _handShuffleCtx(Table storage t, uint256 tableId, uint8 r) private view returns (bytes32) {
        uint8 seat = t.hand.roster[r];
        return Ctx.compute(Ctx.DOMAIN_SHUFFLE, tableId, t.handId, seat, t.seats[seat].owner);
    }

    /// @notice Rounds 0 .. n-2 (section 6.2).
    function submitShuffle(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        uint8 r = _handShuffler(t, false);
        t.hand.deckChain = _verifyHandRound(t, deps, tableId, r, deckIn, deckOut, proof);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.ShuffleRound(tableId, t.handId, r, deckOut);
        _enterShuffleRound(t, tableId, r + 1);
    }

    /// @notice Round n-1: the final deck's hole and community cards are stored (burn and unused
    ///         cards are never decrypted).
    function submitShuffleLast(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        uint8 r = _handShuffler(t, true);
        Hand storage h = t.hand;
        h.deckChain = _verifyHandRound(t, deps, tableId, r, deckIn, deckOut, proof);
        uint32 stored = HandOps.storedMask(h.n);
        for (uint256 idx = 0; stored >> idx != 0; ++idx) {
            if ((stored >> idx) & 1 == 0) continue;
            CardSlot storage c = h.cards[idx];
            G1.storeCd(c.c1, deckOut[2 * idx]);
            G1.storeCd(c.c2, deckOut[2 * idx + 1]);
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.DeckFinal(tableId, t.handId);
        h.shuffleRound = r + 1;
        HandOps.enterShareState(t, tableId, HandState.DealHole);
    }

    // ------------------------------------------------------------------ window and participants

    /// @notice Preparation calls name the hand they prepare; they are accepted for hand
    ///         `t.handId + 1` while hand `t.handId` is past its deal (or `Idle` after it).
    function _window(Table storage t, uint64 handId) private view {
        uint64 current = t.handId;
        if (current == 0) revert ITrustPoker.WrongState();
        if (handId != current + 1) revert ITrustPoker.StaleAction();
        HandState s = t.hand.state;
        if (s == HandState.KeyGen || s == HandState.Shuffle || s == HandState.DealHole) {
            revert ITrustPoker.WrongState();
        }
    }

    /// @notice keccak256 chain of `(seat, owner, encPk)` over `roster[0 .. n)`: the occupants a
    ///         preparation is made for, with the seat keys its escrows are encrypted to (section 6.10).
    function fingerprint(Table storage t, uint8[9] memory roster, uint256 n)
        internal
        view
        returns (bytes32 f)
    {
        for (uint256 i; i < n; ++i) {
            uint8 s = roster[i];
            f = keccak256(abi.encode(f, s, t.seats[s].owner, G1.load(t.seats[s].encPk)));
        }
    }

    /// @notice Opens the preparation of `handId` for the participants of the current hand, whose
    ///         current fingerprint is `f`.
    function _open(Table storage t, uint64 handId, bytes32 f) private {
        Prep storage p = t.prep;
        Hand storage h = t.hand;
        uint256 n = h.n;
        uint16 players = 0;
        for (uint256 i; i < n; ++i) {
            players |= HandOps.bit(h.roster[i]);
        }
        p.handId = handId;
        // forge-lint: disable-next-line(unsafe-typecast)
        p.startBlock = uint64(block.number);
        p.players = players;
        p.keyMask = 0;
        // forge-lint: disable-next-line(unsafe-typecast)
        p.n = uint8(n);
        p.round = 0;
        p.ready = false;
        p.resilient = t.params.mode == TableMode.Resilient && n >= 3;
        p.fingerprint = f;
        p.roster = h.roster;
        p.deckChain = D0;
    }

    /// @notice Roster index in the preparation of the seat operated by the caller.
    function index(Table storage t) internal view returns (uint8) {
        uint8 s = t.seatOf[msg.sender];
        if (s == 0) revert ITrustPoker.NotObligated();
        uint8 seat = s - 1;
        uint16 players = t.prep.players;
        if (players & HandOps.bit(seat) == 0) revert ITrustPoker.NotObligated();
        if (t.seats[seat].operator != msg.sender) revert ITrustPoker.NotOperator();
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(HandOps.count(players & (HandOps.bit(seat) - 1)));
    }

    // ------------------------------------------------------------------ the next hand's keys (section 6.1)

    /// @notice The keys of hand `handId` for the preparation (`submitKey` of section 6.1 with the
    ///         preparation's roster): the hand key and, if the preparation is resilient, the board
    ///         key with its escrow. The first submission, or the first after the participants
    ///         changed, opens the preparation.
    function submitNextKey(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        bytes32 participants,
        HandKeys calldata k
    ) external {
        _window(t, handId);
        Prep storage p = t.prep;
        {
            // The key was made for the participants `participants` (its §11 derivation uses them):
            // never accepted for other occupants.
            Hand storage h = t.hand;
            bytes32 f = fingerprint(t, h.roster, h.n);
            if (participants != f) revert ITrustPoker.StaleAction();
            if (p.handId != handId || p.fingerprint != f) _open(t, handId, f);
        }
        uint8 i = index(t);
        uint16 b = HandOps.bit(i);
        if (p.keyMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
        bool res = p.resilient;
        p.escrowHash[i] = KeyOps.verifyKeys(
            deps,
            _ctx(t, Ctx.DOMAIN_HAND, tableId, handId, i),
            _ctx(t, Ctx.DOMAIN_ESCROW, tableId, handId, i),
            k,
            p.n,
            res
        );
        KeyOps.checkUnique(p.pk, p.bpk, p.keyMask, p.n, k, res);
        G1.storeCd(p.pk[i], k.pk);
        if (res) G1.storeCd(p.bpk[i], k.bpk);
        uint16 keys = p.keyMask | b;
        p.keyMask = keys;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.KeySubmitted(tableId, handId, p.roster[i], k.pk, k.bpk, k.escrow);
        if (keys == HandOps.all(p.n)) _jointKey(p, tableId, handId);
    }

    /// @notice Proof context of roster index `i` of the preparation in hand `handId` (section 1).
    function _ctx(Table storage t, bytes32 domain, uint256 tableId, uint64 handId, uint8 i)
        private
        view
        returns (bytes32)
    {
        uint8 seat = t.prep.roster[i];
        return Ctx.compute(domain, tableId, handId, seat, t.seats[seat].owner);
    }

    /// @notice After the last prepared key: `J_next = Σ Q`, not O (and `Σ bpk ≠ O`).
    function _jointKey(Prep storage p, uint256 tableId, uint64 handId) private {
        Point memory J = KeyOps.jointKey(p.pk, p.bpk, p.n, p.resilient);
        G1.store(p.J, J);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.JointKeyReady(tableId, handId, J);
    }

    // ------------------------------------------------------------------ the next hand's shuffle (section 6.2)

    /// @notice Roster index of the caller, who must shuffle the next prepared round: the
    ///         preparation is open for `handId` with unchanged participants, every key is in, the
    ///         deck is not final, and the round is (or is not) the last as `last` says.
    function _shuffler(Table storage t, uint64 handId, bool last) private view returns (uint8 r) {
        _window(t, handId);
        Prep storage p = t.prep;
        if (p.handId != handId || p.keyMask != HandOps.all(p.n) || p.ready) revert ITrustPoker.WrongState();
        if (p.fingerprint != fingerprint(t, p.roster, p.n)) revert ITrustPoker.WrongState();
        r = p.round;
        if ((r == p.n - 1) != last) revert ITrustPoker.WrongState();
        if (index(t) != r) revert ITrustPoker.NotYourTurn();
    }

    /// @notice The prepared round of roster index `r`: input deck against the preparation's chain,
    ///         shuffle proof with `J_next` and the shuffler's shuffle-domain context for `handId`.
    function _verifyRound(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        uint8 r,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) private view returns (bytes32) {
        return KeyOps.verifyRound(
            deps,
            _ctx(t, Ctx.DOMAIN_SHUFFLE, tableId, handId, r),
            G1.load(t.prep.J),
            t.prep.deckChain,
            deckIn,
            deckOut,
            proof
        );
    }

    /// @notice Prepared rounds 0 .. n-2: as `submitShuffle` with `J_next` and the
    ///         preparation's deck chain.
    function submitNextShuffle(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        uint8 r = _shuffler(t, handId, false);
        Prep storage p = t.prep;
        p.deckChain = _verifyRound(t, deps, tableId, handId, r, deckIn, deckOut, proof);
        p.round = r + 1;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.ShuffleRound(tableId, handId, r, deckOut);
    }

    /// @notice The last prepared round: as `submitShuffleLast`; the stored cards of the
    ///         final deck go to the preparation, not to the current hand. `DeckFinal` is emitted
    ///         when the deck is adopted.
    function submitNextShuffleLast(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        uint8 r = _shuffler(t, handId, true);
        Prep storage p = t.prep;
        p.deckChain = _verifyRound(t, deps, tableId, handId, r, deckIn, deckOut, proof);
        uint32 stored = HandOps.storedMask(p.n);
        for (uint256 idx = 0; stored >> idx != 0; ++idx) {
            if ((stored >> idx) & 1 == 0) continue;
            G1.storeCd(p.deck[2 * idx], deckOut[2 * idx]);
            G1.storeCd(p.deck[2 * idx + 1], deckOut[2 * idx + 1]);
        }
        p.round = r + 1;
        p.ready = true;
    }

    // ------------------------------------------------------------------ adoption (section 6.10)

    /// @notice Called by `startHand` after the roster, the reset and the blinds of the new hand
    ///         (`t.handId` is already the new hand, its state not yet set). Adopts the preparation
    ///         if it was made for this hand, these participants and their current occupants, enters
    ///         the state that follows from it as if its submissions had been made in this hand, and
    ///         arms that state's deadline; returns false (nothing entered) otherwise. Ends the
    ///         preparation either way.
    function adopt(Table storage t, uint256 tableId) external returns (bool) {
        Prep storage p = t.prep;
        Hand storage h = t.hand;
        uint64 handId = t.handId;
        uint256 n = h.n;
        // An old preparation (the table waited) is not adopted: the hand's events would start far
        // back, beyond what clients page through comfortably.
        bool usable = p.handId == handId && p.n == n && p.resilient == h.resilient && p.keyMask != 0
            && block.number - p.startBlock <= MAX_AGE_BLOCKS;
        p.handId = 0;
        if (usable) {
            uint8[9] memory roster = h.roster;
            for (uint256 i; i < n; ++i) {
                if (p.roster[i] != roster[i]) usable = false;
            }
            if (usable && p.fingerprint != fingerprint(t, roster, n)) usable = false;
        }
        if (!usable) return false;

        h.startBlock = p.startBlock;
        uint16 keys = p.keyMask;
        for (uint256 i; i < n; ++i) {
            if (keys & HandOps.bit(i) == 0) continue;
            G1.copy(h.pk[i], p.pk[i]);
            if (h.resilient) G1.copy(h.bpk[i], p.bpk[i]);
            h.escrowHash[i] = p.escrowHash[i];
        }
        h.keyMask = keys;
        uint16 everyone = HandOps.all(n);
        if (keys != everyone) {
            // `KeyGen` with the prepared keys submitted (`startHand` set every seat obliged).
            h.state = HandState.KeyGen;
            h.pendingMask = everyone & ~keys;
            HandOps.arm(t, tableId, t.params.timeouts.keyGen);
            return true;
        }
        G1.copy(h.J, p.J);
        h.deckChain = p.deckChain;
        uint8 r = p.round;
        h.shuffleRound = r;
        if (!p.ready) {
            h.state = HandState.Shuffle;
            uint16 b = HandOps.bit(r);
            h.obligedMask = b;
            h.pendingMask = b;
            HandOps.arm(t, tableId, t.params.timeouts.shuffleRound);
            return true;
        }
        uint32 stored = HandOps.storedMask(n);
        for (uint256 idx = 0; stored >> idx != 0; ++idx) {
            if ((stored >> idx) & 1 == 0) continue;
            CardSlot storage c = h.cards[idx];
            G1.copy(c.c1, p.deck[2 * idx]);
            G1.copy(c.c2, p.deck[2 * idx + 1]);
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.DeckFinal(tableId, handId);
        HandOps.enterShareState(t, tableId, HandState.DealHole);
        return true;
    }

    // ------------------------------------------------------------------ view

    /// @notice The preparation of hand `t.handId + 1`, if one is open (`handId` 0 otherwise).
    function nextHandView(Table storage t) external view returns (NextHandView memory v) {
        Prep storage p = t.prep;
        uint64 handId = p.handId;
        if (handId == 0 || handId != t.handId + 1) return v;
        uint256 n = p.n;
        v.handId = handId;
        v.startBlock = p.startBlock;
        v.n = p.n;
        v.resilient = p.resilient;
        v.keyMask = p.keyMask;
        v.round = p.round;
        v.ready = p.ready;
        v.J = G1.load(p.J);
        v.deckChain = p.deckChain;
        uint8[9] memory roster = p.roster;
        v.roster = new uint8[](n);
        for (uint256 i; i < n; ++i) {
            v.roster[i] = roster[i];
        }
        v.fingerprintMatches = p.fingerprint == fingerprint(t, roster, n);
    }
}
