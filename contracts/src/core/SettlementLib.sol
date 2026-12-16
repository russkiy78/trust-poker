// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {HandState, HandOutcome} from "../interfaces/ITrustPokerTypes.sol";
import {ICardTable} from "../interfaces/ICardTable.sol";
import {Table, Hand, Seat, CardSlot, Deps, SettleKind, Paid, NONE} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {IBank} from "../interfaces/IBank.sol";
import {ShareOps} from "./ShareOps.sol";
import {HandRank} from "../lib/HandRank.sol";

/// @title Settlement, cancellation, void, penalty sharing and end-of-hand processing
///        (docs/PROTOCOL.md sections 8.1, 8.2, 8.6, 8.8, 8.9, 10).
/// @notice Linked library; runs in the core's storage context.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - calls-loop: loops are bounded (at most 9 seats or 5 cards) and call only the bank or CardTable.
///         - reentrancy-events: every external call is a STATICCALL (verifiers, CardTable), a DELEGATECALL
///           into the core's own linked libraries, or a call to the bank bound to this core, which does not
///           call back.
///         - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), masks of those, timestamps
///           and block numbers (fit uint32/uint64), amounts bounded by the uint96 caps of section 4.1.
library SettlementLib {
    // ------------------------------------------------------------------ settle (section 10)

    /// @notice Anyone, in `Settle`.
    function settle(Table storage t, Deps memory deps, uint256 tableId) external {
        Hand storage h = t.hand;
        if (h.state != HandState.Settle) revert ITrustPoker.WrongState();
        uint256 n = h.n;
        bool equal = h.settleKind == SettleKind.Split;
        uint16 live = HandOps.contenders(h);
        uint32[9] memory score;
        if (!equal && HandOps.count(live) >= 2) {
            // Section 10.1: card recovery for every live player; a bad card voids the hand.
            bool ok;
            uint8[18] memory ids;
            (ok, score, ids) = _scores(t, deps, live);
            if (!ok) {
                _void(t, deps, tableId, HandOutcome.ProtocolFault);
                return;
            }
            for (uint256 idx; idx < 2 * n; ++idx) {
                if (ids[idx] == 0) continue;
                h.cards[idx].cardId = ids[idx];
                // forge-lint: disable-next-line(reentrancy-events,unsafe-typecast)
                emit ITrustPoker.CardRevealed(tableId, t.handId, uint8(idx), ids[idx]);
            }
        } else {
            equal = true;
        }
        if (live == 0) {
            // Unreachable (a hand nobody can win is voided, section 8.6); fails safe.
            _void(t, deps, tableId, HandOutcome.Voided);
            return;
        }
        _distribute(t, tableId, live, score, equal);
        _sharePenalties(t, tableId);
        uint128 burned = _settleFrozen(t, tableId);
        // forge-lint: disable-start(reentrancy-events)
        emit ITrustPoker.HandEnded(
            tableId,
            t.handId,
            h.settleKind == SettleKind.Split ? HandOutcome.SplitSettled : HandOutcome.Settled
        );
        // forge-lint: disable-end(reentrancy-events)
        _endOfHand(t, deps, tableId, true, burned);
    }

    /// @notice Decodes the hole cards of `live` and evaluates their hands. Returns false on a
    ///         protocol fault: a point that is not a card, or a repeated card (section 8.8).
    function _scores(Table storage t, Deps memory deps, uint16 live)
        private
        view
        returns (bool ok, uint32[9] memory score, uint8[18] memory ids)
    {
        Hand storage h = t.hand;
        uint256 n = h.n;
        uint16 full = HandOps.all(n);
        uint8[5] memory board = h.board;
        uint64 seen = 0;
        uint8[7] memory cards;
        for (uint256 k; k < 5; ++k) {
            // Unreachable (both share states reveal the whole board first); fails safe.
            if (board[k] == 0) return (false, score, ids);
            seen |= uint64(1) << board[k];
            cards[k] = board[k] - 1;
        }
        for (uint256 i; i < n; ++i) {
            if (live & HandOps.bit(i) == 0) continue;
            for (uint256 j; j < 2; ++j) {
                uint8 id = _decode(t, deps, i + j * n, full);
                if (id == 0 || seen & (uint64(1) << id) != 0) return (false, score, ids);
                seen |= uint64(1) << id;
                cards[5 + j] = id - 1;
                ids[i + j * n] = id;
            }
            score[i] = HandRank.score(cards);
        }
        return (true, score, ids);
    }

    /// @notice Card id of hole card `idx` from `c2 - acc`; 0 if the accumulator is incomplete
    ///         or the point is not a card.
    function _decode(Table storage t, Deps memory deps, uint256 idx, uint16 full)
        private
        view
        returns (uint8)
    {
        CardSlot storage c = t.hand.cards[idx];
        if (c.tag != t.handId || c.mask != full) return 0;
        // forge-lint: disable-next-line(calls-loop)
        return ICardTable(deps.cardTable).idOf(ShareOps.plaintext(c));
    }

    /// @notice Working data of a pot distribution (roster-indexed arrays).
    struct Pot {
        uint256 n;
        uint16 live;
        bool equal;
        uint128[9] c;
        uint32[9] score;
        uint8[9] order;
        uint128[9] won;
        uint128 dead; // the posters' dead small blinds, added to the lowest level (section 10.2)
    }

    /// @notice Pot levels (section 10.2, docs/ARCHITECTURE.md section 8). `equal`: all eligible
    ///         live players win each level (a split settle, or a single live player). `live != 0`.
    function _distribute(Table storage t, uint256 tableId, uint16 live, uint32[9] memory score, bool equal)
        private
    {
        Hand storage h = t.hand;
        Pot memory p;
        p.n = h.n;
        p.live = live;
        p.equal = equal;
        p.c = h.contribution;
        p.score = score;
        p.dead = _deadMoney(t);

        (uint128[9] memory levels, uint256 nLevels) = _levels(p.c, live, p.n);
        p.order = _clockwiseAfter(h, p.n);
        uint128 prev = 0;
        for (uint256 k; k < nLevels; ++k) {
            uint128 cap = levels[k];
            uint128 amount = _levelAmount(p, prev, cap, k == nLevels - 1);
            // Section 10.2: the posters' dead small blinds belong to the lowest level.
            if (k == 0) amount += p.dead;
            _award(h, tableId, t.handId, k, amount, _winners(p, cap), p);
            prev = cap;
        }
        for (uint256 i; i < p.n; ++i) {
            if (p.won[i] != 0) t.seats[h.roster[i]].stack += p.won[i];
        }
    }

    /// @notice Chips of level (prev, cap]: every participant pays up to the cap; on the top
    ///         level, chips of folded players above it are added.
    function _levelAmount(Pot memory p, uint128 prev, uint128 cap, bool top)
        private
        pure
        returns (uint128 amount)
    {
        for (uint256 i; i < p.n; ++i) {
            uint128 ci = p.c[i];
            if (ci > prev) amount += (ci < cap ? ci : cap) - prev;
            if (top && ci > cap) amount += ci - cap;
        }
    }

    /// @notice Eligible live players (contribution >= cap) with the best hand; all of them if
    ///         `equal`.
    function _winners(Pot memory p, uint128 cap) private pure returns (uint16 winners) {
        uint32 best = 0;
        for (uint256 i; i < p.n; ++i) {
            uint16 b = HandOps.bit(i);
            if (p.live & b == 0 || p.c[i] < cap) continue;
            uint32 sc = p.score[i];
            if (p.equal || sc == best) {
                winners |= b;
            } else if (sc > best) {
                best = sc;
                winners = b;
            }
        }
    }

    /// @notice Splits `amount` equally among `winners`; odd chips go one each to the winners
    ///         clockwise from the first seat after the button.
    function _award(
        Hand storage h,
        uint256 tableId,
        uint64 handId,
        uint256 k,
        uint128 amount,
        uint16 winners,
        Pot memory p
    ) private {
        uint256 w = HandOps.count(winners);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 share = uint128(amount / w);
        uint256 odd = amount % w;
        uint8[] memory seats = new uint8[](w);
        uint256 m = 0;
        for (uint256 o; o < p.n; ++o) {
            uint256 i = p.order[o];
            if (winners & HandOps.bit(i) == 0) continue;
            p.won[i] += share + (m < odd ? 1 : 0);
            seats[m++] = h.roster[i];
        }
        // forge-lint: disable-next-line(reentrancy-events,unsafe-typecast)
        emit ITrustPoker.PotAwarded(tableId, handId, uint8(k), amount, seats);
    }

    /// @notice Distinct contributions of live players, ascending.
    function _levels(uint128[9] memory c, uint16 live, uint256 n)
        private
        pure
        returns (uint128[9] memory levels, uint256 count)
    {
        for (uint256 i; i < n; ++i) {
            if (live & HandOps.bit(i) == 0) continue;
            uint128 v = c[i];
            uint256 pos = 0;
            while (pos < count && levels[pos] < v) ++pos;
            if (pos < count && levels[pos] == v) continue;
            for (uint256 j = count; j > pos; --j) {
                levels[j] = levels[j - 1];
            }
            levels[pos] = v;
            ++count;
        }
    }

    /// @notice Roster indices in clockwise order starting with the first seat after the button.
    function _clockwiseAfter(Hand storage h, uint256 n) private view returns (uint8[9] memory order) {
        uint256 button = h.buttonSeat;
        uint256 start = 0;
        while (start < n && h.roster[start] <= button) ++start;
        for (uint256 k; k < n; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            order[k] = uint8((start + k) % n);
        }
    }

    // ------------------------------------------------------------------ cancel and void

    /// @notice Cancels a hand before betting (sections 8.1, 8.2): blinds return, every offender
    ///         pays `penalty`, shared among the others (section 10.4). Position history is unchanged.
    function cancel(Table storage t, Deps memory deps, uint256 tableId, uint16 offenders, uint128 penalty)
        external
    {
        _refund(t);
        uint256 n = t.hand.n;
        for (uint256 i; i < n; ++i) {
            if (offenders & HandOps.bit(i) != 0) HandOps.penalize(t, tableId, i, penalty, false);
        }
        _sharePenalties(t, tableId);
        uint128 burned = _settleFrozen(t, tableId);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.HandEnded(tableId, t.handId, HandOutcome.CancelledPreDeal);
        _endOfHand(t, deps, tableId, false, burned);
    }

    /// @notice Void (sections 8.6, 8.8): a protocol fault (`ProtocolFault`), or every player left
    ///         failed at a community card (`Voided`). Every contribution and dead small blind
    ///         returns, no penalty for the fault; penalties charged earlier in the hand are shared
    ///         (section 10.4).
    function voidHand(Table storage t, Deps memory deps, uint256 tableId, HandOutcome outcome) external {
        _void(t, deps, tableId, outcome);
    }

    function _void(Table storage t, Deps memory deps, uint256 tableId, HandOutcome outcome) private {
        _refund(t);
        _sharePenalties(t, tableId);
        uint128 burned = _settleFrozen(t, tableId);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.HandEnded(tableId, t.handId, outcome);
        _endOfHand(t, deps, tableId, false, burned);
    }

    // ------------------------------------------------------------------ penalty sharing (section 10.4)

    /// @notice Empties the hand's penalty pool into the stacks of the participants that were not
    ///         penalized in this hand, in equal shares; odd chips go one each to them clockwise
    ///         from the first seat after the button (as in section 10.2). With no such participant
    ///         every offender gets back what it paid. Runs before `_endOfHand`, so the shares
    ///         count in its sit-out checks and releases.
    function _sharePenalties(Table storage t, uint256 tableId) private {
        Hand storage h = t.hand;
        uint128 pool = h.penaltyPool;
        if (pool == 0) return;
        h.penaltyPool = 0;
        uint8[] memory seats = _recipients(h);
        uint256 r = seats.length;
        if (r == 0) {
            _returnPenalties(t, tableId, pool);
            return;
        }
        for (uint256 m; m < r; ++m) {
            // forge-lint: disable-next-line(unsafe-typecast)
            t.seats[seats[m]].stack += uint128(pool / r + (m < pool % r ? 1 : 0));
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.PenaltiesShared(tableId, t.handId, pool, seats);
    }

    /// @notice Nobody can receive the pool: every participant was penalized in this hand. Each
    ///         offender gets back what it paid, to its bond and stack as taken (section 10.4).
    function _returnPenalties(Table storage t, uint256 tableId, uint128 pool) private {
        Hand storage h = t.hand;
        uint16 offenders = h.offenderMask;
        uint8[] memory seats = new uint8[](HandOps.count(offenders));
        uint256 m;
        for (uint256 i; offenders >> i != 0; ++i) {
            if ((offenders >> i) & 1 == 0) continue;
            Paid storage paid = h.paid[i];
            uint8 seatIdx = h.roster[i];
            Seat storage seat = t.seats[seatIdx];
            seat.bond += paid.fromBond;
            seat.stack += paid.fromStack;
            seats[m++] = seatIdx;
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.PenaltiesReturned(tableId, t.handId, pool, seats);
    }

    /// @notice Seats of the participants without a penalty in this hand, clockwise from the
    ///         first seat after the button.
    function _recipients(Hand storage h) private view returns (uint8[] memory seats) {
        uint256 n = h.n;
        uint16 rec = HandOps.all(n) & ~h.offenderMask;
        seats = new uint8[](HandOps.count(rec));
        uint8[9] memory order = _clockwiseAfter(h, n);
        uint256 m = 0;
        for (uint256 o; o < n; ++o) {
            uint256 i = order[o];
            if (rec & HandOps.bit(i) != 0) seats[m++] = h.roster[i];
        }
    }

    /// @notice Every contribution returns to its player, and every dead small blind to its poster
    ///         (sections 8.1, 8.8).
    function _refund(Table storage t) private {
        Hand storage h = t.hand;
        uint256 n = h.n;
        uint16 posters = h.posters;
        uint128 smallBlind = t.params.smallBlind;
        for (uint256 i; i < n; ++i) {
            uint128 c = h.contribution[i];
            if (posters & HandOps.bit(i) != 0) c += smallBlind;
            if (c != 0) t.seats[h.roster[i]].stack += c;
        }
    }

    /// @notice The posters' dead small blinds (section 5 rule 5a): each is exactly `smallBlind`.
    function _deadMoney(Table storage t) private view returns (uint128) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint128(HandOps.count(t.hand.posters)) * t.params.smallBlind;
    }

    // ------------------------------------------------------------------ end of hand (section 10.5)

    /// @notice Frozen amounts (section 8.12), returned to bond and stack as taken, or burned if a
    ///         new deck replaced a withheld card; announced before `HandEnded`. Returns the amount
    ///         to burn.
    function _settleFrozen(Table storage t, uint256 tableId) private returns (uint128 burned) {
        Hand storage h = t.hand;
        uint16 frozen = h.frozenMask;
        if (frozen == 0) return 0;
        h.frozenMask = 0;
        uint16 burn = h.burnMask;
        for (uint256 i; frozen >> i != 0; ++i) {
            uint16 b = HandOps.bit(i);
            if (frozen & b == 0) continue;
            uint128 fromBond = h.frozenBond[i];
            uint128 fromStack = h.frozenStack[i];
            uint8 seatIdx = h.roster[i];
            bool lost = burn & b != 0;
            if (lost) {
                burned += fromBond + fromStack;
            } else {
                Seat storage seat = t.seats[seatIdx];
                seat.bond += fromBond;
                seat.stack += fromStack;
            }
            // forge-lint: disable-next-line(reentrancy-events)
            emit ITrustPoker.FrozenSettled(tableId, t.handId, seatIdx, fromBond + fromStack, lost);
        }
    }

    /// @notice Position history, strikes, forced removals, deferred leaves,
    ///         sit-outs; `Idle`. Checks-effects-interactions: every state change, `Idle` included,
    ///         happens before the bank calls (releases of vacated seats, then the burn).
    /// @param settled The hand ended through `Settle` (not cancelled or voided).
    /// @param burned Lost frozen amounts (sections 8.12, 10.4).
    function _endOfHand(Table storage t, Deps memory deps, uint256 tableId, bool settled, uint128 burned)
        private
    {
        Hand storage h = t.hand;
        uint256 n = h.n;
        if (settled) {
            t.hasHistory = true;
            t.lastBBSeat = h.bbSeat;
            t.lastSBSeat = h.sbSeat;
            _strikeDecay(t, n);
        }
        // Forced removals (section 8.9), then deferred leaves; the releases come last.
        (address[9] memory payee, uint256[9] memory amount, uint256 m) = _removeSeats(t, tableId, n);
        // Busted, short bond or sitting out next: `SittingOut`, not established.
        uint128 fullBond = t.params.bond;
        for (uint256 i; i < n; ++i) {
            uint8 s = h.roster[i];
            Seat storage seat = t.seats[s];
            if (seat.owner == address(0)) continue;
            if (seat.stack == 0 || seat.bond < fullBond || seat.sitOutNext) HandOps.sitOut(t, tableId, s);
        }

        h.state = HandState.Idle;
        h.toAct = NONE;
        h.tier = HandOps.TIER_A;
        h.designate = false;
        h.obligedMask = 0;
        h.pendingMask = 0;
        h.recObligedMask = 0;
        h.recPendingMask = 0;
        h.deadline = 0;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.StateChanged(tableId, t.handId, HandState.Idle, h.street, 0);

        for (uint256 k; k < m; ++k) {
            // forge-lint: disable-next-line(calls-loop)
            if (amount[k] != 0) IBank(deps.bank).release(payee[k], amount[k]);
        }
        if (burned != 0) IBank(deps.bank).burn(burned);
    }

    /// @notice Vacates the seats that reached `strikeLimit`, then those with a deferred leave
    ///         (state only). Returns the owners and amounts to release.
    function _removeSeats(Table storage t, uint256 tableId, uint256 n)
        private
        returns (address[9] memory payee, uint256[9] memory amount, uint256 m)
    {
        Hand storage h = t.hand;
        uint8 strikeLimit = t.params.strikeLimit;
        for (uint256 pass; pass < 2; ++pass) {
            for (uint256 i; i < n; ++i) {
                uint8 s = h.roster[i];
                Seat storage seat = t.seats[s];
                if (seat.owner == address(0)) continue;
                if (pass == 0 ? seat.strikes < strikeLimit : !seat.leaveRequested) continue;
                (payee[m], amount[m]) = HandOps.vacateSeat(t, tableId, s);
                ++m;
            }
        }
    }

    /// @notice Strike accounting of a settled hand (section 8.9): every participant without a strike
    ///         in it (a penalty or a forced muck) counts one more clean hand; `strikeDecayHands` of
    ///         them remove a strike.
    function _strikeDecay(Table storage t, uint256 n) private {
        Hand storage h = t.hand;
        uint16 decay = t.params.strikeDecayHands;
        uint16 offenders = h.offenderMask | h.struckMask;
        for (uint256 i; i < n; ++i) {
            if (offenders & HandOps.bit(i) != 0) continue;
            Seat storage seat = t.seats[h.roster[i]];
            uint16 hs = seat.handsSinceStrike + 1;
            if (hs >= decay) {
                if (seat.strikes > 0) --seat.strikes;
                hs = 0;
            }
            seat.handsSinceStrike = hs;
        }
    }
}
