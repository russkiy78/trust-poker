// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {IBank} from "../interfaces/IBank.sol";
import {HandState, Street, Action, SeatStatus} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Seat, CardSlot, SettleKind, Paid, NONE} from "./Types.sol";
import {OpenTables} from "./OpenTables.sol";

/// @title Shared internal logic of the hand state machine.
/// @notice Masks, deck layout, owed card sets (docs/ARCHITECTURE.md section 7.1), deadlines,
///         betting (docs/PROTOCOL.md section 7), the transition loop `advance` (ARCHITECTURE
///         section 7.2), penalties and seat vacating. Internal functions only: each linked
///         library compiles in the parts it uses.
///
///         Notation: roster bit `i` = `1 << i`; deck-index sets are `uint32` masks with bit
///         `idx` = deck index `idx`.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - calls-loop: loops are bounded (at most 9 seats or 5 cards) and call only the bank or CardTable.
///         - reentrancy-events: every external call is a STATICCALL (verifiers, CardTable), a DELEGATECALL
///           into the core's own linked libraries, or a call to the bank bound to this core, which does not
///           call back.
///         - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), masks of those, timestamps
///           and block numbers (fit uint32/uint64), amounts bounded by the uint96 caps of section 4.1.
library HandOps {
    // ------------------------------------------------------------------ masks

    function bit(uint256 i) internal pure returns (uint16) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(1 << i);
    }

    /// @notice Mask of roster indices 0..n-1.
    function all(uint256 n) internal pure returns (uint16) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16((1 << n) - 1);
    }

    function count(uint16 m) internal pure returns (uint256 c) {
        while (m != 0) {
            m &= m - 1;
            ++c;
        }
    }

    function lowest(uint16 m) internal pure returns (uint8 i) {
        while (m & 1 == 0) {
            m >>= 1;
            ++i;
        }
    }

    // ------------------------------------------------------------------ lookups

    /// @notice Seat owned or operated by `account` (seat management, PROTOCOL section 4.2);
    ///         reverts `NotSeated`.
    function managedSeat(Table storage t, address account) internal view returns (uint8) {
        uint8 s = t.seatOf[account];
        if (s == 0) revert ITrustPoker.NotSeated();
        return s - 1;
    }

    /// @notice Roster index of the seat operated by `account` in the current hand (all game
    ///         calls go through the operator, section 4.5). Reverts `NotObligated` if `account`
    ///         is tied to no seat in the hand, `NotOperator` if it owns but does not operate it.
    /// @dev Callers check that a hand is in progress (`rosterPos` is stale in `Idle`).
    function rosterIndex(Table storage t, address account) internal view returns (uint8) {
        uint8 s = t.seatOf[account];
        if (s == 0) revert ITrustPoker.NotObligated();
        uint8 r = t.hand.rosterPos[s - 1];
        if (r == 0) revert ITrustPoker.NotObligated();
        if (t.seats[s - 1].operator != account) revert ITrustPoker.NotOperator();
        return r - 1;
    }

    /// @notice True if `seat` takes part in the hand in progress.
    function inHand(Table storage t, uint256 seat) internal view returns (bool) {
        return t.hand.state != HandState.Idle && t.hand.rosterPos[seat] != 0;
    }

    // ------------------------------------------------------------------ deck layout (section 6.3)

    /// @notice Deck index of community card `k` (0..2 flop, 3 turn, 4 river).
    function communityIndex(uint256 n, uint256 k) internal pure returns (uint256) {
        if (k < 3) return 2 * n + 1 + k;
        return k == 3 ? 2 * n + 5 : 2 * n + 7;
    }

    /// @notice Board position (0..4) of a community deck index.
    function boardPos(uint256 n, uint256 idx) internal pure returns (uint256) {
        if (idx <= 2 * n + 3) return idx - 2 * n - 1;
        return idx == 2 * n + 5 ? 3 : 4;
    }

    function communityMask(uint256 n) internal pure returns (uint32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32((7 << (2 * n + 1)) | (1 << (2 * n + 5)) | (1 << (2 * n + 7)));
    }

    /// @notice Deck indices of all hole cards, 0 .. 2n-1.
    function holesMask(uint256 n) internal pure returns (uint32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32((1 << (2 * n)) - 1);
    }

    /// @notice Hole cards of roster index `i`: deck indices `i` and `i + n`.
    function holeMask(uint256 n, uint256 i) internal pure returns (uint32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32((1 << i) | (1 << (i + n)));
    }

    /// @notice Deck indices revealed on street `s`.
    function streetMask(uint256 n, Street s) internal pure returns (uint32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        if (s == Street.Flop) return uint32(7 << (2 * n + 1));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (s == Street.Turn) return uint32(1 << (2 * n + 5));
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(1 << (2 * n + 7));
    }

    /// @notice Deck indices whose ciphertexts are stored: hole and community cards (burn
    ///         cards are never decrypted).
    function storedMask(uint256 n) internal pure returns (uint32) {
        return holesMask(n) | communityMask(n);
    }

    // ------------------------------------------------------------------ card state

    /// @notice Share mask and card id of deck index `idx` in the current hand.
    function cardMeta(Table storage t, uint256 idx) internal view returns (uint16 mask, uint8 cardId) {
        CardSlot storage c = t.hand.cards[idx];
        if (c.tag != t.handId) return (0, 0);
        return (c.mask, c.cardId);
    }

    /// @notice Unrevealed community cards (U).
    function unrevealed(Table storage t) internal view returns (uint32 u) {
        uint256 n = t.hand.n;
        uint8[5] memory board = t.hand.board;
        for (uint256 k; k < 5; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            if (board[k] == 0) u |= uint32(1 << communityIndex(n, k));
        }
    }

    /// @notice Cards of `set` whose accumulator lacks the share of roster index `i`.
    function lacking(Table storage t, uint32 set, uint256 i) internal view returns (uint32 out) {
        uint16 b = bit(i);
        for (uint256 idx = 0; set >> idx != 0; ++idx) {
            if ((set >> idx) & 1 == 0) continue;
            (uint16 mask,) = cardMeta(t, idx);
            // forge-lint: disable-next-line(unsafe-typecast)
            if (mask & b == 0) out |= uint32(1 << idx);
        }
    }

    /// @notice The `k`-th set bit (from 0) of `m`; `m` has more than `k` bits.
    function nth(uint16 m, uint256 k) internal pure returns (uint8) {
        for (; k != 0; --k) {
            m &= m - 1;
        }
        return lowest(m);
    }

    // ------------------------------------------------------------------ owed sets (ARCHITECTURE 7.1)

    /// @notice Cards roster index `i` owes in the current share state, ignoring whether the
    ///         obligation is open in the current phase (`pendingMask`). After the deal the set
    ///         shrinks as the seat's shares arrive, so it is empty once fulfilled. Community cards
    ///         are owed only by holders of the current deck (section 6); non-folded seats always
    ///         are holders. An offender owes nothing after its failure (its shares are recovered in
    ///         a resilient hand, section 8.11; it holds no new deck, section 9.1).
    function rawOwed(Table storage t, uint256 i) internal view returns (uint32) {
        Hand storage h = t.hand;
        uint16 b = bit(i);
        uint256 n = h.n;
        HandState s = h.state;
        if (s == HandState.DealHole) {
            // The other players' hole cards; in a resilient hand also the hand-key parts of the
            // community cards (section 6.4).
            uint32 holes = holesMask(n) & ~holeMask(n, i);
            return h.resilient ? holes | communityMask(n) : holes;
        }
        if (h.offenderMask & b != 0) return 0;
        bool folded = h.foldedMask & b != 0;
        if (s == HandState.Showdown || (s == HandState.Runout && h.runoutHands)) {
            // Own hole cards, from every non-folded player (sections 6.7 step 2, 6.8).
            return folded ? 0 : lacking(t, holeMask(n, i), i);
        }
        if (s != HandState.Reveal && s != HandState.Runout) return 0;
        if (h.holders & b == 0) return 0;
        if (!folded) {
            // `Reveal`: the street's cards; `Runout` step 1: every unrevealed community card.
            return lacking(t, s == HandState.Reveal ? streetMask(n, h.street) : unrevealed(t), i);
        }
        // A folded holder releases every unrevealed community card once (sections 6.5, 6.6).
        return h.releasedMask & b != 0 ? 0 : lacking(t, unrevealed(t), i);
    }

    /// @notice Cards roster index `i` still owes now.
    function owed(Table storage t, uint256 i) internal view returns (uint32) {
        return t.hand.pendingMask & bit(i) == 0 ? 0 : rawOwed(t, i);
    }

    // ------------------------------------------------------------------ recovery (section 8.11)

    /// @notice Cards whose share of the recovered seat is recovered now: the first deck's unrevealed
    ///         community cards lacking it, in `Reveal` and `Runout` step 1; none without a recovered
    ///         seat, after a new deck, or once every share is in.
    function recoveryCards(Table storage t) internal view returns (uint32) {
        Hand storage h = t.hand;
        uint8 d = h.recovered;
        if (d == NONE || h.deckGen != 0 || !communityState(h)) return 0;
        return lacking(t, unrevealed(t), d);
    }

    /// @notice Cards of `set` whose recovery accumulator lacks helper `j`.
    function recLacking(Table storage t, uint32 set, uint256 j) internal view returns (uint32 out) {
        uint16 b = bit(j);
        uint64 handId = t.handId;
        for (uint256 idx = 0; set >> idx != 0; ++idx) {
            if ((set >> idx) & 1 == 0) continue;
            CardSlot storage c = t.hand.cards[idx];
            uint16 recMask = c.tag == handId ? c.recMask : 0;
            // forge-lint: disable-next-line(unsafe-typecast)
            if (recMask & b == 0) out |= uint32(1 << idx);
        }
    }

    /// @notice Recovery cards helper `j` still owes now (its obligation open in the current phase).
    function recOwed(Table storage t, uint256 j) internal view returns (uint32) {
        if (t.hand.recPendingMask & bit(j) == 0) return 0;
        return recLacking(t, recoveryCards(t), j);
    }

    /// @notice Starts the recovery of roster index `i`, the only offender of the hand's first failure
    ///         (sections 8.10, 8.11), folded and penalized by the caller with at least two contenders
    ///         left. The designation (section 6.11) stays if it did not fail and three or more
    ///         contenders are left, is drawn again from this block if it failed, and lapses with two;
    ///         then the obligations open again from phase A and the deadline is armed.
    function startRecovery(Table storage t, uint256 tableId, uint8 i) internal {
        Hand storage h = t.hand;
        h.recovered = i;
        if (count(contenders(h)) < 3) {
            h.designate = false;
            h.designated = NONE;
        } else if (!h.designate || h.designated == i || h.designated == NONE) {
            h.designate = true;
            h.designated = NONE;
            // forge-lint: disable-next-line(unsafe-typecast)
            h.phaseBlock = uint64(block.number);
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.RecoveryStarted(tableId, t.handId, h.roster[i], recoveryCards(t));
        _openFrom(t, TIER_A);
        _armShare(t, tableId);
    }

    /// @notice Non-folded seats: the players that can still win the pot (section 6, contenders).
    function contenders(Hand storage h) internal view returns (uint16) {
        return all(h.n) & ~h.foldedMask;
    }

    // ------------------------------------------------------------------ liability (section 8.12)

    /// @notice The pot: every contribution and dead small blind of the hand (section 10.2).
    function pot(Table storage t) internal view returns (uint256 p) {
        Hand storage h = t.hand;
        uint256 n = h.n;
        for (uint256 i; i < n; ++i) {
            p += h.contribution[i];
        }
        p += count(h.posters) * uint256(t.params.smallBlind);
    }

    /// @notice `L = max(P_mid, ⌈α·pot/100⌉)` (section 8.12); 0 at a table without dynamic penalties.
    function liability(Table storage t) internal view returns (uint256 l) {
        uint256 alpha = t.params.dynamicPenalty;
        if (alpha == 0) return 0;
        l = (alpha * pot(t) + 99) / 100;
        uint256 pMid = t.params.penalties.mid;
        if (l < pMid) l = pMid;
    }

    /// @notice Cover of roster index `i` for liability `l > 0` (section 6.11): how many quarters of
    ///         `l` its bond and stack pay, at most 4.
    function cover(Table storage t, uint256 i, uint256 l) internal view returns (uint8) {
        Seat storage seat = t.seats[t.hand.roster[i]];
        uint256 q = 4 * (uint256(seat.bond) + seat.stack) / l;
        // forge-lint: disable-next-line(unsafe-typecast)
        return q >= 4 ? 4 : uint8(q);
    }

    // ------------------------------------------------------------------ phases and tiers (sections 6, 6.8, 6.11)

    /// @dev Phase A: the folded holders' obligations.
    uint8 internal constant TIER_A = 0;
    /// @dev Phase B. `TIER_OPENER`: the opener's step of `Showdown`. `TIER_COVER + c`: the contenders
    ///      of cover `c` (0 .. 4) at a table with dynamic penalties while a contender is designated.
    ///      `TIER_ALL`: every contender but the designated one otherwise (every contender when nobody
    ///      is designated; the others' step of `Showdown`). `TIER_LAST`: the designated contender
    ///      alone. Before the draw the candidates belong to their cover's tier (`TIER_ALL` without
    ///      dynamic penalties); the draw takes the designated one out of it (`resolveDesignation`).
    uint8 internal constant TIER_OPENER = 1;
    uint8 internal constant TIER_COVER = 1;
    uint8 internal constant TIER_ALL = 5;
    uint8 internal constant TIER_LAST = 6;

    /// @notice `Reveal`, `Runout` and `Showdown` run their obligations in phases and tiers.
    function phased(Hand storage h) internal view returns (bool) {
        HandState s = h.state;
        return s == HandState.Reveal || s == HandState.Runout || s == HandState.Showdown;
    }

    /// @notice The community-card share states: `Reveal` and `Runout` step 1.
    function communityState(Hand storage h) internal view returns (bool) {
        HandState s = h.state;
        return s == HandState.Reveal || (s == HandState.Runout && !h.runoutHands);
    }

    /// @notice The liability that orders the tiers: `liability(t)` while a contender is designated,
    ///         0 otherwise (no tiers by cover).
    function tierLiability(Table storage t) internal view returns (uint256) {
        return t.hand.designate ? liability(t) : 0;
    }

    /// @notice The phase or tier of roster index `i`'s obligations in the current phased state, with
    ///         `l = tierLiability(t)`: folded seats in phase A, contenders as `TIER_*` says.
    function tierOf(Table storage t, uint256 i, uint256 l) internal view returns (uint8) {
        Hand storage h = t.hand;
        if (h.foldedMask & bit(i) != 0) return TIER_A;
        if (h.state == HandState.Showdown) return i == h.opener ? TIER_OPENER : TIER_ALL;
        if (!h.designate) return TIER_ALL;
        if (i == h.designated) return TIER_LAST;
        if (l == 0) return TIER_ALL;
        return TIER_COVER + cover(t, i, l);
    }

    /// @notice Roster indices whose obligations belong to the open phase or tier: everyone outside
    ///         the phased states.
    function phaseScope(Table storage t) internal view returns (uint16 scope) {
        Hand storage h = t.hand;
        uint256 n = h.n;
        if (!phased(h)) return all(n);
        uint8 tier = h.tier;
        uint256 l = tier == TIER_A ? 0 : tierLiability(t);
        for (uint256 i; i < n; ++i) {
            if (tierOf(t, i, l) == tier) scope |= bit(i);
        }
    }

    /// @notice Sets the obligations of the open phase or tier: every seat of its scope with a
    ///         non-empty owed set, and, while a recovery runs (section 8.11), every helper of the
    ///         scope that still lacks recovery shares. Returns both kinds together.
    function _openPhase(Table storage t) private returns (uint16) {
        Hand storage h = t.hand;
        uint16 scope = phaseScope(t);
        uint256 n = h.n;
        uint16 own;
        uint16 rec;
        uint32 cards = recoveryCards(t);
        uint8 d = h.recovered;
        for (uint256 i; i < n; ++i) {
            uint16 b = bit(i);
            if (scope & b == 0) continue;
            if (rawOwed(t, i) != 0) own |= b;
            if (cards != 0 && i != d && recLacking(t, cards, i) != 0) rec |= b;
        }
        h.obligedMask = own;
        h.pendingMask = own;
        h.recObligedMask = rec;
        h.recPendingMask = rec;
        return own | rec;
    }

    /// @notice Opens the first phase or tier from `from` on in which a seat owes something (an empty
    ///         one is skipped, section 6). Returns false if none is left: the state is complete.
    ///         Outside the phased states the state's single set of obligations opens.
    function _openFrom(Table storage t, uint8 from) private returns (bool) {
        Hand storage h = t.hand;
        if (!phased(h)) {
            h.tier = TIER_A;
            return _openPhase(t) != 0;
        }
        // Tiers no seat can belong to (`tierOf`) are skipped: the cover tiers need a liability, the
        // opener's tier is `Showdown`'s, the last tier needs a designated contender.
        bool showdown = h.state == HandState.Showdown;
        bool covers = !showdown && tierLiability(t) != 0;
        for (uint8 k = from; k <= TIER_LAST; ++k) {
            if (k > TIER_A && k < TIER_ALL && !covers && !(showdown && k == TIER_OPENER)) continue;
            if (k == TIER_LAST && !h.designate) continue;
            h.tier = k;
            if (_openPhase(t) != 0) return true;
        }
        return false;
    }

    /// @notice The candidates of the draw (section 6.11): every contender, or at a table with dynamic
    ///         penalties the contenders with the highest cover.
    function candidates(Table storage t) internal view returns (uint16 top) {
        uint16 c = contenders(t.hand);
        uint256 l = liability(t);
        if (l == 0) return c;
        uint8 best;
        for (uint256 i; c >> i != 0; ++i) {
            if ((c >> i) & 1 == 0) continue;
            uint8 cv = cover(t, i, l);
            if (top == 0 || cv > best) {
                best = cv;
                top = bit(i);
            } else if (cv == best) {
                top |= bit(i);
            }
        }
    }

    /// @notice The designated contender of the current phases (section 6.11) as drawn now:
    ///         number `keccak256(abi.encode(blockhash(b), tableId, handId, deckGen, state, street))
    ///         mod c` among the `c` candidates in roster order; `blockhash` is 0 once unavailable.
    ///         Only after block `b`.
    function drawDesignated(Table storage t, uint256 tableId) internal view returns (uint8) {
        Hand storage h = t.hand;
        uint16 c = candidates(t);
        // The block hash is the draw's specified source (§6.11; its limits: docs/THREAT_MODEL.md).
        // forge-lint: disable-next-line(weak-prng)
        uint256 seed = uint256(
            keccak256(abi.encode(blockhash(h.phaseBlock), tableId, t.handId, h.deckGen, h.state, h.street))
        );
        return nth(c, seed % count(c));
    }

    /// @notice Fixes the designated contender if the current phases have one and it is not drawn
    ///         yet (section 6.11): records and announces it and takes its obligation out of the
    ///         open tier (before the draw the candidates belong to their cover's tier). Reverts
    ///         `DesignationPending` in block `b` itself.
    function resolveDesignation(Table storage t, uint256 tableId) internal {
        Hand storage h = t.hand;
        if (!h.designate || h.designated != NONE) return;
        if (block.number <= h.phaseBlock) revert ITrustPoker.DesignationPending();
        uint8 d = drawDesignated(t, tableId);
        h.designated = d;
        if (h.tier != TIER_LAST) {
            uint16 keep = ~bit(d);
            h.obligedMask &= keep;
            h.pendingMask &= keep;
            h.recObligedMask &= keep;
            h.recPendingMask &= keep;
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.Designated(tableId, t.handId, h.roster[d]);
    }

    // ------------------------------------------------------------------ deadlines and states

    /// @notice Arms the deadline of the current state and emits `StateChanged`. The only
    ///         place a deadline is set (PROTOCOL section 13 inv. 3, ARCHITECTURE 7.4).
    function arm(Table storage t, uint256 tableId, uint256 timeout) internal {
        Hand storage h = t.hand;
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 dl = uint64(block.timestamp + timeout);
        h.deadline = dl;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.StateChanged(tableId, t.handId, h.state, h.street, dl);
    }

    /// @notice Enters `DealHole`, `Reveal`, `Runout` or `Showdown` (state and street already
    ///         chosen by the caller through `s`): community cards with three or more contenders get
    ///         a designated contender drawn from this block (section 6.11); `Showdown` gets its opener
    ///         (section 6.8); obligations are every seat of the first phase or tier with a non-empty
    ///         owed set; the deadline is armed.
    function enterShareState(Table storage t, uint256 tableId, HandState s) internal {
        Hand storage h = t.hand;
        h.state = s;
        h.toAct = NONE;
        h.designate = communityState(h) && count(contenders(h)) >= 3;
        h.designated = NONE;
        // forge-lint: disable-next-line(unsafe-typecast)
        h.phaseBlock = uint64(block.number);
        if (s == HandState.Showdown && h.opener == NONE) h.opener = _firstContenderAfterButton(h);
        _openFrom(t, TIER_A);
        _armShare(t, tableId);
    }

    /// @notice Roster index of the first non-folded player clockwise after `buttonSeat`.
    function _firstContenderAfterButton(Hand storage h) private view returns (uint8) {
        uint256 n = h.n;
        uint256 start = _firstAfterSeat(h, h.buttonSeat);
        uint16 c = contenders(h);
        for (uint256 k; k < n; ++k) {
            uint256 i = (start + k) % n;
            // forge-lint: disable-next-line(unsafe-typecast)
            if (c & bit(i) != 0) return uint8(i);
        }
        return NONE;
    }

    /// @notice Arms a share-state deadline (section 4.4).
    function _armShare(Table storage t, uint256 tableId) private {
        arm(
            t,
            tableId,
            t.hand.state == HandState.DealHole ? t.params.timeouts.dealHole : t.params.timeouts.reveal
        );
    }

    /// @notice Enters `Settle`; `settle()` may then be called by anyone. No deadline.
    function enterSettle(Table storage t, uint256 tableId, SettleKind kind) internal {
        Hand storage h = t.hand;
        h.state = HandState.Settle;
        h.settleKind = kind;
        h.toAct = NONE;
        h.tier = TIER_A;
        h.designate = false;
        h.obligedMask = 0;
        h.pendingMask = 0;
        h.recObligedMask = 0;
        h.recPendingMask = 0;
        h.deadline = 0;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.StateChanged(tableId, t.handId, HandState.Settle, h.street, 0);
    }

    // ------------------------------------------------------------------ betting (section 7)

    /// @notice Active players (non-folded, not all-in).
    function _activeMask(Hand storage h) private view returns (uint16) {
        return all(h.n) & ~(h.foldedMask | h.allInMask);
    }

    /// @notice Betting closed (section 7.5): at most one active player, and that player (if
    ///         any) has put in at least the largest street amount of the other non-folded players.
    function bettingClosed(Hand storage h, uint16 nonFolded) internal view returns (bool) {
        uint16 active = nonFolded & ~h.allInMask;
        if (count(active) > 1) return false;
        if (active == 0) return true;
        uint256 a = lowest(active);
        uint128 mine = h.streetAmount[a];
        uint256 n = h.n;
        for (uint256 i; i < n; ++i) {
            if (i != a && nonFolded & bit(i) != 0 && h.streetAmount[i] > mine) return false;
        }
        return true;
    }

    /// @notice Next player to act: the first roster index from `start` (clockwise) that still
    ///         has to act in this round.
    function _nextToAct(Hand storage h, uint256 start) private view returns (uint8) {
        uint256 n = h.n;
        uint16 toAct = h.toActMask;
        for (uint256 k; k < n; ++k) {
            uint256 i = (start + k) % n;
            // forge-lint: disable-next-line(unsafe-typecast)
            if (toAct & bit(i) != 0) return uint8(i);
        }
        return NONE;
    }

    /// @notice Roster index of the first participant clockwise after seat `seat`.
    function _firstAfterSeat(Hand storage h, uint256 seat) private view returns (uint256) {
        uint256 n = h.n;
        for (uint256 i; i < n; ++i) {
            if (h.roster[i] > seat) return i;
        }
        return 0;
    }

    /// @notice Enters `Bet[s]`. Postflop streets reset the per-round variables (section 7.1).
    ///         Every active player has to act once (`toActMask`); posting a blind is not acting.
    function _enterBet(Table storage t, Street s) private {
        Hand storage h = t.hand;
        h.state = HandState.Bet;
        h.street = s;
        h.tier = TIER_A;
        h.designate = false;
        h.opener = NONE;
        h.obligedMask = 0;
        h.pendingMask = 0;
        h.recObligedMask = 0;
        h.recPendingMask = 0;
        h.toAct = NONE;
        h.toActMask = _activeMask(h);
        if (s != Street.Preflop) {
            uint256 n = h.n;
            for (uint256 i; i < n; ++i) {
                h.streetAmount[i] = 0;
                h.level[i] = 0;
            }
            h.actedMask = 0;
            h.currentBet = 0;
            h.raiseIncrement = t.params.bigBlind;
        }
    }

    /// @notice Moves `amount` of roster index `i` from stack to the pot.
    function _pay(Table storage t, uint256 i, uint128 amount) private {
        Hand storage h = t.hand;
        Seat storage seat = t.seats[h.roster[i]];
        uint128 stack = seat.stack - amount;
        seat.stack = stack;
        h.streetAmount[i] += amount;
        h.contribution[i] += amount;
        if (stack == 0) h.allInMask |= bit(i);
    }

    /// @notice Applies a betting action of roster index `i` (sections 7.2, 7.3). The caller
    ///         checks that `i` is to act. Does not advance the state.
    function applyAction(
        Table storage t,
        uint256 tableId,
        uint256 i,
        Action action,
        uint128 raiseTo,
        bool timedOut
    ) internal {
        Hand storage h = t.hand;
        uint16 b = bit(i);
        uint128 cur = h.currentBet;
        uint128 street = h.streetAmount[i];
        if (action == Action.Fold) {
            h.foldedMask |= b;
        } else if (action == Action.Check) {
            if (street != cur) revert ITrustPoker.IllegalAction();
        } else if (action == Action.Call) {
            if (street >= cur) revert ITrustPoker.IllegalAction();
            uint128 stack = t.seats[h.roster[i]].stack;
            uint128 due = cur - street;
            _pay(t, i, due < stack ? due : stack);
        } else {
            uint128 inc = h.raiseIncrement;
            if (h.actedMask & b != 0 && cur - h.level[i] < inc) revert ITrustPoker.RaiseClosed();
            if (raiseTo <= cur) revert ITrustPoker.RaiseTooSmall();
            uint128 stack = t.seats[h.roster[i]].stack;
            uint128 need = raiseTo - street;
            if (need > stack) revert ITrustPoker.InsufficientStack();
            uint128 raise = raiseTo - cur;
            if (raise >= inc) h.raiseIncrement = raise;
            else if (need != stack) revert ITrustPoker.RaiseTooSmall();
            h.currentBet = raiseTo;
            _pay(t, i, need);
            // forge-lint: disable-next-line(unsafe-typecast)
            if (h.street == Street.River) h.opener = uint8(i); // the opener of the showdown (6.8)
            // A higher bet (full or short raise) makes every other active player act again.
            h.toActMask = _activeMask(h);
        }
        // Round completion (section 7.4) = nobody left in `toActMask`: a player leaves it by
        // acting at the current bet, folding, or going all-in; a raise re-adds the others.
        h.toActMask &= ~b;
        h.actedMask |= b;
        h.level[i] = h.currentBet;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.ActionTaken(tableId, t.handId, h.roster[i], action, h.streetAmount[i], timedOut);
    }

    // ------------------------------------------------------------------ transitions (ARCHITECTURE 7.2)

    /// @notice Runs the transition loop after every fulfilling call and timeout: leaves a
    ///         share phase or state once nobody owes anything, evaluates betting (PROTOCOL
    ///         section 6.5) and stops in the first state with an open obligation, or in `Settle`.
    function advance(Table storage t, uint256 tableId) internal {
        Hand storage h = t.hand;
        // Bounded: the longest chains are DealHole -> Bet -> Runout (board) -> Runout (hands) and
        // Reveal -> Bet -> Reveal/Runout/Showdown/Settle; a state that owes nothing costs one round.
        for (uint256 guard; guard < 8; ++guard) {
            HandState s = h.state;
            bool open = (h.pendingMask | h.recPendingMask) != 0;
            if (s == HandState.DealHole) {
                if (open) return;
                _enterBet(t, Street.Preflop);
            } else if (s == HandState.Reveal || s == HandState.Runout || s == HandState.Showdown) {
                if (open) return;
                if (_openFrom(t, h.tier + 1)) {
                    // The next phase or tier opens with its own deadline (sections 6, 6.11).
                    _armShare(t, tableId);
                    return;
                }
                if (s == HandState.Reveal) {
                    _enterBet(t, h.street);
                } else if (s == HandState.Runout && !h.runoutHands) {
                    // Step 1 done: the board is complete, the hands follow with a new deadline.
                    h.runoutHands = true;
                    enterShareState(t, tableId, HandState.Runout);
                } else {
                    enterSettle(t, tableId, SettleKind.Normal);
                    return;
                }
            } else if (s == HandState.Bet) {
                if (!_evaluateBet(t, tableId)) return;
            } else {
                return;
            }
        }
    }

    /// @notice PROTOCOL section 6.5 checks, in order. Returns true if a share state was
    ///         entered (the loop continues), false if the hand stopped in `Bet` or `Settle`.
    function _evaluateBet(Table storage t, uint256 tableId) private returns (bool) {
        Hand storage h = t.hand;
        uint16 nonFolded = all(h.n) & ~h.foldedMask;
        if (count(nonFolded) == 1) {
            enterSettle(t, tableId, SettleKind.Normal);
            return false;
        }
        if (bettingClosed(h, nonFolded)) {
            enterShareState(t, tableId, HandState.Runout);
            return true;
        }
        if (h.toActMask == 0) {
            if (h.street == Street.River) {
                enterShareState(t, tableId, HandState.Showdown);
            } else {
                h.street = Street(uint8(h.street) + 1);
                enterShareState(t, tableId, HandState.Reveal);
            }
            return true;
        }
        uint256 start;
        if (h.toAct != NONE) start = h.toAct + 1;
        else start = _firstAfterSeat(h, h.street == Street.Preflop ? h.bbSeat : h.buttonSeat);
        h.toAct = _nextToAct(h, start);
        arm(t, tableId, t.params.timeouts.action);
        return false;
    }

    // ------------------------------------------------------------------ penalties and seats

    /// @notice Penalty of an offender (PROTOCOL section 8): taken from the bond (section 4.1 makes
    ///         a full bond cover any single penalty; should it fall short, the rest comes from the
    ///         stack, never more than the seat holds) into the hand's penalty pool, which the end of
    ///         the hand shares, or returns to its payers if nobody can receive it (section 10.4);
    ///         strike; `sitOutNext`. `folded`: a community offender, folded by its failure
    ///         (section 8.6). Returns the amount taken.
    function penalize(Table storage t, uint256 tableId, uint256 i, uint128 amount, bool folded)
        internal
        returns (uint128 taken)
    {
        Hand storage h = t.hand;
        uint8 seatIdx = h.roster[i];
        Seat storage seat = t.seats[seatIdx];
        {
            uint128 bond = seat.bond;
            uint128 fromBond = bond < amount ? bond : amount;
            uint128 stack = seat.stack;
            uint128 rest = amount - fromBond;
            uint128 fromStack = stack < rest ? stack : rest;
            seat.bond = bond - fromBond;
            seat.stack = stack - fromStack;
            taken = fromBond + fromStack;
            // What goes back if nobody can receive the pool (section 10.4); a seat already
            // penalized in this hand adds to its record, any other overwrites a stale one.
            Paid storage paid = h.paid[i];
            if (h.offenderMask & bit(i) != 0) {
                fromBond += paid.fromBond;
                fromStack += paid.fromStack;
            }
            paid.fromBond = fromBond;
            paid.fromStack = fromStack;
        }
        h.penaltyPool += taken;
        uint8 strikes = seat.strikes;
        if (strikes < type(uint8).max) ++strikes;
        seat.strikes = strikes;
        seat.handsSinceStrike = 0;
        seat.sitOutNext = true;
        h.offenderMask |= bit(i);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.OffenderPenalized(tableId, t.handId, seatIdx, taken, strikes, folded);
    }

    /// @notice Vacates `seatIdx` and releases its stack and bond to the owner.
    function vacate(Table storage t, address bank, uint256 tableId, uint256 seatIdx) internal {
        (address owner, uint256 amount) = vacateSeat(t, tableId, seatIdx);
        // forge-lint: disable-next-line(calls-loop)
        if (amount != 0) IBank(bank).release(owner, amount);
    }

    /// @notice State part of vacating `seatIdx`: the seat is emptied and its addresses freed.
    ///         Returns the owner and the amount (stack + bond) the caller must release.
    function vacateSeat(Table storage t, uint256 tableId, uint256 seatIdx)
        internal
        returns (address owner, uint256 amount)
    {
        Seat storage seat = t.seats[seatIdx];
        owner = seat.owner;
        address operator = seat.operator;
        amount = uint256(seat.stack) + seat.bond;
        // Section 8.9: the owner's strikes outlive the seat (at most one below the limit, so a
        // rejoin is possible and one more offence removes it again).
        uint8 limit = t.params.strikeLimit;
        uint8 strikes = seat.strikes;
        uint8 keep = strikes < limit ? strikes : limit - 1;
        if (t.strikesOf[owner] != keep) t.strikesOf[owner] = keep;
        delete t.seats[seatIdx];
        delete t.seatOf[owner];
        delete t.seatOf[operator];
        // Section 4.6: the last seat vacated closes the table to the lobby views.
        if (--t.seated == 0) OpenTables.remove(tableId);
        // forge-lint: disable-next-line(reentrancy-events,unsafe-typecast)
        emit ITrustPoker.SeatLeft(tableId, uint8(seatIdx), owner, uint128(amount));
    }

    /// @notice Seat moves to `SittingOut` (not established). The eviction clock starts unless it
    ///         is already running: it is cleared only when the seat is dealt into a hand (section
    ///         4.2), so `sitIn` followed by `sitOut` does not restart it.
    function sitOut(Table storage t, uint256 tableId, uint256 seatIdx) internal {
        Seat storage seat = t.seats[seatIdx];
        seat.status = SeatStatus.SittingOut;
        seat.established = false;
        seat.sitOutNext = false;
        seat.postToEnter = false; // section 4.2
        // forge-lint: disable-next-line(unsafe-typecast)
        if (seat.sitOutSince == 0) seat.sitOutSince = uint32(block.timestamp);
        // forge-lint: disable-next-line(reentrancy-events,unsafe-typecast)
        emit ITrustPoker.SeatStatusChanged(tableId, uint8(seatIdx), uint8(SeatStatus.SittingOut));
    }
}
