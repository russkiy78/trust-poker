// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    HandState,
    Street,
    Action,
    HandView,
    TableParams,
    ShareBatch,
    Obligation,
    ObligationKind,
    RedealView
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15 scenarios with three or more players.
contract MultiWayScenarios is TableHarness {
    function _seat(string memory name, uint8 seat, uint128 stack) internal {
        _join(_player(name), seat, stack);
    }

    function _deal(string memory h0, string memory h1, string memory h2, string memory board)
        internal
        pure
        returns (Deal memory d)
    {
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = (h0, h1, h2);
        d.board = board;
    }

    function _deal4() internal pure returns (Deal memory d) {
        d.holes = new string[](4);
        (d.holes[0], d.holes[1], d.holes[2], d.holes[3]) = ("AsKd", "QhQc", "5c6c", "8d8h");
        d.board = "2c7d9hJs3d";
    }

    function _three(uint128 s0, uint128 s1, uint128 s2) internal {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        _seat("p0", 0, s0);
        _seat("p1", 1, s1);
        _seat("p2", 2, s2);
    }

    function _kind(uint8 seat) internal view returns (ObligationKind) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat == seat) return obs[k].kind;
        }
        revert("no obligation");
    }

    /// P2: first hand with four ready seats: button, SB, BB are the three lowest seats.
    function test_P2_firstHandFourSeats() public {
        _createTable(_params());
        _seat("p1", 1, 500);
        _seat("p2", 2, 500);
        _seat("p4", 4, 500);
        _seat("p5", 5, 500);
        _dealHand(_deal4());
        HandView memory h = _hv();
        assertEq(h.buttonSeat, 1);
        assertEq(h.sbSeat, 2);
        assertEq(h.bbSeat, 4);
        assertEq(_toActSeat(), 5, "first after the big blind");
        _act(5, Action.Fold, 0);
        _act(1, Action.Fold, 0);
        _act(2, Action.Fold, 0);
        _settle();
        assertEq(_stack(4), 505);
        assertEq(_stack(2), 495);
        _checkInvariants();
    }

    /// P4: the player due to post the small blind (last hand's big blind) busts: the big blind
    ///     advances one seat, the small blind is dead, the button moves to the last SB seat.
    function test_P4_deadSmallBlindAfterBust() public {
        _createTable(_params());
        _seat("p0", 0, 500);
        _seat("p1", 1, 500);
        _seat("p2", 2, 100);
        _seat("p3", 3, 500);
        // Hand 1: button 0, SB 1, BB 2 (100 chips). The BB shoves and loses to seat 3.
        Deal memory d = _deal4();
        d.holes[2] = "4h6s";
        d.holes[3] = "AhAd";
        _dealHand(d);
        _act(3, Action.Call, 0);
        _act(0, Action.Fold, 0);
        _act(1, Action.Fold, 0);
        _act(2, Action.RaiseTo, 100);
        _act(3, Action.Call, 0);
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        assertEq(_stack(2), 0, "big blind busted");
        // Hand 2.
        _startHand();
        HandView memory h = _hv();
        assertEq(h.bbSeat, 3, "BB advances one seat");
        assertEq(h.sbSeat, type(uint8).max, "dead small blind");
        assertEq(h.buttonSeat, 1, "button on the last SB seat");
        assertEq(h.n, 3);
        assertEq(h.pot, 10, "only the big blind posted");
        _checkInvariants();
    }

    /// P5: three-handed to heads-up: the big blind advances; the other player is SB/button.
    function test_P5_threeHandedToHeadsUp() public {
        _three(500, 500, 500);
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0);
        _act(1, Action.Fold, 0);
        _settle(); // button 0, SB 1, BB 2
        vm.prank(seated[tid][0].owner);
        core.leaveTable(tid);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.n, 2);
        assertEq(h.bbSeat, 1, "BB advances to the next ready seat");
        assertEq(h.sbSeat, 2);
        assertEq(h.buttonSeat, 2);
        _checkInvariants();
    }

    /// P6: heads-up, a third player joins behind the big blind: dealt in only when the big
    ///     blind reaches that seat.
    function test_P6_newcomerWaitsForBigBlind() public {
        _createTable(_params());
        _seat("p0", 0, 500);
        _seat("p2", 2, 500);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0);
        _settle(); // BB 2
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _act(_toActSeat(), Action.Fold, 0);
        _settle(); // BB 0
        _seat("p3", 3, 500); // the BB is on seat 0 and moves to seat 2 first
        _startHand(); // BB moves to 2: the newcomer at 3 waits
        assertEq(_hv().bbSeat, 2);
        assertEq(_hv().n, 2, "newcomer not dealt in");
        _submitKeys();
        _shuffle(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _fulfilCurrent();
        _act(_toActSeat(), Action.Fold, 0);
        _settle();
        _startHand(); // BB reaches seat 3
        HandView memory h = _hv();
        assertEq(h.bbSeat, 3);
        assertEq(h.n, 3, "newcomer dealt in as the big blind");
        assertEq(h.sbSeat, 2);
        assertEq(h.buttonSeat, 0);
        _checkInvariants();
    }

    /// P7: one established player and two newcomers, the big blind lands on the established
    ///     one: rule 3, every ready seat plays, with fresh-start positions (protocol section 5):
    ///     button, small blind and big blind on three different seats.
    function test_P7_ruleThreeAllReadyPlay() public {
        _createTable(_params());
        _seat("p0", 0, 500);
        _seat("p3", 3, 500);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0);
        _settle(); // button/SB 0, BB 3
        vm.prank(seated[tid][3].owner);
        core.leaveTable(tid);
        _seat("p1", 1, 500);
        _seat("p2", 2, 500);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.bbSeat, 0, "BB lands on the established player");
        assertEq(h.n, 3, "all ready seats play");
        // Rule 5 would put the button on seat 0 (the BB) and a dead SB on the empty seat 3.
        assertEq(h.sbSeat, 2, "SB: first participant counter-clockwise from the BB");
        assertEq(h.buttonSeat, 1, "button: first participant counter-clockwise from the SB");
        assertEq(h.players[_rosterIndexOf(2)].contribution, 5, "small blind posted");
        assertEq(h.pot, 15);
        _submitKeys();
        _shuffle(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _fulfilCurrent();
        assertEq(_toActSeat(), 1, "button acts first preflop three-handed");
        _checkInvariants();
    }

    /// Fresh start without rule 3 (protocol section 5): rule 5 would put the button on the
    /// big blind. The third established player got established in a voided hand, which leaves
    /// the position history unchanged.
    function test_freshStartWhenButtonWouldBeBigBlind() public {
        _useAcceptingShuffle(); // hand 2 deals a point that is not a card
        _createTable(_params());
        _seat("w", 0, 500);
        _seat("x", 1, 500);
        _seat("y", 4, 500);
        // Hand 1 (first hand): button 0, SB 1, BB 4.
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0);
        _act(1, Action.Fold, 0);
        _settle();
        assertEq(_tv().lastSBSeat, 1);
        assertEq(_tv().lastBBSeat, 4);
        // The button leaves, seat 1 sits out, a newcomer takes seat 2 (between SB and BB).
        vm.prank(seated[tid][0].owner);
        core.leaveTable(tid);
        vm.prank(seated[tid][1].owner);
        core.sitOut(tid);
        _seat("z", 2, 500);
        // Hand 2: the big blind reaches the newcomer (seats 5, 0, 1 not ready); heads-up with 4.
        _startHand();
        assertEq(_hv().bbSeat, 2);
        assertEq(_hv().n, 2);
        _submitKeys();
        (Point[] memory holes, Point[5] memory board) = _cardsAsPoints("AsKdQhQc", "2c7d9hJs3d");
        board[0] = TestG1.mulG(53); // not a card: the hand is voided, nobody is penalized
        _shufflePoints(holes, board);
        _fulfilCurrent();
        _call();
        _check();
        _fulfilAll();
        _assertState(HandState.Idle);
        assertEq(_tv().lastBBSeat, 4, "void leaves the history unchanged");
        assertTrue(_seatView(2).established, "the newcomer stays established");
        // Hand 3: seat 1 sits in; the big blind moves from 4 to seat 1 (= last SB seat).
        vm.prank(seated[tid][1].owner);
        core.sitIn(tid);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.n, 3);
        assertEq(h.bbSeat, 1);
        assertEq(h.sbSeat, 4, "SB: first participant counter-clockwise from the BB");
        assertEq(h.buttonSeat, 2, "button: first participant counter-clockwise from the SB");
        assertEq(h.players[_rosterIndexOf(4)].contribution, 5, "small blind posted");
        _checkInvariants();
    }

    function _cardsAsPoints(string memory holes4, string memory board5)
        internal
        view
        returns (Point[] memory holes, Point[5] memory board)
    {
        uint8[] memory h = _cards(holes4);
        holes = new Point[](h.length);
        for (uint256 i; i < h.length; ++i) {
            holes[i] = TestG1.mulG(h[i]);
        }
        uint8[] memory b = _cards(board5);
        for (uint256 k; k < 5; ++k) {
            board[k] = TestG1.mulG(b[k]);
        }
    }

    /// B4: two short all-ins that add up to a full raise reopen raising for the earlier actor.
    function test_B4_twoShortAllInsReopenRaising() public {
        _three(1000, 160, 210);
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _fulfilAll(); // flop
        _act(1, Action.Check, 0);
        _act(2, Action.Check, 0);
        _act(0, Action.RaiseTo, 100); // bet 100: increment 100
        _act(1, Action.RaiseTo, 150); // all-in, short raise of 50
        _act(2, Action.RaiseTo, 200); // all-in, short raise of 50: 100 above seat 0's level
        HandView memory h = _hv();
        assertEq(h.raiseIncrement, 100);
        assertTrue(h.players[0].raiseOpen, "raising reopened");
        _act(0, Action.RaiseTo, 400);
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        _checkInvariants();
    }

    /// B7: three-handed, the big blind all-in short; both active players must match a full BB.
    ///     (A full bond covers every penalty, so the short stack comes from play:
    ///     seat 1 folds its small blind and later posts the big blind with 9 chips.)
    function test_B7_shortBigBlindCurrentBetIsBB() public {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        _seat("p0", 0, 500);
        _seat("p1", 1, 14);
        _seat("p2", 2, 500);
        // Hand 1: button 0, SB 1, BB 2. Seat 0 and the small blind fold: seat 1 keeps 9.
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _act(0, Action.Fold, 0);
        _act(1, Action.Fold, 0);
        _settle();
        assertEq(_stack(1), 9);
        // Hand 2: BB 0, SB 2, button 1. Both others fold.
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        assertEq(_hv().bbSeat, 0);
        _act(1, Action.Fold, 0);
        _act(2, Action.Fold, 0);
        _settle();
        // Hand 3: the big blind reaches seat 1, which posts all 9 chips.
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        HandView memory h = _hv();
        assertEq(h.bbSeat, 1);
        assertEq(h.buttonSeat, 2);
        assertEq(h.players[1].contribution, 9);
        assertTrue(h.players[1].allIn);
        assertEq(h.currentBet, 10, "currentBet = BB");
        _act(2, Action.Call, 0);
        assertEq(_hv().players[2].streetAmount, 10, "button matches the full BB");
        _act(0, Action.Call, 0);
        _assertState(HandState.Reveal);
        _checkInvariants();
    }

    /// T1: three all-ins of different size: three levels, each to the best eligible hand.
    function test_T1_threeAllInLevels() public {
        _three(100, 200, 300);
        // p0 best, p1 second, p2 worst.
        _dealHand(_deal("AsAd", "KsKd", "2h3s", "AhKc9d8c4h"));
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.RaiseTo, 200);
        _act(2, Action.RaiseTo, 300);
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 300, "level 100 x 3");
        assertEq(_stack(1), 200, "level 200 x 2");
        assertEq(_stack(2), 100, "level 300 back to its only contributor");
        _checkInvariants();
    }

    /// T3: a folded player contributed more than the lowest all-in: its chips fill the levels
    ///     up to its amount. Also exercises release obligations of an all-in and a folded seat.
    function test_T3_foldedChipsFillLevels() public {
        _three(50, 1000, 1000);
        _dealHand(_deal("AsAd", "KsKd", "2h3s", "AhKc9d8c4h"));
        _act(0, Action.RaiseTo, 50); // all-in
        _act(1, Action.RaiseTo, 150);
        _act(2, Action.Call, 0);
        _assertState(HandState.Reveal);
        // Three contenders, the all-in one included, owe the flop; one of them comes last as the
        // designated contender (sections 6, 6.11). Nobody is folded: phase B opens at once.
        _passDesignationBlock();
        uint8 designated = _hv().designatedSeat;
        assertEq(_hv().sharePhase, 2);
        assertEq(_hv().tier, 5, "the first tier: every contender but the designated one");
        for (uint8 s; s < 3; ++s) {
            if (s == designated) assertEq(_ownedMask(s), 0, "the designated contender comes last");
            else assertEq(uint8(_kind(s)), uint8(ObligationKind.StreetShares), "a contender owes the flop");
        }
        _fulfilAll();
        assertFalse(_hv().players[0].released, "an all-in player releases nothing");
        _act(1, Action.RaiseTo, 100);
        _timeout(); // seat 2 times out facing the bet: an automatic fold with 150 in, unreleased
        _assertState(HandState.Runout);
        assertEq(_hv().runoutStep, 1, "board first");
        assertEq(uint8(_kind(2)), uint8(ObligationKind.Release), "the unreleased folded seat releases first");
        assertEq(_ownedMask(1), 0, "the contenders wait for phase B");
        assertEq(_ownedMask(0), 0, "the contenders wait for phase B");
        _fulfilCurrent();
        assertEq(_hv().runoutStep, 2, "then the hands");
        assertEq(_ownedMask(0), (1 << 0) | (1 << 3), "all-in shows its hole cards");
        assertEq(_ownedMask(2), 0, "folded seat owes nothing");
        _fulfilAll();
        _settle();
        // Level 50: 3 x 50 to seat 0. Level 250: 200 (seat 1) + 100 (seat 2) to seat 1.
        assertEq(_stack(0), 150);
        assertEq(_stack(1), 1000 - 250 + 300);
        assertEq(_stack(2), 850);
        _checkInvariants();
    }

    function _ownedMask(uint8 seat) internal view returns (uint64) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat == seat) return obs[k].cardMask;
        }
        return 0;
    }

    /// D3 (n = 3): a folded unreleased player misses its release on the flop: P_mid; the two
    ///    others make a new deck (section 9), the flop comes from it, the hand goes on and the
    ///    best hand wins.
    function test_D3_foldedUnreleasedMissesRelease() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three(500, 500, 500);
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.RaiseTo, 40);
        _timeout(); // seat 0 times out facing the raise: an automatic fold, 10 in, unreleased
        _act(1, Action.Call, 0);
        _assertState(HandState.Reveal);
        // Phase A (protocol section 6.6): only the release; the contenders wait.
        assertEq(_hv().sharePhase, 1);
        assertEq(uint8(_kind(0)), uint8(ObligationKind.Release));
        assertEq(core.obligations(tid).length, 1, "contenders are not obliged in phase A");
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertTrue(h.players[0].penalized && h.players[0].folded);
        assertFalse(h.players[0].holder, "the offender holds no share of the new deck");
        assertEq(h.deckGen, 1);
        assertEq(_seatView(0).bond, 50, "P_mid");
        _setRedealTop("2c7d9hJs3d");
        _redeal();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Flop), "the flop again, from the new deck");
        _fulfilAll();
        assertEq(_board()[0], _c("2c"));
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 460 + 90 + 25, "the queens win the pot, and half of P_mid (section 10.4)");
        assertEq(_stack(2), 460 + 25);
        _checkInvariants();
    }

    /// A fold may carry release shares: the player is released at once and owes nothing later.
    function test_foldWithReleaseShares() public {
        _three(500, 500, 500);
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        uint64 community = (1 << 7) | (1 << 8) | (1 << 9) | (1 << 11) | (1 << 13);
        ShareBatch[] memory rel = _batches(0, community);
        _actReverts(seated[tid][0].op, ITrustPoker.IllegalAction.selector, Action.Call, 0, rel);
        // Protocol section 6.5: a fold while community cards are unrevealed must release them.
        _actReverts(seated[tid][0].op, ITrustPoker.BadCardSet.selector, Action.Fold, 0, new ShareBatch[](0));
        _actAs(seated[tid][0].op, Action.Fold, 0, rel);
        assertTrue(_hv().players[0].released);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _assertState(HandState.Reveal);
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, 2, "released seat has no obligation");
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        _checkInvariants();
    }

    /// D4 (n = 3): an active player misses the turn shares, two non-folded remain: it folds and
    ///    pays P_mid; the others make a new deck; turn and river come from it and betting goes on.
    function test_D4_activeMissesTurnNewDeck() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three(500, 500, 500);
        _dealHand(_deal("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _fulfilAll(); // flop
        _act(1, Action.Check, 0);
        _act(2, Action.Check, 0);
        _act(0, Action.Check, 0);
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        _fulfilAllBut(0);
        _timeout(); // seat 0 misses the turn
        _assertState(HandState.Redeal);
        assertTrue(_hv().players[0].folded);
        _setRedealTop("Js3d");
        _reencryptAll();
        _redealRounds();
        RedealView memory v = core.redealView(tid);
        assertEq(v.candC1.length, 5 + 2 * 2, "five and two per holder");
        assertEq(v.targets, 4 + 3, "two holders' holes and the flop");
        assertEq(v.passEnd - v.passStart, 2, "turn and river needed");
        _exclude();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        _fulfilAll();
        assertEq(_board()[3], _c("Js"), "the turn from the new deck");
        assertEq(_board()[0], _c("2c"), "the flop stays");
        _act(1, Action.RaiseTo, 20); // betting goes on
        _act(2, Action.Call, 0);
        _fulfilAll(); // river
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 470 + 70 + 25, "the queens win, and half of P_mid");
        assertEq(_stack(2), 470 + 25);
        _checkInvariants();
    }

    /// D5 (n = 3): an all-in player misses its street shares: it folds, forfeits its claim, and
    ///    its chips stay in the pot; the other two make a new deck.
    function test_D5_allInMissesStreetSharesFolds() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three(100, 500, 500);
        _dealHand(_deal("AsAd", "KsKd", "2h3s", "AhKc9d8c4h"));
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.Call, 0);
        _act(2, Action.Call, 0);
        _assertState(HandState.Reveal);
        assertTrue(_hv().designating, "three contenders: one is designated (section 6.11)");
        _fulfilAllBut(0);
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertTrue(h.players[0].folded, "the all-in offender folds");
        assertFalse(h.players[0].holder);
        _setRedealTop("AhKc9d8c4h");
        _redeal();
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 0, "forfeits the best hand");
        assertEq(_stack(1), 400 + 300 + 25, "the kings take the whole pot, and half of P_mid");
        assertEq(_stack(2), 400 + 25);
        _checkInvariants();
    }

    /// D8 (strict): an all-in player misses Runout step 2 after the river: forced muck, one strike.
    function test_D8_allInMissesRunoutAfterRiver() public {
        _three(200, 500, 500);
        _dealHand(_deal("AsAd", "KsKd", "2h3s", "AhKc9d8c4h"));
        _act(0, Action.Call, 0);
        _act(1, Action.Fold, 0);
        _act(2, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _assertState(HandState.Bet);
        assertEq(uint8(_hv().street), uint8(Street.River));
        _act(2, Action.Check, 0);
        _act(0, Action.RaiseTo, 190); // all-in on the river
        _act(2, Action.Call, 0);
        _assertState(HandState.Runout);
        _fulfil(2);
        _timeout(); // seat 0 (the best hand) does not show
        assertTrue(_hv().players[0].folded, "forced muck");
        assertEq(_seatView(0).strikes, 1, "one strike");
        assertEq(_seatView(0).bond, 100, "no penalty");
        _settle();
        assertEq(_stack(0), 0);
        assertEq(_stack(2), 500 + 200 + 5);
        _checkInvariants();
    }
}
