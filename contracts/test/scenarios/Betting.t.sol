// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    HandState,
    Street,
    Action,
    HandView,
    TableParams,
    SeatStatus,
    ShareBatch
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.2 (betting), stage-3 rows.
contract BettingScenarios is TableHarness {
    /// B1: preflop limp, BB checks: BB gets the option; the round completes after BB acts.
    function test_B1_limpBigBlindOption() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _act(0, Action.Call, 0); // SB completes to 10
        _assertState(HandState.Bet);
        assertEq(_toActSeat(), 1, "BB has the option");
        HandView memory h = _hv();
        assertEq(h.players[0].streetAmount, 10);
        assertEq(h.players[1].streetAmount, 10);
        assertFalse(h.players[1].acted, "posting a blind is not acting");
        _act(1, Action.Check, 0);
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Flop));
        _checkInvariants();
    }

    /// B2: a raise below raiseIncrement that is not all-in is rejected.
    function test_B2_raiseBelowIncrementRejected() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        // Preflop: currentBet 10, increment 10 -> a raise must reach 20.
        _actReverts(
            seated[tid][0].op, ITrustPoker.RaiseTooSmall.selector, Action.RaiseTo, 19, new ShareBatch[](0)
        );
        _actReverts(
            seated[tid][0].op, ITrustPoker.RaiseTooSmall.selector, Action.RaiseTo, 10, new ShareBatch[](0)
        );
        _act(0, Action.RaiseTo, 30); // full raise of 20: increment becomes 20
        assertEq(_hv().raiseIncrement, 20);
        _actReverts(
            seated[tid][1].op, ITrustPoker.RaiseTooSmall.selector, Action.RaiseTo, 49, new ShareBatch[](0)
        );
        _actReverts(
            seated[tid][1].op,
            ITrustPoker.InsufficientStack.selector,
            Action.RaiseTo,
            501,
            new ShareBatch[](0)
        );
        _act(1, Action.Call, 0);
        _fulfilAll();
        // Postflop: the first bet must be at least BB.
        assertEq(_hv().currentBet, 0);
        _actReverts(
            seated[tid][1].op, ITrustPoker.RaiseTooSmall.selector, Action.RaiseTo, 9, new ShareBatch[](0)
        );
        _act(1, Action.RaiseTo, 10);
        _checkInvariants();
    }

    /// B12: an action names its turn: hand, street and current bet (protocol section 7.2). A
    ///      delayed call meant for an earlier bet, street or hand is rejected instead of acting in
    ///      a later turn; so is a muck for another hand.
    function test_B12_staleActionRejected() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        HandView memory h = _hv();
        address alice = seated[tid][0].op;
        address bob = seated[tid][1].op;
        ShareBatch[] memory none = new ShareBatch[](0);
        // Wrong hand, street or bet: StaleAction.
        vm.prank(alice);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.act(tid, h.handId - 1, h.street, h.currentBet, Action.Call, 0, none);
        vm.prank(alice);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.act(tid, h.handId, Street.Flop, h.currentBet, Action.Call, 0, none);
        vm.prank(alice);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.act(tid, h.handId, h.street, h.currentBet + 1, Action.Call, 0, none);
        // Alice limps, Bob raises: a call signed for the old bet (10) cannot call the raise.
        _act(0, Action.Call, 0);
        _act(1, Action.RaiseTo, 60);
        vm.prank(alice);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.act(tid, h.handId, h.street, h.currentBet, Action.Call, 0, none);
        _act(0, Action.Call, 0);
        assertEq(_hv().players[0].contribution, 60);
        // Bob's check meant for the preflop cannot land on the flop.
        _fulfilAll();
        _assertState(HandState.Bet);
        vm.prank(bob);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.act(tid, h.handId, Street.Preflop, 0, Action.Check, 0, none);
        // A muck names the hand.
        vm.prank(bob);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.muck(tid, h.handId + 1);
        _checkInvariants();
    }

    /// B3: a short all-in raise after a player acted: that player may only call or fold.
    function test_B3_shortAllInDoesNotReopenRaising() public {
        _headsUp(0, 1000, 1, 135);
        _dealHand(_defaultDeal());
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll(); // flop
        _act(1, Action.Check, 0); // BB first postflop
        _act(0, Action.RaiseTo, 100); // bet 100, increment 100
        _act(1, Action.RaiseTo, 125); // all-in for 125: raise of 25 < 100
        HandView memory h = _hv();
        assertEq(h.currentBet, 125);
        assertEq(h.raiseIncrement, 100, "short all-in leaves the increment");
        assertTrue(h.players[1].allIn);
        _actReverts(
            seated[tid][0].op, ITrustPoker.RaiseClosed.selector, Action.RaiseTo, 300, new ShareBatch[](0)
        );
        _act(0, Action.Call, 0);
        // The all-in is matched by the only active player: betting closed.
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        _checkInvariants();
    }

    /// @dev Table SB 8, BB 10, buy-in from 10; alice (seat 0) with 10 chips, bob with 1000.
    ///      Hand 1: alice is SB, posts 8 and folds: 2 chips left.
    function _shortStackTable() internal {
        TableParams memory p = _params();
        p.smallBlind = 8;
        p.minBuyIn = 10;
        _createTable(p);
        _join(_player("alice"), 0, 10);
        _join(_player("bob"), 1, 1000);
        _dealHand(_defaultDeal());
        _act(0, Action.Fold, 0);
        _settle();
        assertEq(_stack(0), 2);
    }

    /// B5: heads-up, SB all-in from the blind and BB covers: betting closed on entering
    ///     Bet[Preflop] -> Runout.
    function test_B5_smallBlindAllInFromBlind() public {
        _shortStackTable();
        // Hand 2: alice is BB with 2 chips; she wins 2 + 2 (bob's 6 excess returns).
        _dealHand(_deal2("AsAd", "2c7h", "AhKs9d8c3h"));
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 4);
        // Hand 3: alice is SB with 4 < 8: all-in from the blind; BB covers.
        _startHand();
        HandView memory h = _hv();
        assertEq(h.sbSeat, 0);
        uint256 a = _rosterIndexOf(0);
        assertTrue(h.players[a].allIn, "SB all-in from the blind");
        assertEq(h.players[a].contribution, 4);
        _submitKeys();
        _shuffle(_deal2("2c7h", "AsAd", "AhKs9d8c3h"));
        _fulfilCurrent(); // DealHole -> Bet[Preflop] entry checks -> Runout, nobody acts
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 0, "alice busted");
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.SittingOut));
        _checkInvariants();
    }

    /// B6: heads-up, BB all-in for less than the SB: betting closed; the SB excess returns
    ///     through the pot levels.
    function test_B6_bigBlindAllInBelowSmallBlind() public {
        _shortStackTable();
        _startHand();
        HandView memory h = _hv();
        assertEq(h.bbSeat, 0);
        uint256 a = _rosterIndexOf(0);
        uint256 b = _rosterIndexOf(1);
        assertEq(h.players[a].contribution, 2, "BB all-in for 2");
        assertEq(h.players[b].contribution, 8, "SB posted 8");
        _submitKeys();
        _shuffle(_deal2("2c7h", "AsAd", "AhKs9d8c3h")); // bob wins
        _fulfilCurrent();
        _assertState(HandState.Runout); // SB's 8 >= BB's 2: closed without action
        _fulfilAll();
        uint128 bobBefore = _stack(1);
        _settle();
        // Level 2: 4 chips to bob (best hand). Level 8: bob's 6 alone, returned.
        assertEq(_stack(1), bobBefore + 10);
        assertEq(_stack(0), 0);
        _checkInvariants();
    }

    /// B8: all fold to one player: Settle, no cards revealed.
    function test_B8_allFoldNoCardsRevealed() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _act(0, Action.Fold, 0);
        _assertState(HandState.Settle);
        _settle();
        assertEq(_stack(0), 495);
        assertEq(_stack(1), 505);
        uint8[5] memory board = _board();
        for (uint256 k; k < 5; ++k) {
            assertEq(board[k], 0, "no community card revealed");
        }
        // Hole cards were never decrypted: every accumulator lacks the owner's share.
        for (uint8 idx; idx < 4; ++idx) {
            (,,, uint16 mask, uint8 id) = core.card(tid, idx);
            assertEq(id, 0);
            uint16 owner = uint16(1 << (idx % 2));
            assertEq(mask & owner, 0, "owner share never submitted");
        }
        _checkInvariants();
    }

    /// B9: action timeout facing a bet: fold; sitOutNext; no penalty.
    function test_B9_actionTimeoutFacingBetFolds() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        assertEq(_toActSeat(), 0);
        _timeout(); // SB faces the big blind
        _assertState(HandState.Settle);
        assertTrue(_hv().players[0].folded, "auto fold");
        assertTrue(_seatView(0).sitOutNext);
        assertEq(_seatView(0).strikes, 0, "no strike");
        assertEq(_seatView(0).bond, 100, "no penalty");
        _settle();
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.SittingOut));
        assertEq(_stack(0), 495);
        assertEq(bank.totalForfeited(), 0);
        _checkInvariants();
    }

    /// B10: action timeout with a check available: check.
    function test_B10_actionTimeoutChecks() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _act(0, Action.Call, 0);
        _timeout(); // BB could check
        _assertState(HandState.Reveal);
        assertFalse(_hv().players[1].folded);
        assertTrue(_hv().players[1].acted);
        assertTrue(_seatView(1).sitOutNext);
        assertEq(_seatView(1).strikes, 0);
        _fulfilAll();
        _assertState(HandState.Bet);
        _checkInvariants();
    }

    /// B11: all-in called, one active player covers: Runout.
    function test_B11_allInCalledRunout() public {
        _headsUp(0, 500, 1, 1000);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.RaiseTo, 500); // all-in
        _act(1, Action.Call, 0);
        HandView memory h = _hv();
        assertTrue(h.players[0].allIn);
        assertFalse(h.players[1].allIn, "caller still has chips");
        _assertState(HandState.Runout);
        _fulfilAll();
        uint8[5] memory board = _board();
        assertEq(board[0], _c("2c"));
        assertEq(board[4], _c("3d"));
        _settle();
        assertEq(_stack(0), 1000);
        assertEq(_stack(1), 500);
        _checkInvariants();
    }
}
