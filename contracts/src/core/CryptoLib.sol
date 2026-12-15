// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {
    Point,
    KeyEscrow,
    HandState,
    HandOutcome,
    ShareBatch,
    Street,
    Action
} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Deps, NONE} from "./Types.sol";
import {Lagrange} from "./Lagrange.sol";
import {Escrow} from "./Escrow.sol";
import {KeyOps} from "./KeyOps.sol";
import {ShareOps} from "./ShareOps.sol";
import {HandOps} from "./HandOps.sol";
import {G1} from "./G1.sol";
import {SettlementLib} from "./SettlementLib.sol";

/// @title The hand's calls that carry decryption shares: shares and card reveal (docs/PROTOCOL.md
///        sections 6.4 to 6.8), betting actions with the release shares of a fold (sections 6.5,
///        7) and recovery shares for the recovered seat (section 8.11).
/// @notice Linked library; runs in the core's storage context. The three calls share the share
///         acceptance (`ShareOps.accept`), the reveal and the state machine (`HandOps.advance`),
///         which are compiled into this library once. The rules of a betting action live in
///         `HandOps.applyAction` (shared with the timeout handler).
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
    // ------------------------------------------------------------------ shares (sections 6.4 to 6.8)

    /// @notice Decryption shares of the caller in `DealHole`, `Reveal`, `Runout` or `Showdown`.
    ///         The batches must cover exactly the caller's owed set. A contender's share in phases
    ///         with a designated contender first fixes the draw (section 6.11), which reverts
    ///         `DesignationPending` in the block that entered the state. The recovered seat of a
    ///         running recovery delivers its late shares here (section 8.11).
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
        if (i == h.recovered) {
            _lateShares(t, deps, tableId, i, batches);
            return;
        }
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
                SettlementLib.voidHand(t, deps, tableId, HandOutcome.ProtocolFault);
                return;
            }
        }
        HandOps.advance(t, tableId);
    }

    /// @notice Late shares of the recovered seat `d` (section 8.11): its own board-key shares of
    ///         every card of the running recovery, in any phase or tier. They enter the accumulators
    ///         as its own; the recovery shares collected so far are dropped and no helper owes one
    ///         any more. The open phase or tier keeps its deadline unless nothing is owed in it.
    function _lateShares(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 d,
        ShareBatch[] calldata batches
    ) private {
        Hand storage h = t.hand;
        uint32 cards = HandOps.recoveryCards(t);
        if (cards == 0) revert ITrustPoker.NotObligated();
        ShareOps.Submission memory sub;
        sub.i = d;
        sub.owed = cards;
        sub.pBoard = G1.load(h.bpk[d]);
        ShareOps.accept(t, deps, sub, batches);
        ShareOps.dropRecovery(t, cards);
        h.recObligedMask = 0;
        h.recPendingMask = 0;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.SharesSubmitted(tableId, t.handId, h.roster[d], sub.cards, sub.ds);
        if (ShareOps.revealCommunity(t, deps.cardTable, tableId, cards)) {
            SettlementLib.voidHand(t, deps, tableId, HandOutcome.ProtocolFault);
            return;
        }
        HandOps.advance(t, tableId);
    }

    /// @notice Release shares carried by a fold (section 6.5): exactly every unrevealed community
    ///         card, so a voluntary fold is always released (`BadCardSet` otherwise). Called by `act`
    ///         after the fold of roster index `i`.
    function _release(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 i,
        ShareBatch[] calldata batches
    ) private {
        uint32 owedSet = HandOps.lacking(t, HandOps.unrevealed(t), i);
        if (owedSet != 0 || batches.length != 0) _acceptShares(t, deps, tableId, i, owedSet, batches);
        t.hand.releasedMask |= HandOps.bit(i);
    }

    /// @notice Shares of roster index `i` for exactly `owedSet`; emits `SharesSubmitted`. Hole
    ///         cards: `P = Q_i`, the full key. Community cards (sections 6.4, 6.6): in a resilient
    ///         hand's `DealHole` the hand-key parts (`P = pk_i`), on its first deck after that the
    ///         board-key shares (`P = bpk_i`); otherwise `P = Q_i`.
    function _acceptShares(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 i,
        uint32 owedSet,
        ShareBatch[] calldata batches
    ) private {
        Hand storage h = t.hand;
        ShareOps.Submission memory sub;
        sub.i = i;
        sub.owed = owedSet;
        uint256 n = h.n;
        sub.holes = owedSet & HandOps.holesMask(n);
        bool res = h.resilient;
        if (sub.holes != 0) sub.pHole = KeyOps.fullKey(h.pk[i], h.bpk[i], res);
        if (owedSet & HandOps.communityMask(n) != 0) {
            if (!res || h.deckGen != 0) {
                sub.pBoard = sub.holes != 0 ? sub.pHole : KeyOps.fullKey(h.pk[i], h.bpk[i], res);
            } else if (h.state == HandState.DealHole) {
                sub.parts = true;
                sub.pBoard = G1.load(h.pk[i]);
            } else {
                sub.pBoard = G1.load(h.bpk[i]);
            }
        }
        ShareOps.accept(t, deps, sub, batches);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.SharesSubmitted(tableId, t.handId, t.hand.roster[i], sub.cards, sub.ds);
    }

    // ------------------------------------------------------------------ betting (sections 6.5, 7)

    /// @notice A betting action of the player to act (sections 7.2, 7.3), then the checks of
    ///         section 6.5. The action names the turn it answers: the hand, the street and the
    ///         current bet. A player acts at most once per (street, current bet) of a hand: after
    ///         acting it is asked again only after a raise, which changes the current bet. So a
    ///         delayed transaction can never act in a later turn. Every voluntary fold carries
    ///         release shares for exactly the unrevealed community cards (none on the river), so
    ///         the player is released at once (section 6.5); only a timeout fold leaves a player
    ///         unreleased.
    function act(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        Street street,
        uint128 currentBet,
        Action action,
        uint128 raiseTo,
        ShareBatch[] calldata release
    ) external {
        Hand storage h = t.hand;
        if (h.state != HandState.Bet) revert ITrustPoker.WrongState();
        if (handId != t.handId || street != h.street || currentBet != h.currentBet) {
            revert ITrustPoker.StaleAction();
        }
        bool fold = action == Action.Fold;
        if (!fold && release.length != 0) revert ITrustPoker.IllegalAction();
        uint8 i = HandOps.rosterIndex(t, msg.sender);
        if (i != h.toAct) revert ITrustPoker.NotYourTurn();
        HandOps.applyAction(t, tableId, i, action, raiseTo, false);
        if (fold) _release(t, deps, tableId, i, release);
        HandOps.advance(t, tableId);
    }

    // ------------------------------------------------------------------ recovery shares (section 8.11)

    /// @notice Recovery shares of helper `j` (the caller) for the recovered seat `d`: for each owed
    ///         card `λ_j · s_dj · c1`, with share proofs for `P = λ_j · P_dj` (computed here from
    ///         the escrow and the Lagrange coefficient). `escrow` is the recovered seat's escrow as
    ///         published in its `KeySubmitted` event; it must match the stored hash. A contender's
    ///         submission first fixes a pending designation (section 6.11).
    function submitRecoveryShares(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        KeyEscrow calldata escrow,
        ShareBatch[] calldata batches
    ) external {
        Hand storage h = t.hand;
        if (!HandOps.communityState(h)) revert ITrustPoker.WrongState();
        uint8 d = h.recovered;
        if (d == NONE) revert ITrustPoker.NotObligated();
        uint8 j = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(j);
        if (h.foldedMask & b == 0) HandOps.resolveDesignation(t, tableId);
        if (h.recPendingMask & b == 0) {
            if (h.recObligedMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
            revert ITrustPoker.NotObligated();
        }
        ShareOps.Submission memory sub;
        sub.i = j;
        sub.recovery = true;
        sub.recovered = d;
        {
            Point memory bpkD = G1.load(h.bpk[d]);
            Escrow.checkHash(bpkD, escrow, h.escrowHash[d]);
            sub.owed = HandOps.recLacking(t, HandOps.recoveryCards(t), j);
            sub.pBoard = Escrow.shareCommitment(bpkD, escrow, uint256(j) + 1, Lagrange.coefficient(h.n, d, j));
        }
        ShareOps.accept(t, deps, sub, batches);
        h.recPendingMask &= ~b;
        // forge-lint: disable-start(reentrancy-events)
        emit ITrustPoker.RecoverySharesSubmitted(
            tableId, t.handId, h.roster[j], h.roster[d], sub.cards, sub.ds
        );
        // forge-lint: disable-end(reentrancy-events)
        // The last helper completes the recovered seat's shares; complete community cards open.
        if (ShareOps.revealCommunity(t, deps.cardTable, tableId, sub.owed)) {
            SettlementLib.voidHand(t, deps, tableId, HandOutcome.ProtocolFault);
            return;
        }
        HandOps.advance(t, tableId);
    }
}
