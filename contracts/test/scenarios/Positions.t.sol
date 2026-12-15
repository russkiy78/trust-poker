// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {
    HandState,
    Action,
    HandView,
    TableParams,
    SeatStatus
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.1 (positions and roster), stage-3 rows.
contract PositionsScenarios is TableHarness {
    /// @dev Heads-up hand that ends at once: the player to act preflop (button/SB) folds.
    function _foldedHand() internal {
        _dealHand(_defaultDeal());
        _act(_toActSeat(), Action.Fold, 0);
        _settle();
    }

    /// P1: first hand with two ready seats: lower seat is button and small blind, higher is BB.
    function test_P1_firstHandHeadsUpPositions() public {
        _headsUp(2, 500, 5, 500);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.n, 2);
        assertEq(h.players[0].seat, 2);
        assertEq(h.players[1].seat, 5);
        assertEq(h.buttonSeat, 2, "button = lower seat");
        assertEq(h.sbSeat, 2, "small blind = lower seat");
        assertEq(h.bbSeat, 5, "big blind = higher seat");
        assertEq(h.players[0].contribution, 5);
        assertEq(h.players[1].contribution, 10);
        assertEq(h.currentBet, 10);
        assertEq(h.pot, 15);
        assertEq(uint8(h.state), uint8(HandState.KeyGen));
        assertTrue(_seatView(2).established && _seatView(5).established, "participants established");
        _checkInvariants();

        // Heads-up order: button/SB acts first preflop.
        _submitKeys();
        _shuffle(_defaultDeal());
        _fulfilAll();
        assertEq(_toActSeat(), 2, "SB acts first preflop");
        _checkInvariants();
    }

    /// P3: heads-up, consecutive hands: the big blind alternates; BB acts first postflop.
    function test_P3_headsUpBigBlindAlternates() public {
        _headsUp(2, 500, 5, 500);
        uint8[4] memory expectBB = [uint8(5), 2, 5, 2];
        for (uint256 k; k < 4; ++k) {
            _startHand();
            HandView memory h = _hv();
            assertEq(h.bbSeat, expectBB[k], "BB alternates");
            uint8 other = expectBB[k] == 5 ? 2 : 5;
            assertEq(h.sbSeat, other, "the other player is SB");
            assertEq(h.buttonSeat, other, "and button");
            _submitKeys();
            _shuffle(_defaultDeal());
            _fulfilAll();
            assertEq(_toActSeat(), other, "SB first preflop");
            if (k == 1) {
                _call();
                _check();
                _fulfilAll();
                assertEq(_toActSeat(), expectBB[k], "BB first postflop");
                _act(_toActSeat(), Action.Check, 0);
                _act(_toActSeat(), Action.Fold, 0);
            } else {
                _act(other, Action.Fold, 0);
            }
            _settle();
            assertEq(_tv().lastBBSeat, expectBB[k]);
            _checkInvariants();
        }
    }

    /// P8: a hand cancelled in KeyGen leaves position history unchanged: the next hand has the
    ///     same big blind, unless the offender was that player (it sits out and is skipped).
    function test_P8_cancelledKeyGenKeepsBigBlind() public {
        // Heads-up: the small blind is the offender.
        _headsUp(0, 500, 1, 500);
        _foldedHand(); // hand 1: BB = 1
        _startHand(); // hand 2: BB = 0, SB = 1
        assertEq(_hv().bbSeat, 0);
        _submitKey(_rosterIndexOf(0));
        _timeout(); // seat 1 misses KeyGen
        _assertState(HandState.Idle);
        assertEq(_tv().lastBBSeat, 1, "history unchanged by the cancel");
        Player memory bob = seated[tid][1];
        vm.startPrank(bob.op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.stopPrank();
        _startHand(); // hand 3: same big blind as the cancelled hand
        assertEq(_hv().bbSeat, 0, "same bbSeat after the cancel");
        assertEq(_hv().sbSeat, 1);
        _checkInvariants();

        // Three-handed: the would-be big blind is the offender and sits out, so it is skipped.
        _createTable(_params());
        _join(_player("carol"), 0, 500);
        _join(_player("dave"), 1, 500);
        _join(_player("erin"), 2, 500);
        _dealHand(_deal3());
        HandView memory h = _hv();
        assertEq(h.buttonSeat, 0);
        assertEq(h.sbSeat, 1);
        assertEq(h.bbSeat, 2);
        _act(_toActSeat(), Action.Fold, 0); // button
        _act(_toActSeat(), Action.Fold, 0); // small blind
        _settle();
        _startHand(); // BB moves to seat 0
        assertEq(_hv().bbSeat, 0);
        _submitKey(_rosterIndexOf(1));
        _submitKey(_rosterIndexOf(2));
        _timeout(); // seat 0 (the big blind) misses KeyGen
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.SittingOut), "offender sits out");
        _startHand();
        assertEq(_hv().bbSeat, 1, "offender skipped: next ready seat after the last BB");
        assertEq(_hv().n, 2);
        _checkInvariants();
    }

    function _deal3() internal pure returns (Deal memory d) {
        d.holes = new string[](3);
        d.holes[0] = "AsKd";
        d.holes[1] = "QhQc";
        d.holes[2] = "5c6c";
        d.board = "2c7d9hJs3d";
    }

    /// P9: a blind larger than the stack: the player is all-in for its stack; currentBet = BB.
    function test_P9_blindLargerThanStack() public {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        _join(_player("alice"), 0, 10);
        _join(_player("bob"), 1, 1000);
        // Hand 1: alice (SB) posts 5 and folds: 5 chips left.
        _dealHand(_defaultDeal());
        _act(0, Action.Fold, 0);
        _settle();
        assertEq(_stack(0), 5);
        // Hand 2: alice is the big blind with 5 < 10.
        _startHand();
        HandView memory h = _hv();
        assertEq(h.bbSeat, 0);
        uint256 a = _rosterIndexOf(0);
        assertEq(h.players[a].contribution, 5, "posts the whole stack");
        assertTrue(h.players[a].allIn, "all-in from the blind");
        assertEq(h.currentBet, 10, "currentBet stays BB");
        assertEq(_stack(0), 0);
        _submitKeys();
        _shuffle(_deal2("AsAd", "2c7h", "AhKs9d8c3h"));
        _fulfilCurrent();
        // SB (5) already covers the all-in (5): betting closed, no action needed.
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 10, "alice doubles up");
        assertEq(_stack(1), 1000);
        _checkInvariants();
    }
}
