// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {
    Point,
    HandState,
    RedealStep,
    ObligationKind,
    Obligation,
    SeatView,
    TableView,
    HandView,
    HandPlayerView,
    SeatStatus,
    TableParams,
    TableInfo
} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Seat, CardSlot, Redeal, MAX_SEATS, NONE} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {G1} from "./G1.sol";
import {OpenTables, OpenTableSet} from "./OpenTables.sol";

/// @title Read-only views for clients (docs/TEST_UI.md section 8).
/// @notice Linked library; runs in the core's storage context.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), masks of those, timestamps
///           and block numbers (fit uint32/uint64), amounts bounded by the uint96 caps of section 4.1.
library ViewLib {
    function tableView(Table storage t) external view returns (TableView memory v) {
        v.params = t.params;
        // `params` are the creation values except what a private table's host may change
        // (section 4.3): the bot limits and `chat` are updated in place by `setTableRules`; the
        // invite signer lives apart, and the view shows the current one in both places.
        v.params.inviteSigner = t.inviteSigner;
        v.host = t.host;
        v.hostOperator = t.hostOperator;
        v.inviteSigner = t.inviteSigner;
        v.handId = t.handId;
        v.hasHistory = t.hasHistory;
        v.lastBBSeat = t.lastBBSeat;
        v.lastSBSeat = t.lastSBSeat;
        for (uint256 s; s < MAX_SEATS; ++s) {
            Seat storage seat = t.seats[s];
            v.seats[s] = SeatView({
                owner: seat.owner,
                operator: seat.operator,
                grantId: seat.grantId,
                status: seat.status,
                stack: seat.stack,
                bond: seat.bond,
                established: seat.established,
                strikes: seat.strikes,
                handsSinceStrike: seat.handsSinceStrike,
                sitOutSince: seat.sitOutSince,
                leaveRequested: seat.leaveRequested,
                sitOutNext: seat.sitOutNext,
                postToEnter: seat.postToEnter,
                botKind: seat.botKind,
                encPk: G1.load(seat.encPk)
            });
        }
    }

    /// @notice The current hand; in `Idle` the last hand, with its chips already back in the
    ///         stacks (contributions and pot read as zero).
    function handView(Table storage t, uint256 tableId) external view returns (HandView memory v) {
        Hand storage h = t.hand;
        bool live = h.state != HandState.Idle;
        v.handId = t.handId;
        v.startBlock = h.startBlock;
        v.state = h.state;
        v.street = h.street;
        v.deadline = h.deadline;
        uint256 n = h.n;
        // forge-lint: disable-next-line(unsafe-typecast)
        v.n = uint8(n);
        v.buttonSeat = h.buttonSeat;
        v.sbSeat = h.sbPosted ? h.sbSeat : NONE;
        v.bbSeat = h.bbSeat;
        v.toAct = h.toAct;
        v.shuffleRound = h.shuffleRound;
        v.J = G1.load(h.J);
        v.deckChain = h.deckChain;
        v.currentBet = h.currentBet;
        v.raiseIncrement = h.raiseIncrement;
        v.penaltyPool = h.penaltyPool;
        v.board = h.board;
        if (h.state == HandState.Runout) v.runoutStep = h.runoutHands ? 2 : 1;
        bool phased = HandOps.phased(h);
        if (phased) {
            v.tier = h.tier;
            v.sharePhase = h.tier == HandOps.TIER_A ? 1 : 2;
        }
        v.openerSeat = h.state == HandState.Showdown && h.opener != NONE ? h.roster[h.opener] : NONE;
        // The liability is at most the pot's or `P_mid`'s scale (uint128 chips).
        // forge-lint: disable-next-line(unsafe-typecast)
        if (live) v.liability = uint128(HandOps.liability(t));
        v.deckGen = h.deckGen;
        v.resilient = h.resilient;
        // `recovered` is set per hand by `startHand`; a table without a hand yet has n = 0.
        v.recoveredSeat = n == 0 || h.recovered == NONE ? NONE : h.roster[h.recovered];
        v.designatedSeat = NONE;
        // A drawn designated contender owes nothing before the last tier, as in `obligations`.
        uint16 owesLast = 0;
        if (live && HandOps.phased(h) && h.designate) {
            v.designating = true;
            v.designationFixed = h.designated != NONE;
            v.phaseBlock = h.phaseBlock;
            uint8 d = _designated(t, tableId);
            if (d != NONE) {
                v.designatedSeat = h.roster[d];
                if (h.tier != HandOps.TIER_LAST) owesLast = HandOps.bit(d);
            }
        }
        if (h.state == HandState.Redeal) {
            Redeal storage r = h.redeal;
            v.redealStep = r.step;
            v.redealRound = r.round;
            v.passStart = r.passStart;
            v.passEnd = r.passEnd;
            v.cleanMask = r.cleanMask;
        }
        v.players = new HandPlayerView[](n);
        uint128 pot = 0;
        uint256 l = phased ? HandOps.tierLiability(t) : 0;
        for (uint256 i; i < n; ++i) {
            uint16 b = HandOps.bit(i);
            uint128 c = live ? h.contribution[i] : 0;
            pot += c;
            v.players[i] = _player(t, i, c, live);
            HandPlayerView memory pv = v.players[i];
            if (phased && (h.obligedMask | h.recObligedMask) & ~owesLast & b != 0) {
                pv.tier = HandOps.tierOf(t, i, l);
            }
            if (l != 0 && h.foldedMask & b == 0) pv.cover = HandOps.cover(t, i, l);
            if (live && h.frozenMask & b != 0) {
                pv.frozen = h.frozenBond[i] + h.frozenStack[i];
                pv.frozenBurned = h.burnMask & b != 0;
            }
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        if (live) v.pot = pot + uint128(HandOps.count(h.posters)) * t.params.smallBlind;
    }

    /// @notice The fixed fields of roster index `i`'s entry in `handView`.
    function _player(Table storage t, uint256 i, uint128 c, bool live)
        private
        view
        returns (HandPlayerView memory)
    {
        Hand storage h = t.hand;
        uint16 b = HandOps.bit(i);
        return HandPlayerView({
            seat: h.roster[i],
            pk: G1.load(h.pk[i]),
            bpk: h.resilient ? G1.load(h.bpk[i]) : Point(0, 0, 0, 0),
            escrowHash: h.resilient && h.keyMask & b != 0 ? h.escrowHash[i] : bytes32(0),
            contribution: c,
            streetAmount: live ? h.streetAmount[i] : 0,
            level: live ? h.level[i] : 0,
            raiseOpen: _raiseOpen(h, i),
            folded: h.foldedMask & b != 0,
            allIn: h.allInMask & b != 0,
            acted: h.actedMask & b != 0,
            released: h.releasedMask & b != 0,
            holder: h.holders & b != 0,
            posted: h.posters & b != 0,
            penalized: h.offenderMask & b != 0,
            tier: 0,
            cover: 0,
            frozen: 0,
            frozenBurned: false
        });
    }

    /// @notice Section 7.3 for an active player in `Bet`: not yet acted, or the bet rose by at
    ///         least `raiseIncrement` since its last action. (Raising also needs chips above the
    ///         call amount; clients check the stack.)
    function _raiseOpen(Hand storage h, uint256 i) private view returns (bool) {
        uint16 b = HandOps.bit(i);
        if (h.state != HandState.Bet || (h.foldedMask | h.allInMask) & b != 0) return false;
        return h.actedMask & b == 0 || h.currentBet - h.level[i] >= h.raiseIncrement;
    }

    /// @notice The designated contender of the current phases (section 6.11): the recorded one,
    ///         or the one the next qualifying transaction will fix once block `b` has passed;
    ///         NONE before that.
    function _designated(Table storage t, uint256 tableId) private view returns (uint8) {
        Hand storage h = t.hand;
        uint8 d = h.designated;
        if (d != NONE || block.number <= h.phaseBlock) return d;
        return HandOps.drawDesignated(t, tableId);
    }

    /// @notice Obligations of the current state. `cardMask` lists the cards still owed (deck
    ///         indices), or the candidates of the pass still owed in the exclusion steps.
    function obligations(Table storage t, uint256 tableId) external view returns (Obligation[] memory out) {
        Hand storage h = t.hand;
        HandState s = h.state;
        uint256 n = h.n;
        if (s == HandState.Idle || s == HandState.Settle) return new Obligation[](0);
        if (
            s == HandState.Shuffle || s == HandState.Bet
                || (s == HandState.Redeal && h.redeal.step == RedealStep.Shuffle)
        ) {
            out = new Obligation[](1);
            ObligationKind kind = ObligationKind.Action;
            uint256 i = h.toAct;
            if (s == HandState.Shuffle) {
                kind = ObligationKind.ShuffleRound;
                i = h.shuffleRound;
            } else if (s == HandState.Redeal) {
                kind = ObligationKind.RedealShuffle;
                i = HandOps.nth(h.holders, h.redeal.round);
            }
            out[0] = Obligation({seat: h.roster[i], kind: kind, cardMask: 0, fulfilled: false});
            return out;
        }
        if (s == HandState.Redeal && h.redeal.step != RedealStep.Reencrypt) return _exclusionObligations(h);
        uint16 obliged = s == HandState.KeyGen ? HandOps.all(n) : h.obligedMask;
        uint16 recObliged = h.recObligedMask;
        // A drawable designated contender owes nothing before the last tier (section 6.11).
        if (HandOps.phased(h) && h.designate && h.tier != HandOps.TIER_LAST) {
            uint8 d = _designated(t, tableId);
            if (d != NONE) {
                obliged &= ~HandOps.bit(d);
                recObliged &= ~HandOps.bit(d);
            }
        }
        out = new Obligation[](HandOps.count(obliged) + HandOps.count(recObliged));
        uint256 k = 0;
        for (uint256 i; i < n; ++i) {
            uint16 b = HandOps.bit(i);
            if (obliged & b == 0) continue;
            out[k++] = Obligation({
                seat: h.roster[i],
                kind: _kind(h, s, b),
                cardMask: HandOps.owed(t, i),
                fulfilled: h.pendingMask & b == 0
            });
        }
        // Recovery shares for the recovered seat (section 8.11).
        for (uint256 j; recObliged >> j != 0; ++j) {
            uint16 b = HandOps.bit(j);
            if (recObliged & b == 0) continue;
            out[k++] = Obligation({
                seat: h.roster[j],
                kind: ObligationKind.Recovery,
                cardMask: HandOps.recOwed(t, j),
                fulfilled: h.recPendingMask & b == 0
            });
        }
    }

    /// @notice `Blind` or `Open` obligations of every holder: the candidates of the pass it has not
    ///         covered yet.
    function _exclusionObligations(Hand storage h) private view returns (Obligation[] memory out) {
        Redeal storage r = h.redeal;
        bool blind = r.step == RedealStep.Blind;
        uint16 obliged = h.obligedMask;
        out = new Obligation[](HandOps.count(obliged));
        uint256 k = 0;
        for (uint256 i; obliged >> i != 0; ++i) {
            uint16 b = HandOps.bit(i);
            if (obliged & b == 0) continue;
            uint64 left = 0;
            for (uint256 c = r.passStart; c < r.passEnd; ++c) {
                uint16 done = blind ? r.blindMask[c] : r.openMask[c];
                // forge-lint: disable-next-line(unsafe-typecast)
                if (done & b == 0) left |= uint64(1 << c);
            }
            out[k++] = Obligation({
                seat: h.roster[i],
                kind: blind ? ObligationKind.Blind : ObligationKind.Open,
                cardMask: left,
                fulfilled: h.pendingMask & b == 0
            });
        }
    }

    function _kind(Hand storage h, HandState s, uint16 b) private view returns (ObligationKind) {
        if (s == HandState.KeyGen) return ObligationKind.Key;
        if (s == HandState.DealHole) return ObligationKind.HoleShares;
        if (s == HandState.Showdown) return ObligationKind.ShowdownReveal;
        if (s == HandState.Redeal) return ObligationKind.Reencrypt;
        bool folded = h.foldedMask & b != 0;
        if (s == HandState.Reveal) return folded ? ObligationKind.Release : ObligationKind.StreetShares;
        return folded ? ObligationKind.Release : ObligationKind.RunoutShares;
    }

    // ------------------------------------------------------------------ lobby (section 4.6)

    /// @dev A record's fixed part: tableId 8, handId 8, state, street, maxMediumBots, maxStrongBots,
    ///      flags 1 each, occupied seats 2, seats sitting out 2.
    uint256 private constant RECORD_HEAD = 25;
    uint256 private constant OWNER_BYTES = 20;

    /// @notice Records of the open tables at positions `start` to `min(start + count, total) - 1`
    ///         (section 4.6), and the number of open tables.
    function openTables(mapping(uint256 => Table) storage tables, uint256 start, uint256 count)
        external
        view
        returns (uint256 blockNumber, uint256 total, bytes memory entries)
    {
        blockNumber = block.number;
        OpenTableSet storage set = OpenTables.set();
        total = set.ids.length;
        uint256 end = start < total && count < total - start ? start + count : total;
        uint256 n = start < end ? end - start : 0;
        // Room for full tables and one spare word: every write below stores a whole word.
        entries = new bytes(n * (RECORD_HEAD + MAX_SEATS * OWNER_BYTES) + 32);
        uint256 p;
        assembly ("memory-safe") {
            p := add(entries, 32)
        }
        address[MAX_SEATS] memory owners;
        for (uint256 i; i < n; ++i) {
            uint256 tableId = set.ids[start + i];
            p = _record(tables[tableId], tableId, p, owners);
        }
        assembly ("memory-safe") {
            mstore(entries, sub(p, add(entries, 32)))
        }
    }

    /// @notice Writes the table's record at memory address `p` (whole words: the caller leaves a
    ///         spare word after the last record) and returns the address after it.
    function _record(Table storage t, uint256 tableId, uint256 p, address[MAX_SEATS] memory owners)
        private
        view
        returns (uint256)
    {
        (uint256 seatBits, uint256 k) = _seats(t, owners);
        // Field by field, most significant first (25 bytes); tableId < 2^64: ids are assigned one
        // by one from 1 (section 4.6).
        uint256 head = (tableId << 64) | t.handId;
        head = (head << 8) | uint256(t.hand.state);
        head = (head << 8) | uint256(t.hand.street);
        head = (head << 8) | t.params.maxMediumBots;
        head = (head << 8) | t.params.maxStrongBots;
        head = (head << 8) | (t.params.chat ? 1 : 0) | (t.inviteSigner != address(0) ? 2 : 0);
        head = (head << 32) | seatBits;
        assembly ("memory-safe") {
            mstore(p, shl(56, head))
        }
        p += RECORD_HEAD;
        for (uint256 j; j < k; ++j) {
            address owner = owners[j];
            assembly ("memory-safe") {
                mstore(p, shl(96, owner))
            }
            p += OWNER_BYTES;
        }
        return p;
    }

    /// @notice The record's seat bits (occupied seats << 16 | seats sitting out) and the owners of
    ///         the `k` occupied seats, in seat order.
    function _seats(Table storage t, address[MAX_SEATS] memory owners)
        private
        view
        returns (uint256 seatBits, uint256 k)
    {
        uint256 seats = t.params.maxSeats;
        uint256 occupied = 0;
        uint256 sittingOut = 0;
        for (uint256 s; s < seats; ++s) {
            Seat storage seat = t.seats[s];
            SeatStatus status = seat.status;
            if (status == SeatStatus.Empty) continue;
            occupied |= 1 << s;
            if (status == SeatStatus.SittingOut) sittingOut |= 1 << s;
            owners[k++] = seat.owner;
        }
        seatBits = (occupied << 16) | sittingOut;
    }

    /// @notice Summaries of tables `ids` (section 4.6); `TableNotFound` for an id of no table.
    function tableInfos(mapping(uint256 => Table) storage tables, uint256 nextTableId, uint256[] calldata ids)
        external
        view
        returns (TableInfo[] memory out)
    {
        out = new TableInfo[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            uint256 id = ids[i];
            // The whole call fails for an id of no table (section 4.6), as `tableView` does.
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (id == 0 || id >= nextTableId) revert ITrustPoker.TableNotFound();
            Table storage t = tables[id];
            TableParams storage p = t.params;
            out[i] = TableInfo({
                createdBlock: t.createdBlock,
                maxSeats: p.maxSeats,
                mode: p.mode,
                dynamicPenalty: p.dynamicPenalty,
                isPrivate: t.inviteSigner != address(0),
                actionTimeout: p.timeouts.action,
                smallBlind: p.smallBlind,
                bigBlind: p.bigBlind,
                minBuyIn: p.minBuyIn,
                maxBuyIn: p.maxBuyIn,
                bond: p.bond,
                host: t.host,
                hostOperator: t.hostOperator,
                maxMediumBots: p.maxMediumBots,
                maxStrongBots: p.maxStrongBots,
                chat: p.chat,
                name: p.name
            });
        }
    }

    /// @notice Ciphertext and accumulator of a stored card of the last final deck.
    function card(Table storage t, uint8 deckIndex)
        external
        view
        returns (Point memory c1, Point memory c2, Point memory acc, uint16 mask, uint8 cardId)
    {
        Hand storage h = t.hand;
        uint256 n = h.n;
        // The deck of the current (or last) hand exists once the last shuffle round was accepted.
        if (n == 0 || h.shuffleRound != n || h.state == HandState.KeyGen || h.state == HandState.Shuffle) {
            revert ITrustPoker.WrongState();
        }
        if (deckIndex >= 32 || HandOps.storedMask(n) & (uint32(1) << deckIndex) == 0) {
            revert ITrustPoker.BadCardSet();
        }
        CardSlot storage c = h.cards[deckIndex];
        c1 = G1.load(c.c1);
        c2 = G1.load(c.c2);
        (mask, cardId) = HandOps.cardMeta(t, deckIndex);
        // A community card of a resilient hand holds the hand-key parts from `DealHole` (section 6.4).
        if (mask != 0 || (c.tag == t.handId && c.partMask != 0)) acc = G1.load(c.acc);
    }
}
