// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {ICardTable} from "../interfaces/ICardTable.sol";
import {ISigmaVerifier} from "../interfaces/ISigmaVerifier.sol";
import {Point, ShareBatch} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, CardSlot, Deps} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {G1} from "./G1.sol";

/// @title Decryption-share batches, accumulators and card reveal (docs/ARCHITECTURE.md
///        sections 5.4, 5.5). Internal library of `CryptoLib`, `RedealLib` and `SettlementLib`.
/// @notice A batch is one share proof (protocol §2.3) for 1..26 cards. `P` and every `c1` come
///         from storage, never from calldata; the verifier's `G1MSM` validates every share `d`
///         before it is added to an accumulator.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - calls-loop: reveal loops are bounded by 5 community cards and call only CardTable.
///         - reentrancy-events: the only external calls are STATICCALLs (verifiers, CardTable).
///         - require-revert-in-loop: a batch is rejected as a whole.
///         - unsafe-typecast: deck indices (< 32) and roster indices (< 9).
library ShareOps {
    /// @dev Largest batch: every used card at 9 seats.
    uint256 internal constant MAX_BATCH = 26;

    /// @notice Working data of one submission. Every batch holds hole cards only (verified with
    ///         `pHole`) or community cards only (verified with `pBoard`). Regular shares go to `acc`
    ///         as the share of `i`; with `parts` (a resilient hand's `DealHole`, section 6.4) the
    ///         community-card shares are hand-key parts. Recovery shares (`recovery`, section 8.11):
    ///         `pBoard = λ_i·P_di` for the recovered roster index `d = recovered`; they go to `rec`,
    ///         and once every helper's is in, their sum goes to `acc` as the share of `d`.
    struct Submission {
        uint8 i; // roster index of the submitter
        bool recovery; // recovery shares for `recovered`
        bool parts; // community cards take hand-key parts (`partMask`)
        uint8 recovered; // the recovered roster index (recovery shares only)
        uint32 owed; // deck indices that must be covered exactly
        uint32 seen; // deck indices covered so far
        uint32 holes; // deck indices of hole cards (the rest of `owed` are community cards)
        uint256 pos; // next free entry of `cards` / `ds`
        Point pHole; // P of a hole-card batch
        Point pBoard; // P of a community-card batch
        uint8[] cards;
        Point[] ds;
    }

    /// @notice Verifies every batch, checks that the batches cover exactly `sub.owed`, and adds
    ///         the shares to the accumulators. Returns the cards and shares for the event.
    function accept(Table storage t, Deps memory deps, Submission memory sub, ShareBatch[] calldata batches)
        internal
    {
        uint256 total = 0;
        for (uint256 k; k < batches.length; ++k) {
            total += batches[k].cards.length;
        }
        sub.cards = new uint8[](total);
        sub.ds = new Point[](total);
        for (uint256 k; k < batches.length; ++k) {
            _verifyBatch(t, deps, sub, batches[k]);
            _applyBatch(t, sub, batches[k]);
        }
        if (sub.seen != sub.owed) revert ITrustPoker.BadCardSet();
    }

    function _verifyBatch(Table storage t, Deps memory deps, Submission memory sub, ShareBatch calldata batch)
        private
        view
    {
        uint256 m = batch.cards.length;
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (m == 0 || m != batch.d.length) revert ITrustPoker.BadCardSet();
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (m > MAX_BATCH) revert ITrustPoker.BatchTooLarge();
        Point[] memory c1 = new Point[](m);
        bool hole;
        for (uint256 j; j < m; ++j) {
            uint256 idx = batch.cards[j];
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32 cb = idx < 32 ? uint32(1 << idx) : 0;
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (sub.owed & cb == 0 || sub.seen & cb != 0) revert ITrustPoker.BadCardSet();
            // One key per batch: hole cards and community cards are never mixed.
            bool h = sub.holes & cb != 0;
            if (j == 0) hole = h;
            // forge-lint: disable-next-line(require-revert-in-loop)
            else if (h != hole) revert ITrustPoker.BadCardSet();
            sub.seen |= cb;
            c1[j] = G1.load(t.hand.cards[idx].c1);
        }
        bool ok;
        try ISigmaVerifier(deps.sigma)
            .verifyShares(hole ? sub.pHole : sub.pBoard, c1, batch.d, batch.proof) returns (
            bool v
        ) {
            ok = v;
        } catch {}
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (!ok) revert ITrustPoker.InvalidProof();
    }

    function _applyBatch(Table storage t, Submission memory sub, ShareBatch calldata batch) private {
        for (uint256 j; j < batch.cards.length; ++j) {
            uint8 idx = batch.cards[j];
            Point memory d = batch.d[j];
            if (sub.recovery) _addRecoveryShare(t, idx, d, sub.i, sub.recovered);
            // forge-lint: disable-next-line(unsafe-typecast)
            else if (sub.parts && sub.holes & uint32(1 << idx) == 0) _addPart(t, idx, d, sub.i);
            else addShare(t, idx, d, sub.i);
            sub.cards[sub.pos] = idx;
            sub.ds[sub.pos] = d;
            ++sub.pos;
        }
    }

    /// @notice Starts the card's meta for the current hand if it still belongs to an old one.
    function _touch(Table storage t, CardSlot storage c) private {
        uint64 handId = t.handId;
        if (c.tag == handId) return;
        c.tag = handId;
        c.mask = 0;
        c.cardId = 0;
        c.recMask = 0;
        c.partMask = 0;
    }

    /// @notice acc[idx] += d as the share of roster index `i`. The first share or part of the hand
    ///         initializes the accumulator.
    function addShare(Table storage t, uint256 idx, Point memory d, uint256 i) internal {
        CardSlot storage c = _accumulate(t, idx, d);
        c.mask |= HandOps.bit(i);
    }

    /// @notice acc[idx] += d as the hand-key part `sk_i·c1` of roster index `i` (section 6.4).
    function _addPart(Table storage t, uint256 idx, Point memory d, uint256 i) private {
        CardSlot storage c = _accumulate(t, idx, d);
        c.partMask |= HandOps.bit(i);
    }

    function _accumulate(Table storage t, uint256 idx, Point memory d) private returns (CardSlot storage c) {
        c = t.hand.cards[idx];
        _touch(t, c);
        if (c.mask | c.partMask == 0) G1.store(c.acc, d);
        else G1.store(c.acc, G1.add(G1.load(c.acc), d));
    }

    /// @notice Drops the recovery shares collected for the cards of `set` (late shares of the
    ///         recovered seat, section 8.11).
    function dropRecovery(Table storage t, uint32 set) internal {
        for (uint256 idx = 0; set >> idx != 0; ++idx) {
            if ((set >> idx) & 1 != 0) t.hand.cards[idx].recMask = 0;
        }
    }

    /// @notice rec[idx] += d as the recovery share of helper `j` for the recovered roster index `d`
    ///         (section 8.11). When every other participant's share is in, `rec = bk_d·c1` is added
    ///         to `acc` as the share of `d`.
    function _addRecoveryShare(Table storage t, uint256 idx, Point memory d, uint256 j, uint256 rd) private {
        CardSlot storage c = t.hand.cards[idx];
        _touch(t, c);
        uint16 m = c.recMask;
        Point memory rec = m == 0 ? d : G1.add(G1.load(c.rec), d);
        m |= HandOps.bit(j);
        c.recMask = m;
        if (m == HandOps.all(t.hand.n) & ~HandOps.bit(rd)) addShare(t, idx, rec, rd);
        else G1.store(c.rec, rec);
    }

    /// @notice M = c2 − acc of a card whose accumulator includes every holder of its deck.
    function plaintext(CardSlot storage c) internal view returns (Point memory) {
        return G1.sub(G1.load(c.c2), G1.load(c.acc));
    }

    /// @notice Reveals every candidate community card whose accumulator includes every holder of
    ///         the current deck (sections 6, 6.6, inv. 6), and on a resilient hand's first deck
    ///         every participant's hand-key part (section 6.4): `M = c2 − acc`, looked up in
    ///         `CardTable`. Returns true on a protocol fault (not a card, or a card already on the
    ///         board).
    function revealCommunity(Table storage t, address cardTable, uint256 tableId, uint32 candidates)
        internal
        returns (bool fault)
    {
        Hand storage h = t.hand;
        uint256 n = h.n;
        uint16 full = h.holders;
        uint16 parts = h.resilient && h.deckGen == 0 ? HandOps.all(n) : 0;
        candidates &= HandOps.communityMask(n);
        for (uint256 idx = 0; candidates >> idx != 0; ++idx) {
            if ((candidates >> idx) & 1 == 0) continue;
            CardSlot storage c = h.cards[idx];
            if (c.mask != full || c.partMask != parts || c.cardId != 0) continue;
            // forge-lint: disable-next-line(calls-loop)
            uint8 id = ICardTable(cardTable).idOf(plaintext(c));
            if (id == 0) return true;
            uint8[5] memory board = h.board;
            for (uint256 k; k < 5; ++k) {
                if (board[k] == id) return true;
            }
            c.cardId = id;
            h.board[HandOps.boardPos(n, idx)] = id;
            // forge-lint: disable-next-line(reentrancy-events,unsafe-typecast)
            emit ITrustPoker.CardRevealed(tableId, t.handId, uint8(idx), id);
        }
    }
}
