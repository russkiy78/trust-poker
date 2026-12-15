// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {
    HandState,
    Street,
    Action,
    SeatStatus,
    RedealStep,
    TableMode
} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Seat, Deps, SettleKind, MAX_SEATS, NONE, D0} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {SettlementLib} from "./SettlementLib.sol";
import {PrepLib} from "./PrepLib.sol";
import {RedealLib} from "./RedealLib.sol";

/// @title Hand start, positions, timeouts and muck (docs/PROTOCOL.md sections 5, 6.8, 8, 9.4).
/// @dev A community timeout in a resilient hand may start a recovery (sections 8.10, 8.11).
/// @notice Linked library; runs in the core's storage context.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - block-timestamp: protocol time is block.timestamp (PROTOCOL section 4.4); validators can shift
///           it by seconds only.
///         - reentrancy-events: every external call is a STATICCALL (verifiers, CardTable), a DELEGATECALL
///           into the core's own linked libraries, or a call to the bank bound to this core, which does not
///           call back.
///         - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), masks of those, timestamps
///           and block numbers (fit uint32/uint64), amounts bounded by the uint96 caps of section 4.1.
library HandLib {
    // ------------------------------------------------------------------ startHand (section 5)

    /// @notice Anyone, in `Idle`, with at least two ready seats.
    function startHand(Table storage t, uint256 tableId) external {
        Hand storage h = t.hand;
        if (h.state != HandState.Idle) revert ITrustPoker.WrongState();
        uint16 ready = _readySeats(t);
        if (HandOps.count(ready) < 2) revert ITrustPoker.NotEnoughReadySeats();

        (uint16 players, uint8 button, uint8 sb, uint8 bb) = _positions(t, ready);
        uint256 n;
        {
            // Section 5 rule 5a: posters join after the positions are set and move none of them.
            uint16 posters = _posters(t, ready & ~players & ~HandOps.bit(sb) & ~HandOps.bit(button));
            n = _setRoster(t, players | posters, posters);
        }
        uint64 handId = t.handId + 1;
        t.handId = handId;
        h.buttonSeat = button;
        h.sbSeat = sb;
        h.bbSeat = bb;
        h.sbPosted = h.rosterPos[sb] != 0;
        _resetHand(t, n);
        _postBlinds(t, n);

        h.state = HandState.KeyGen;
        _announce(h, tableId, handId, n);
        // Section 6.10: a usable preparation of this hand is adopted (it enters and arms the state
        // that follows from it); otherwise it is discarded and key generation starts.
        if (!PrepLib.adopt(t, tableId)) HandOps.arm(t, tableId, t.params.timeouts.keyGen);
    }

    /// @notice `HandStarted` from the hand's header (a separate frame keeps `startHand` within the
    ///         stack limit).
    function _announce(Hand storage h, uint256 tableId, uint64 handId, uint256 n) private {
        uint8[] memory rosterOut = new uint8[](n);
        for (uint256 i; i < n; ++i) {
            rosterOut[i] = h.roster[i];
        }
        // forge-lint: disable-start(reentrancy-events)
        emit ITrustPoker.HandStarted(
            tableId,
            handId,
            rosterOut,
            h.buttonSeat,
            h.sbPosted ? h.sbSeat : NONE,
            h.bbSeat,
            h.posters,
            h.resilient
        );
        // forge-lint: disable-end(reentrancy-events)
    }

    /// @notice Roster in ascending seat order; every participant becomes established, its eviction
    ///         clock and its `postToEnter` flag are cleared (it was dealt in, sections 4.2, 5).
    ///         `posters` (seat bits, a subset of `players`) are recorded by roster index.
    function _setRoster(Table storage t, uint16 players, uint16 posters) private returns (uint256 n) {
        uint8[9] memory roster;
        uint8[9] memory rosterPos;
        uint16 posterBits = 0;
        for (uint256 s; s < MAX_SEATS; ++s) {
            uint16 b = HandOps.bit(s);
            if (players & b == 0) continue;
            // forge-lint: disable-next-line(unsafe-typecast)
            roster[n] = uint8(s);
            // forge-lint: disable-next-line(unsafe-typecast)
            rosterPos[s] = uint8(n + 1);
            Seat storage seat = t.seats[s];
            seat.established = true;
            seat.sitOutSince = 0;
            seat.postToEnter = false;
            if (posters & b != 0) posterBits |= HandOps.bit(n);
            ++n;
        }
        t.hand.roster = roster;
        t.hand.rosterPos = rosterPos;
        // forge-lint: disable-next-line(unsafe-typecast)
        t.hand.n = uint8(n);
        t.hand.posters = posterBits;
    }

    /// @notice Section 5 rule 5a: the seats of `candidates` (ready, not participants, neither
    ///         `sbSeat` nor `buttonSeat`) that post to enter: flag set, not established, no strikes,
    ///         and chips for both blinds, so a dead small blind is always a whole `smallBlind`.
    function _posters(Table storage t, uint16 candidates) private view returns (uint16 posters) {
        if (candidates == 0) return 0;
        uint128 need = t.params.bigBlind + t.params.smallBlind;
        for (uint256 s; s < MAX_SEATS; ++s) {
            if (candidates & HandOps.bit(s) == 0) continue;
            Seat storage seat = t.seats[s];
            if (seat.postToEnter && !seat.established && seat.strikes == 0 && seat.stack >= need) {
                posters |= HandOps.bit(s);
            }
        }
    }

    /// @notice Per-hand header, masks and betting variables (section 7.1).
    function _resetHand(Table storage t, uint256 n) private {
        Hand storage h = t.hand;
        h.street = Street.Preflop;
        h.toAct = NONE;
        h.shuffleRound = 0;
        h.settleKind = SettleKind.Normal;
        // forge-lint: disable-next-line(unsafe-typecast)
        h.startBlock = uint64(block.number);
        h.keyMask = 0;
        uint16 everyone = HandOps.all(n);
        h.obligedMask = everyone;
        h.pendingMask = everyone;
        h.actedMask = 0;
        h.foldedMask = 0;
        h.allInMask = 0;
        h.releasedMask = 0;
        h.offenderMask = 0;
        h.struckMask = 0;
        h.frozenMask = 0;
        h.forfeitMask = 0;
        h.toActMask = 0;
        h.holders = everyone;
        // Section 6.1: a resilient table escrows the keys of a hand of three or more.
        h.resilient = n >= 3 && t.params.mode == TableMode.Resilient;
        h.recovered = NONE;
        h.recObligedMask = 0;
        h.recPendingMask = 0;
        h.runoutHands = false;
        h.tier = HandOps.TIER_A;
        h.deckGen = 0;
        h.designate = false;
        h.opener = NONE;
        h.redeal.step = RedealStep.None;
        // The deck chain starts at D0 (section 6.1); written here rather than with the last
        // key, where a table's first hand would pay for the fresh slot.
        h.deckChain = D0;
        h.board = [uint8(0), 0, 0, 0, 0];
        uint128 bigBlind = t.params.bigBlind;
        h.currentBet = bigBlind;
        h.raiseIncrement = bigBlind;
    }

    /// @notice Blinds move from stack to contribution; a short stack posts all and is all-in
    ///         (section 5 step 7). A poster posts the big blind live and the small blind dead: the
    ///         dead one leaves its stack but is no contribution (section 10.2).
    function _postBlinds(Table storage t, uint256 n) private {
        Hand storage h = t.hand;
        uint8 bb = h.bbSeat;
        uint8 sb = h.sbPosted ? h.sbSeat : NONE;
        uint16 posters = h.posters;
        for (uint256 i; i < n; ++i) {
            uint8 s = h.roster[i];
            uint128 blind = 0;
            uint128 dead = 0;
            if (s == bb) {
                blind = t.params.bigBlind;
            } else if (s == sb) {
                blind = t.params.smallBlind;
            } else if (posters & HandOps.bit(i) != 0) {
                (blind, dead) = (t.params.bigBlind, t.params.smallBlind);
            }
            uint128 posted = 0;
            if (blind != 0) {
                Seat storage seat = t.seats[s];
                uint128 stack = seat.stack;
                posted = blind < stack ? blind : stack;
                // A poster holds at least BB + SB (rule 5a), so its dead blind is whole.
                uint128 left = stack - posted - dead;
                seat.stack = left;
                if (left == 0) h.allInMask |= HandOps.bit(i);
            }
            h.contribution[i] = posted;
            h.streetAmount[i] = posted;
            h.level[i] = 0;
        }
    }

    /// @notice Seats that are `Ready`, have chips and a full bond (section 4.2).
    function _readySeats(Table storage t) private view returns (uint16 ready) {
        uint256 maxSeats = t.params.maxSeats;
        uint128 bond = t.params.bond;
        for (uint256 s; s < maxSeats; ++s) {
            Seat storage seat = t.seats[s];
            if (seat.status == SeatStatus.Ready && seat.stack > 0 && seat.bond >= bond) {
                ready |= HandOps.bit(s);
            }
        }
    }

    /// @notice Participants (seat bitmask) and positions (section 5).
    function _positions(Table storage t, uint16 ready)
        private
        view
        returns (uint16 players, uint8 button, uint8 sb, uint8 bb)
    {
        if (!t.hasHistory) {
            // First hand: all ready seats, positions from the lowest seats.
            players = ready;
            uint8 s0 = HandOps.lowest(ready);
            uint16 rest = ready & ~HandOps.bit(s0);
            uint8 s1 = HandOps.lowest(rest);
            if (HandOps.count(ready) == 2) return (players, s0, s0, s1);
            uint8 s2 = HandOps.lowest(rest & ~HandOps.bit(s1));
            return (players, s0, s1, s2);
        }
        // Later hands. Rule 1: the big blind moves to the next ready seat.
        bb = _nextReadyAfter(ready, t.lastBBSeat);
        // Rule 2: established ready seats plus the big blind.
        for (uint256 s; s < MAX_SEATS; ++s) {
            if (ready & HandOps.bit(s) != 0 && t.seats[s].established) players |= HandOps.bit(s);
        }
        players |= HandOps.bit(bb);
        // Rule 3: fewer than two participants -> every ready seat plays.
        bool rule3 = HandOps.count(players) < 2;
        if (rule3) players = ready;
        if (HandOps.count(players) == 2) {
            // Rule 4: heads-up, the other participant is small blind and button.
            uint8 other = HandOps.lowest(players & ~HandOps.bit(bb));
            return (players, other, other, bb);
        }
        // Fresh start: after rule 3, or when rule 5 would put the button (the last small-blind
        // seat) on the big blind, positions are laid out as in a first hand anchored at the big
        // blind. The small blind (the last big-blind seat) can never coincide with the big blind:
        // with two ready seats the big blind always moves (rule 1).
        if (rule3 || t.lastSBSeat == bb) {
            sb = _previousIn(players, bb);
            return (players, _previousIn(players, sb), sb, bb);
        }
        // Rule 5: small blind on the last big-blind seat (possibly dead), button on the last
        // small-blind seat (possibly empty).
        return (players, t.lastSBSeat, t.lastBBSeat, bb);
    }

    /// @notice First seat of `players` counter-clockwise from `seat` (descending, wrapping).
    function _previousIn(uint16 players, uint256 seat) private pure returns (uint8) {
        for (uint256 k = 1; k <= MAX_SEATS; ++k) {
            uint256 s = (seat + MAX_SEATS - k) % MAX_SEATS;
            // forge-lint: disable-next-line(unsafe-typecast)
            if (players & HandOps.bit(s) != 0) return uint8(s);
        }
        return NONE; // unreachable: at least three participants
    }

    /// @notice First seat of `ready` clockwise after `seat` (ascending index, wrapping).
    function _nextReadyAfter(uint16 ready, uint256 seat) private pure returns (uint8) {
        for (uint256 k = 1; k <= MAX_SEATS; ++k) {
            uint256 s = (seat + k) % MAX_SEATS;
            // forge-lint: disable-next-line(unsafe-typecast)
            if (ready & HandOps.bit(s) != 0) return uint8(s);
        }
        return NONE; // unreachable: at least two seats are ready
    }

    // ------------------------------------------------------------------ muck (section 6.8)

    /// @notice `handId` names the hand whose showdown the player gives up (section 6.8).
    function muck(Table storage t, uint256 tableId, uint64 handId) external {
        Hand storage h = t.hand;
        if (handId != t.handId) revert ITrustPoker.StaleAction();
        if (h.state == HandState.Runout) revert ITrustPoker.MuckNotAllowed();
        if (h.state != HandState.Showdown) revert ITrustPoker.WrongState();
        uint8 i = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(i);
        if (h.pendingMask & b == 0) {
            if (h.obligedMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
            revert ITrustPoker.NotObligated();
        }
        uint16 nonFolded = HandOps.all(h.n) & ~h.foldedMask;
        if (nonFolded == b) revert ITrustPoker.MuckNotAllowed();
        h.foldedMask |= b;
        h.pendingMask &= ~b;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.Mucked(tableId, t.handId, h.roster[i], false);
        if (HandOps.count(nonFolded & ~b) == 1) {
            // The last non-folded player wins without revealing.
            HandOps.enterSettle(t, tableId, SettleKind.Normal);
        } else {
            HandOps.advance(t, tableId);
        }
    }

    // ------------------------------------------------------------------ designation (section 6.11)

    /// @notice Anyone, in a later block than the one that opened the current phases: fixes a
    ///         pending draw and does nothing else (no deadline moves). Reverts `DesignationPending`
    ///         in that block; without a pending draw it changes nothing. The open tier keeps an
    ///         obligation: before the draw every contender of it that submitted fixed the draw first.
    function designate(Table storage t, uint256 tableId) external {
        HandOps.resolveDesignation(t, tableId);
    }

    // ------------------------------------------------------------------ timeout (section 8)

    /// @notice Anyone, after the deadline. The effect depends only on the state.
    function timeout(Table storage t, Deps memory deps, uint256 tableId) external {
        Hand storage h = t.hand;
        HandState s = h.state;
        if (s == HandState.Idle || s == HandState.Settle) revert ITrustPoker.WrongState();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= h.deadline) revert ITrustPoker.DeadlineNotReached();
        if (s == HandState.KeyGen || s == HandState.Shuffle) {
            // Section 8.1: every seat with an unfulfilled obligation is an offender.
            SettlementLib.cancel(t, deps, tableId, h.pendingMask, t.params.penalties.pre);
        } else if (s == HandState.DealHole) {
            // Section 8.2.
            SettlementLib.cancel(t, deps, tableId, h.pendingMask, t.params.penalties.deal);
        } else if (s == HandState.Bet) {
            // Sections 7.6, 8.3: automatic check or fold, no penalty.
            uint8 i = h.toAct;
            t.seats[h.roster[i]].sitOutNext = true;
            Action a = h.streetAmount[i] == h.currentBet ? Action.Check : Action.Fold;
            HandOps.applyAction(t, tableId, i, a, 0, true);
            HandOps.advance(t, tableId);
        } else {
            // Penalties stay in the hand's pool until its end (section 10.4).
            _shareTimeout(t, deps, tableId);
        }
    }

    /// @notice Timeout in `Reveal`, `Runout`, `Showdown` or `Redeal` (sections 8.4 to 8.7, 8.10,
    ///         8.12, 9.4). Every seat with an open obligation of the current phase, tier or step (its
    ///         own shares or its recovery shares) failed. In a community state and in `Redeal` each is
    ///         an offender and folds (section 8.6); at a table with dynamic penalties a failing
    ///         contender at a community card with three or more contenders also has an amount frozen
    ///         (section 8.12); the only offender of a resilient hand's first failure is recovered
    ///         (section 8.10), otherwise a new deck follows. In a hole state each mucks by force
    ///         with a strike (sections 8.5, 8.9).
    function _shareTimeout(Table storage t, Deps memory deps, uint256 tableId) private {
        Hand storage h = t.hand;
        // A designated contender not drawn yet is drawn now (section 6.11): the deadline lies after
        // block `b`. Its obligation then belongs to the last tier, so it did not fail in this one.
        HandOps.resolveDesignation(t, tableId);
        uint16 failed = h.pendingMask | h.recPendingMask;
        if (failed == 0) {
            // The draw left the open tier with nothing owed (it held only the designated contender):
            // the next tier opens.
            HandOps.advance(t, tableId);
            return;
        }
        h.pendingMask = 0;
        h.recPendingMask = 0;
        h.recObligedMask = 0;
        uint256 n = h.n;
        if (h.state == HandState.Redeal || HandOps.communityState(h)) {
            // Section 8.10: the first failure of a resilient hand, with one offender, on its first
            // deck (a community state with no offender yet is on it).
            bool recover = h.resilient && h.offenderMask == 0 && h.state != HandState.Redeal
                && HandOps.count(failed) == 1;
            // Section 8.12: a contender failing at a community card with three or more contenders
            // (the failing ones counted) has `L − P_mid` frozen as far as its bond and stack hold.
            uint256 freeze = HandOps.communityState(h) && HandOps.count(HandOps.contenders(h)) >= 3
                ? HandOps.liability(t)
                : 0;
            uint128 pMid = t.params.penalties.mid;
            for (uint256 i; i < n; ++i) {
                uint16 b = HandOps.bit(i);
                if (failed & b == 0) continue;
                // A folded holder pays the same and stays folded (sections 8.6, 9.4).
                bool contender = h.foldedMask & b == 0;
                HandOps.penalize(t, tableId, i, pMid, contender);
                // forge-lint: disable-next-line(unsafe-typecast)
                if (contender && freeze != 0) _freeze(t, tableId, i, uint128(freeze) - pMid);
                h.foldedMask |= b;
            }
            if (recover && HandOps.count(HandOps.contenders(h)) >= 2) {
                HandOps.startRecovery(t, tableId, HandOps.lowest(failed));
                return;
            }
            RedealLib.afterCommunityFailure(t, deps, tableId);
            return;
        }
        // Sections 8.5, 8.9: hole failures, each a strike. If nobody else is left, those players stay
        // in with equal hands; if one is left, it wins.
        bool split = HandOps.contenders(h) & ~failed == 0;
        for (uint256 i; i < n; ++i) {
            uint16 b = HandOps.bit(i);
            if (failed & b == 0) continue;
            _strike(t, i);
            if (split) continue;
            h.foldedMask |= b;
            // forge-lint: disable-next-line(reentrancy-events)
            emit ITrustPoker.Mucked(tableId, t.handId, h.roster[i], true);
        }
        if (split) HandOps.enterSettle(t, tableId, SettleKind.Split);
        else if (HandOps.count(HandOps.contenders(h)) == 1) HandOps.enterSettle(t, tableId, SettleKind.Normal);
        else HandOps.advance(t, tableId);
    }

    /// @notice A strike without a penalty (a hole failure, sections 8.5, 8.9): `strikes += 1`,
    ///         `handsSinceStrike = 0`, `sitOutNext`; the hand does not count as clean for it.
    function _strike(Table storage t, uint256 i) private {
        Hand storage h = t.hand;
        Seat storage seat = t.seats[h.roster[i]];
        uint8 strikes = seat.strikes;
        if (strikes < type(uint8).max) seat.strikes = strikes + 1;
        seat.handsSinceStrike = 0;
        seat.sitOutNext = true;
        h.struckMask |= HandOps.bit(i);
    }

    /// @notice Section 8.12: `min(amount, bond + stack)` of roster index `i` taken from its bond,
    ///         then its stack, and held apart until the end of the hand, with its withheld cards:
    ///         the street's in `Reveal`, every unrevealed one in `Runout` step 1.
    function _freeze(Table storage t, uint256 tableId, uint256 i, uint128 amount) private {
        Hand storage h = t.hand;
        uint8 seatIdx = h.roster[i];
        Seat storage seat = t.seats[seatIdx];
        uint128 bond = seat.bond;
        uint128 fromBond = bond < amount ? bond : amount;
        uint128 stack = seat.stack;
        uint128 rest = amount - fromBond;
        uint128 fromStack = stack < rest ? stack : rest;
        if (fromBond + fromStack == 0) return;
        seat.bond = bond - fromBond;
        seat.stack = stack - fromStack;
        h.frozenBond[i] = fromBond;
        h.frozenStack[i] = fromStack;
        uint32 withheld = HandOps.unrevealed(t);
        if (h.state == HandState.Reveal) withheld &= HandOps.streetMask(h.n, h.street);
        h.withheld[i] = withheld;
        h.frozenMask |= HandOps.bit(i);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.Frozen(tableId, t.handId, seatIdx, fromBond, fromStack, withheld);
    }
}
