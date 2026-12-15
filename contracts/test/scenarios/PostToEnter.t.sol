// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    HandState,
    Action,
    HandView,
    TableParams,
    SeatView
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.1 rows P10 to P16 (posting to enter, section 5 rule 5a).
///         SB 5, BB 10: a poster pays 10 live and 5 dead.
contract PostToEnterScenarios is TableHarness {
    function _seat(string memory name, uint8 seat, uint128 stack) internal {
        _join(_player(name), seat, stack);
    }

    function _post(uint8 seat, bool on) internal {
        vm.prank(seated[tid][seat].op);
        core.postToEnter(tid, on);
    }

    function _inHand(uint8 seat) internal view returns (bool) {
        HandView memory h = _hv();
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].seat == seat) return true;
        }
        return false;
    }

    function _deal4(string memory h0, string memory h1, string memory h2, string memory h3)
        internal
        pure
        returns (Deal memory d)
    {
        d.holes = new string[](4);
        (d.holes[0], d.holes[1], d.holes[2], d.holes[3]) = (h0, h1, h2, h3);
        d.board = "2c7d9hJs3d";
    }

    function _deal3(string memory h0, string memory h1, string memory h2)
        internal
        pure
        returns (Deal memory d)
    {
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = (h0, h1, h2);
        d.board = "2c7d9hJs3d";
    }

    /// @dev Every player still to act folds; the last one wins without a showdown.
    function _foldAround() internal {
        while (_state() == HandState.Bet) {
            _act(_toActSeat(), Action.Fold, 0);
        }
        _settle();
    }

    /// @dev Checks or calls every street down, then every non-folded player reveals; settles.
    function _toShowdownAndSettle() internal {
        while (_state() != HandState.Showdown) {
            if (_state() == HandState.Reveal) _fulfilAll();
            else _checkDownAndReveal();
        }
        _fulfilAll();
        _settle();
    }

    /// @dev Seats 1, 3, 5 established by a first hand (button 1, SB 3, BB 5; both fold to the BB),
    ///      then a newcomer "nina" at seat 4 (between the last SB and BB) with `postToEnter` on.
    ///      Without posting she would wait until the big blind reaches seat 4 (two hands later).
    ///      `tag` keeps the player names (addresses) of a second table distinct.
    function _threePlusPoster(TableParams memory p, string memory tag) internal {
        _createTable(p);
        _seat(string.concat("p1", tag), 1, 500);
        _seat(string.concat("p3", tag), 3, 500);
        _seat(string.concat("p5", tag), 5, 500);
        _dealHand(_deal3("AsKd", "QhQc", "5c6c"));
        _foldAround(); // stacks: 1: 500, 3: 495, 5: 505
        _seat(string.concat("nina", tag), 4, 500);
        _post(4, true);
        assertTrue(_seatView(4).postToEnter, "flag set");
    }

    /// P10: the newcomer is dealt in at the next hand; no position moves; it posts BB live and SB
    ///      dead, may check its live blind, and plays the next hand without posting.
    function test_P10_newcomerPostsBothBlinds() public {
        _threePlusPoster(_params(), "");
        // Hand 2: BB 1 (next ready seat after 5), SB 5 (last BB), button 3 (last SB).
        uint8[] memory roster = new uint8[](4);
        (roster[0], roster[1], roster[2], roster[3]) = (1, 3, 4, 5);
        _drainLogs();
        vm.expectEmit(true, true, false, true, address(core));
        emit ITrustPoker.HandStarted(tid, 2, roster, 3, 5, 1, uint16(1 << 2), true);
        core.startHand(tid);
        HandView memory h = _hv();
        assertEq(h.n, 4, "the poster is dealt in");
        assertEq(h.bbSeat, 1, "BB unchanged by the poster");
        assertEq(h.sbSeat, 5, "SB unchanged");
        assertEq(h.buttonSeat, 3, "button unchanged");
        uint256 ni = _rosterIndexOf(4);
        assertTrue(h.players[ni].posted, "posted");
        assertEq(h.players[ni].contribution, 10, "big blind live");
        assertEq(h.players[ni].streetAmount, 10, "counts toward its calls");
        assertEq(_stack(4), 485, "big blind and dead small blind left the stack");
        assertEq(h.pot, 5 + 10 + 10 + 5, "SB + BB + live BB + dead SB");
        assertEq(h.currentBet, 10);
        SeatView memory v = _seatView(4);
        assertTrue(v.established, "established");
        assertFalse(v.postToEnter, "flag cleared");
        _checkInvariants();

        // Holes by roster index (seats 1, 3, 4, 5): seat 1 wins, the poster loses.
        _submitKeys();
        _shuffle(_deal4("AsAd", "KsKd", "5c4h", "QhQc"));
        _fulfilCurrent();
        assertEq(_toActSeat(), 3, "first after the big blind");
        _act(3, Action.Call, 0);
        assertEq(_toActSeat(), 4, "the poster acts in seat order");
        assertTrue(_hv().players[ni].raiseOpen, "its live blind may still raise");
        _act(4, Action.Check, 0); // the option of a live big blind
        _act(5, Action.Call, 0);
        _act(1, Action.Check, 0);
        _assertState(HandState.Reveal);
        _toShowdownAndSettle();
        assertEq(_stack(1), 500 - 10 + 45, "the winner takes the dead small blind too");
        assertEq(_stack(4), 485, "the poster lost both blinds");
        assertEq(_stack(3), 485);
        assertEq(_stack(5), 495);
        _checkInvariants();

        // Hand 3: BB 3, SB 1, button 5; the former poster plays without posting.
        _startHand();
        h = _hv();
        assertEq(h.n, 4);
        assertEq(h.bbSeat, 3);
        assertEq(h.sbSeat, 1);
        assertEq(h.buttonSeat, 5);
        assertFalse(h.players[_rosterIndexOf(4)].posted, "no second post");
        assertEq(h.players[_rosterIndexOf(4)].contribution, 0);
        assertEq(h.pot, 15);
        _checkInvariants();
    }

    /// P11: a poster on the hand's button seat or small-blind seat is not dealt in; it posts in
    ///      once the positions have moved on.
    function test_P11_posterWaitsOnButtonOrSmallBlindSeat() public {
        // Button seat. Hand 1: button 0, SB 1, BB 2; the last SB leaves, a newcomer takes seat 1.
        _createTable(_params());
        _seat("p0", 0, 500);
        _seat("p1", 1, 500);
        _seat("p2", 2, 500);
        _seat("p3", 3, 500);
        _dealHand(_deal4("AsKd", "QhQc", "5c6c", "8d8h"));
        _foldAround();
        vm.prank(seated[tid][1].owner);
        core.leaveTable(tid);
        _seat("nina", 1, 500);
        _post(1, true);
        _startHand(); // hand 2: BB 3, SB 2, button 1 = the newcomer's seat
        HandView memory h = _hv();
        assertEq(h.buttonSeat, 1);
        assertEq(h.sbSeat, 2);
        assertEq(h.bbSeat, 3);
        assertEq(h.n, 3, "no post on the button seat");
        assertFalse(_inHand(1));
        assertTrue(_seatView(1).postToEnter, "flag kept");
        assertFalse(_seatView(1).established);
        _checkInvariants();
        _submitKeys();
        _shuffle(_deal3("AsKd", "QhQc", "5c6c"));
        _fulfilCurrent();
        _foldAround();
        _startHand(); // hand 3: BB 0, SB 3, button 2: seat 1 posts
        h = _hv();
        assertEq(h.bbSeat, 0);
        assertEq(h.sbSeat, 3);
        assertEq(h.buttonSeat, 2);
        assertEq(h.n, 4, "dealt in by posting once the positions moved on");
        assertTrue(h.players[_rosterIndexOf(1)].posted);
        assertEq(h.pot, 5 + 10 + 10 + 5);
        _checkInvariants();

        // Small-blind seat. Hand 1: button 0, SB 1, BB 2; the last BB leaves, a newcomer takes it.
        _createTable(_params());
        _seat("q0", 0, 500);
        _seat("q1", 1, 500);
        _seat("q2", 2, 500);
        _seat("q3", 3, 500);
        _dealHand(_deal4("AsKd", "QhQc", "5c6c", "8d8h"));
        _foldAround();
        vm.prank(seated[tid][2].owner);
        core.leaveTable(tid);
        _seat("olga", 2, 500);
        _post(2, true);
        _startHand(); // hand 2: BB 3, small blind on seat 2 (dead), button 1
        h = _hv();
        assertEq(h.bbSeat, 3);
        assertEq(h.sbSeat, type(uint8).max, "dead small blind: nobody of the hand on seat 2");
        assertEq(h.n, 3, "no post on the small-blind seat");
        assertFalse(_inHand(2));
        assertTrue(_seatView(2).postToEnter);
        assertEq(h.pot, 10);
        _checkInvariants();
    }

    /// P12: no post with strikes, nor with less than BB + SB; sitting out clears the flag.
    function test_P12_postRules() public {
        // Strikes: seat 2 misses KeyGen of the first hand.
        _createTable(_params());
        _seat("p0", 0, 500);
        _seat("p1", 1, 500);
        _seat("p2", 2, 500);
        _startHand();
        _submitKey(_rosterIndexOf(0));
        _submitKey(_rosterIndexOf(1));
        _timeout();
        assertEq(_seatView(2).strikes, 1);
        Player memory p2 = seated[tid][2];
        vm.startPrank(p2.op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.expectRevert(ITrustPoker.PostNotAllowed.selector);
        core.postToEnter(tid, true);
        core.postToEnter(tid, false); // clearing is always allowed
        core.leaveTable(tid);
        vm.stopPrank();
        _join(p2, 2, 500); // strikes outlive the seat (section 8.9)
        vm.prank(p2.op);
        vm.expectRevert(ITrustPoker.PostNotAllowed.selector);
        core.postToEnter(tid, true);
        vm.prank(stranger);
        vm.expectRevert(ITrustPoker.NotSeated.selector);
        core.postToEnter(tid, true);
        _checkInvariants();

        // Short stack: 12 < BB + SB; it waits until a top-up, then posts.
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        _seat("q1", 1, 500);
        _seat("q3", 3, 500);
        _seat("q5", 5, 500);
        _dealHand(_deal3("AsKd", "QhQc", "5c6c"));
        _foldAround();
        _seat("nina", 4, 12);
        _post(4, true);
        _startHand(); // hand 2: BB 1, SB 5, button 3
        assertEq(_hv().n, 3, "short of BB + SB: not dealt in");
        assertFalse(_inHand(4));
        assertTrue(_seatView(4).postToEnter, "flag kept");
        _submitKeys();
        _shuffle(_deal3("AsKd", "QhQc", "5c6c"));
        _fulfilCurrent();
        _foldAround();
        vm.prank(seated[tid][4].op);
        core.topUp(tid, 3); // exactly BB + SB
        _startHand(); // hand 3: BB 3, SB 1, button 5
        HandView memory h = _hv();
        assertEq(h.n, 4);
        assertTrue(h.players[_rosterIndexOf(4)].posted);
        assertTrue(h.players[_rosterIndexOf(4)].allIn, "all-in with the live big blind");
        assertEq(_stack(4), 0);
        _checkInvariants();

        // Sitting out clears the flag; sitting in again waits for the big blind.
        _createTable(_params());
        _seat("r1", 1, 500);
        _seat("r3", 3, 500);
        _seat("r5", 5, 500);
        _dealHand(_deal3("AsKd", "QhQc", "5c6c"));
        _foldAround();
        _seat("olga", 4, 500);
        _post(4, true);
        vm.startPrank(seated[tid][4].op);
        core.sitOut(tid);
        assertFalse(_seatView(4).postToEnter, "sitting out clears the flag");
        core.sitIn(tid);
        vm.stopPrank();
        _startHand();
        assertEq(_hv().n, 3, "back in, it waits for the big blind");
        _checkInvariants();
    }

    /// P13: heads-up plus a poster: a hand of three with the heads-up positions (SB = button);
    ///      the next hand rotates from them.
    function test_P13_headsUpPlusPoster() public {
        _headsUp(0, 500, 2, 500);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0); // hand 1: button/SB 0, BB 2
        _settle();
        _seat("nina", 1, 500);
        _post(1, true);
        _startHand(); // hand 2: BB 0, SB and button 2 (rule 4), poster 1
        HandView memory h = _hv();
        assertEq(h.n, 3);
        assertEq(h.bbSeat, 0);
        assertEq(h.sbSeat, 2, "heads-up layout kept");
        assertEq(h.buttonSeat, 2);
        assertTrue(h.players[_rosterIndexOf(1)].posted);
        assertEq(h.pot, 5 + 10 + 10 + 5);
        _submitKeys();
        _shuffle(_deal3("5c4h", "AsAd", "KsKd")); // seats 0, 1, 2: the poster wins
        _fulfilCurrent();
        assertEq(_toActSeat(), 1, "first after the big blind: the poster");
        _act(1, Action.Check, 0);
        _act(2, Action.Call, 0);
        _act(0, Action.Check, 0);
        _fulfilAll(); // flop
        assertEq(_toActSeat(), 0, "postflop: first after the button");
        _toShowdownAndSettle();
        assertEq(_stack(1), 500 - 15 + 35, "the poster wins the pot with its dead blind");
        _checkInvariants();
        _startHand(); // hand 3: BB 1, SB 0, button 2
        h = _hv();
        assertEq(h.n, 3);
        assertEq(h.bbSeat, 1);
        assertEq(h.sbSeat, 0);
        assertEq(h.buttonSeat, 2);
        assertEq(h.pot, 15, "no posters");
        _checkInvariants();
    }

    /// P14: the dead small blind belongs to the lowest pot level: won with the main pot, never
    ///      returned to the poster; returned with the contributions when nobody can win.
    function test_P14_deadBlindInTheLowestLevel() public {
        // Side pot. Seat 0 is short (20) and goes all-in; the poster has the largest contribution.
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        _seat("p0", 0, 20);
        _seat("p2", 2, 500);
        _seat("p4", 4, 500);
        _dealHand(_deal3("AsKd", "QhQc", "5c6c"));
        _foldAround(); // button 0, SB 2, BB 4: stacks 20, 495, 505
        _seat("zoe", 3, 500); // `_threePlusPoster` below seats its own "nina"
        _post(3, true);
        // Hand 2: BB 0, SB 4, button 2; roster 0, 2, 3, 4.
        _startHand();
        assertTrue(_hv().players[_rosterIndexOf(3)].posted);
        _submitKeys();
        _shuffle(_deal4("AsAd", "KsKd", "5c4h", "QhQc"));
        _fulfilCurrent();
        _act(2, Action.Call, 0);
        _act(3, Action.Check, 0);
        _act(4, Action.Call, 0);
        _act(0, Action.RaiseTo, 20); // all-in
        _act(2, Action.Call, 0);
        _act(3, Action.Call, 0);
        _act(4, Action.Fold, 0);
        _fulfilAll(); // flop
        _act(3, Action.Check, 0);
        _act(2, Action.RaiseTo, 50);
        _act(3, Action.Call, 0);
        assertEq(_hv().pot, 20 + 70 + 70 + 10 + 5);
        _toShowdownAndSettle();
        // Main pot (level 20): 20 + 20 + 20 + 10 + dead 5 = 75 to seat 0; side pot 100 to seat 2.
        assertEq(_stack(0), 75, "the all-in player wins the main pot with the dead blind");
        assertEq(_stack(2), 495 - 70 + 100);
        assertEq(_stack(3), 500 - 75, "nothing returns to the poster");
        assertEq(_stack(4), 505 - 10);
        _checkInvariants();

        // Nobody can win: two players fold, the poster and the big blind both miss the flop shares
        // and fold (section 8.6): the hand is voided, every contribution and the dead blind return,
        // and their penalties go to the two who folded (section 10.4).
        _threePlusPoster(_params(), "");
        uint128[6] memory before;
        for (uint8 seat = 1; seat < 6; ++seat) {
            before[seat] = _stack(seat);
        }
        _startHand(); // hand 2 of the new table: roster 1, 3, 4, 5, poster 4; BB 1, SB 5
        _submitKeys();
        _shuffle(_deal4("AsAd", "KsKd", "5c4h", "QhQc"));
        _fulfilCurrent();
        _act(3, Action.Fold, 0);
        _act(4, Action.Check, 0);
        _act(5, Action.Fold, 0);
        _act(1, Action.Check, 0);
        _assertState(HandState.Reveal);
        uint256 forfeited = bank.totalForfeited();
        _timeout();
        _assertState(HandState.Idle);
        assertEq(bank.totalForfeited(), forfeited, "nothing forfeited");
        assertEq(_stack(4), before[4], "the poster's blind and dead blind returned");
        assertEq(_stack(1), before[1], "the big blind returned");
        assertEq(_stack(5), before[5] + 50, "the small blind returned, and half of the penalties");
        assertEq(_stack(3), before[3] + 50, "half of the penalties");
        _checkInvariants();
    }

    /// P15: a hand cancelled in KeyGen, or voided by a protocol fault (a board point that is not a
    ///      card), returns both blinds to the poster, who stays established.
    function test_P15_cancelAndVoidReturnTheDeadBlind() public {
        _useAcceptingShuffle(); // the void needs a deck with a non-card point
        _threePlusPoster(_params(), "");
        (uint128 s3, uint128 s5) = (_stack(3), _stack(5));
        _startHand(); // hand 2: BB 1, SB 5, button 3, poster 4
        _submitKey(_rosterIndexOf(3));
        _submitKey(_rosterIndexOf(4));
        _submitKey(_rosterIndexOf(5));
        _timeout(); // seat 1 misses KeyGen
        _assertState(HandState.Idle);
        // Seat 1's P_pre (10) goes to seats 4, 5 and 3 (clockwise after the button, seat 3):
        // 3 each, the odd chip to seat 4 (section 10.4).
        assertEq(_stack(4), 500 + 4, "both blinds returned; its share of the penalty with the odd chip");
        assertEq(_stack(5), s5 + 3);
        assertEq(_stack(3), s3 + 3);
        assertTrue(_seatView(4).established, "the poster stays established");
        assertFalse(_seatView(4).postToEnter);
        _startHand(); // the offender sits out; the former poster plays without posting
        HandView memory h = _hv();
        assertEq(h.n, 3);
        assertTrue(_inHand(4));
        assertFalse(h.players[_rosterIndexOf(4)].posted);
        assertEq(h.pot, 15);
        _checkInvariants();

        // Void, on a new table.
        _threePlusPoster(_params(), "-void");
        _startHand();
        _submitKeys();
        Point[] memory holes = new Point[](8);
        uint8[] memory ids = _cards("AsKdQhQc5c6c8d8h");
        for (uint256 k; k < 8; ++k) {
            holes[k] = TestG1.mulG(ids[k]);
        }
        Point[5] memory board;
        uint8[] memory b = _cards("2c7d9hJs3d");
        for (uint256 k; k < 5; ++k) {
            board[k] = TestG1.mulG(b[k]);
        }
        board[0] = TestG1.mulG(53); // not a card
        _shufflePoints(holes, board);
        _fulfilCurrent();
        _act(3, Action.Call, 0);
        _act(4, Action.Check, 0);
        _act(5, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll(); // the flop reveals a non-card: voided
        _assertState(HandState.Idle);
        assertEq(_stack(4), 500, "both blinds returned");
        assertEq(_stack(1), 500);
        assertEq(_stack(3), 495);
        assertEq(_stack(5), 505);
        assertTrue(_seatView(4).established);
        _checkInvariants();
    }

    /// P16: the flag on the seat the big blind reaches, in a first hand, under rule 3: nobody
    ///      posts, and the flags are cleared.
    function test_P16_noPostWhenDealtInAnyway() public {
        // The big blind reaches the flagged newcomer.
        _headsUp(0, 500, 2, 500);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0); // BB 2
        _settle();
        _seat("nina", 3, 500);
        _post(3, true);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.bbSeat, 3);
        assertFalse(h.players[_rosterIndexOf(3)].posted, "the big blind posts nothing else");
        assertEq(_stack(3), 490);
        assertEq(h.pot, 15);
        assertFalse(_seatView(3).postToEnter, "flag cleared");
        _checkInvariants();

        // First hand: every ready seat plays.
        _createTable(_params());
        _seat("a", 0, 500);
        _seat("b", 1, 500);
        _seat("c", 2, 500);
        _post(0, true);
        _post(2, true);
        _startHand();
        h = _hv();
        assertEq(h.n, 3);
        assertEq(h.pot, 15, "nobody posts");
        assertFalse(_seatView(0).postToEnter || _seatView(2).postToEnter);
        _checkInvariants();

        // Rule 3: one established player, two flagged newcomers, the big blind on the established.
        _createTable(_params());
        _seat("p0", 0, 500);
        _seat("p3", 3, 500);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0);
        _settle(); // BB 3
        vm.prank(seated[tid][3].owner);
        core.leaveTable(tid);
        _seat("p1", 1, 500);
        _seat("p2", 2, 500);
        _post(1, true);
        _post(2, true);
        _startHand();
        h = _hv();
        assertEq(h.bbSeat, 0);
        assertEq(h.n, 3);
        assertEq(h.pot, 15, "rule 3: nobody posts");
        assertFalse(h.players[_rosterIndexOf(1)].posted || h.players[_rosterIndexOf(2)].posted);
        _checkInvariants();
    }
}
