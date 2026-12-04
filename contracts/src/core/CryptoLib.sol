// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {Point, KeyProof, HandState, ShareBatch} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, CardSlot, Deps} from "./Types.sol";
import {ShareOps} from "./ShareOps.sol";
import {HandOps} from "./HandOps.sol";
import {KeyOps} from "./KeyOps.sol";
import {G1} from "./G1.sol";
import {Ctx} from "./Ctx.sol";
import {SettlementLib} from "./SettlementLib.sol";

/// @title Keys, deck chain and shuffle rounds, decryption shares and card reveal
///        (docs/PROTOCOL.md sections 6.1 to 6.8, docs/ARCHITECTURE.md section 5).
/// @notice Linked library; runs in the core's storage context.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - calls-loop: loops are bounded (at most 9 seats or 5 cards) and call only the bank or CardTable.
///         - reentrancy-events: every external call is a STATICCALL (verifiers, CardTable), a DELEGATECALL
///           into the core's own linked libraries, or a call to the bank bound to this core, which does not
///           call back.
///         - require-revert-in-loop: a batch (share batch, constructor list) is rejected as a whole.
///         - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), masks of those, timestamps
///           and block numbers (fit uint32/uint64), amounts bounded by the uint96 caps of section 4.1.

library CryptoLib {
    // ------------------------------------------------------------------ KeyGen (section 6.1)

    /// @notice `pk` with a key proof in the `hand` domain.
    function submitKey(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        Point calldata pk,
        KeyProof calldata proof
    ) external {
        Hand storage h = t.hand;
        if (h.state != HandState.KeyGen) revert ITrustPoker.WrongState();
        uint8 i = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(i);
        if (h.keyMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
        uint8 seat = h.roster[i];
        KeyOps.verifyKey(
            deps, Ctx.compute(Ctx.DOMAIN_HAND, tableId, t.handId, seat, t.seats[seat].owner), pk, proof
        );
        KeyOps.checkUnique(h.pk, h.keyMask, h.n, pk);
        G1.storeCd(h.pk[i], pk);
        uint16 keys = h.keyMask | b;
        h.keyMask = keys;
        h.pendingMask &= ~b;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.KeySubmitted(tableId, t.handId, seat, pk);
        if (keys == HandOps.all(h.n)) _jointKey(t, tableId);
    }

    /// @notice After the last key: J = sum of the hand keys, J != O. The deck chain is already D0
    ///         (set by `startHand`), so round 0 is bound to deck_0.
    function _jointKey(Table storage t, uint256 tableId) private {
        Hand storage h = t.hand;
        Point memory J = KeyOps.jointKey(h.pk, h.n);
        G1.store(h.J, J);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.JointKeyReady(tableId, t.handId, J);
        _enterShuffleRound(t, tableId, 0);
    }

    // ------------------------------------------------------------------ Shuffle (section 6.2)

    function _enterShuffleRound(Table storage t, uint256 tableId, uint8 r) private {
        Hand storage h = t.hand;
        h.state = HandState.Shuffle;
        h.shuffleRound = r;
        uint16 b = HandOps.bit(r);
        h.obligedMask = b;
        h.pendingMask = b;
        HandOps.arm(t, tableId, t.params.timeouts.shuffleRound);
    }

    /// @notice Roster index of the caller, who must shuffle round `round`.
    function _shuffler(Table storage t, bool last) private view returns (uint8 r) {
        Hand storage h = t.hand;
        if (h.state != HandState.Shuffle) revert ITrustPoker.WrongState();
        r = h.shuffleRound;
        if ((r == h.n - 1) != last) revert ITrustPoker.WrongState();
        if (HandOps.rosterIndex(t, msg.sender) != r) revert ITrustPoker.NotYourTurn();
    }

    /// @notice The round of roster index `r`: input deck against the chain, shuffle proof with the
    ///         shuffler's shuffle-domain context and the hand's `J`. Returns `DeckHash(deckOut)`.
    function _verifyRound(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 r,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) private view returns (bytes32) {
        return KeyOps.verifyRound(
            deps, _shuffleCtx(t, tableId, r), G1.load(t.hand.J), t.hand.deckChain, deckIn, deckOut, proof
        );
    }

    function _shuffleCtx(Table storage t, uint256 tableId, uint8 r) private view returns (bytes32) {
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
        uint8 r = _shuffler(t, false);
        t.hand.deckChain = _verifyRound(t, deps, tableId, r, deckIn, deckOut, proof);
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
        uint8 r = _shuffler(t, true);
        Hand storage h = t.hand;
        h.deckChain = _verifyRound(t, deps, tableId, r, deckIn, deckOut, proof);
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

    // ------------------------------------------------------------------ shares (sections 6.4 to 6.8)

    /// @notice Decryption shares of the caller in `DealHole`, `Reveal`, `Runout` or `Showdown`.
    ///         The batches must cover exactly the caller's owed set. A contender's share in phases
    ///         with a designated contender first fixes the draw (section 6.11), which reverts
    ///         `DesignationPending` in the block that entered the state.
    function submitShares(Table storage t, Deps memory deps, uint256 tableId, ShareBatch[] calldata batches)
        external
    {
        Hand storage h = t.hand;
        HandState s = h.state;
        if (
            s != HandState.DealHole && s != HandState.Reveal && s != HandState.Runout
                && s != HandState.Showdown
        ) {
            revert ITrustPoker.WrongState();
        }
        uint8 i = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(i);
        if (h.foldedMask & b == 0) HandOps.resolveDesignation(t, tableId);
        if (h.pendingMask & b == 0) {
            if (h.obligedMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
            revert ITrustPoker.NotObligated();
        }
        uint32 owedSet = HandOps.rawOwed(t, i);
        _acceptShares(t, deps, tableId, i, owedSet, batches);
        h.pendingMask &= ~b;

        if (s == HandState.Reveal || s == HandState.Runout) {
            // Section 6.6: a folded holder that delivered every unrevealed community card is released.
            if (h.foldedMask & b != 0 && HandOps.lacking(t, HandOps.unrevealed(t), i) == 0) {
                h.releasedMask |= b;
            }
            if (ShareOps.revealCommunity(t, deps.cardTable, tableId, owedSet)) {
                SettlementLib.voidHand(t, deps, tableId);
                return;
            }
        }
        HandOps.advance(t, tableId);
    }

    /// @notice Release shares carried by a fold (section 6.5): exactly every unrevealed community
    ///         card, so a voluntary fold is always released (`BadCardSet` otherwise). Called by
    ///         `BettingLib.foldWithRelease` after the fold of roster index `i`.
    function acceptRelease(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 i,
        ShareBatch[] calldata batches
    ) external {
        uint32 owedSet = HandOps.lacking(t, HandOps.unrevealed(t), i);
        if (owedSet != 0 || batches.length != 0) _acceptShares(t, deps, tableId, i, owedSet, batches);
        t.hand.releasedMask |= HandOps.bit(i);
    }

    /// @notice Shares of roster index `i` (`P = pk_i`) for exactly `owedSet`; emits `SharesSubmitted`.
    function _acceptShares(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 i,
        uint32 owedSet,
        ShareBatch[] calldata batches
    ) private {
        ShareOps.Submission memory sub;
        sub.i = i;
        sub.owed = owedSet;
        sub.p = G1.load(t.hand.pk[i]);
        ShareOps.accept(t, deps, sub, batches);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.SharesSubmitted(tableId, t.handId, t.hand.roster[i], sub.cards, sub.ds);
    }
}
