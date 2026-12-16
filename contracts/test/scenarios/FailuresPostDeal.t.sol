// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    ShareBatch,
    HandState,
    Action,
    HandView,
    SeatStatus,
    SeatView,
    HandOutcome
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.5 (failures after the deal), stage-3 rows, and protocol-fault
///         variants (section 8.8).
contract FailuresPostDealScenarios is TableHarness {
    /// @dev Heads-up hand limped to `Reveal[Flop]`.
    function _toFlopReveal() internal {
        _headsUp(0, 500, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _assertState(HandState.Reveal);
    }

    /// @dev Heads-up hand checked down to `Showdown`.
    function _toShowdown() internal {
        _toFlopReveal();
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _assertState(HandState.Showdown);
    }

    /// D1 (n = 2): an active player misses the flop shares: offender folded, P_mid;
    ///     one player left -> Settle; the opponent wins.
    function test_D1_activeMissesFlopShares() public {
        _toFlopReveal();
        _fulfil(1);
        _timeout(); // alice owes flop shares: community failure
        HandView memory h = _hv();
        assertTrue(h.players[0].folded, "offender folded");
        assertTrue(h.players[0].penalized, "offender penalized");
        _assertState(HandState.Settle);
        SeatView memory a = _seatView(0);
        assertEq(a.bond, 50, "P_mid = 5 BB");
        assertEq(a.strikes, 1);
        assertEq(_hv().penaltyPool, 50, "P_mid waits in the pool until the end of the hand");
        _settle();
        assertEq(_stack(1), 510 + 50, "opponent takes the pot and the offender's P_mid");
        assertEq(_stack(0), 490);
        assertEq(bank.totalBurned(), 0, "nothing burned");
        assertTrue(_tv().hasHistory, "Settle advances the position history");
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.SittingOut));
        _checkInvariants();
    }

    /// D2 (n = 2): both miss the flop shares: both folded, P_mid each; nobody can win, so the
    ///     hand is voided and both get their contributions back; nobody can receive the
    ///     penalties, so each gets its own back; the strikes stay (protocol sections 8.6, 10.4).
    function test_D2_bothMissFlopShares() public {
        _toFlopReveal();
        uint64 handId = _hv().handId;
        uint8[] memory both = new uint8[](2);
        both[1] = 1;
        vm.expectEmit(true, true, false, true, address(core));
        emit ITrustPoker.PenaltiesReturned(tid, handId, 100, both);
        vm.expectEmit(true, true, false, true, address(core));
        emit ITrustPoker.HandEnded(tid, handId, HandOutcome.Voided);
        _timeout();
        _assertState(HandState.Idle);
        assertEq(_stack(0), 500, "contribution returned");
        assertEq(_stack(1), 500, "contribution returned");
        assertEq(_seatView(0).bond, 100, "P_mid returned");
        assertEq(_seatView(1).bond, 100, "P_mid returned");
        assertEq(_seatView(0).strikes, 1, "the strike stays");
        assertEq(_seatView(1).strikes, 1, "the strike stays");
        assertEq(bank.totalBurned(), 0, "nothing burned");
        assertFalse(_tv().hasHistory, "a void leaves the position history unchanged");
        _checkInvariants();
    }

    /// D6: a player misses Showdown: forced muck, no penalty, one strike.
    function test_D6_missedShowdownForcedMuck() public {
        _toShowdown();
        assertEq(_hv().openerSeat, 1, "checked river: the first non-folded seat after the button");
        _fulfil(1); // bob opens (KcKh loses to AsAd)
        _timeout(); // alice does not reveal
        _assertState(HandState.Settle);
        assertTrue(_hv().players[0].folded, "forced muck");
        assertFalse(_hv().players[0].penalized);
        SeatView memory a = _seatView(0);
        assertEq(a.bond, 100, "no penalty");
        assertEq(a.strikes, 1, "one strike");
        assertTrue(a.sitOutNext);
        _settle();
        assertEq(_stack(1), 510, "the revealed hand wins");
        assertEq(bank.totalBurned(), 0);
        assertEq(_seatView(0).strikes, 1, "the strike outlives the settlement (no decay this hand)");
        _checkInvariants();
    }

    /// D7 (n = 3): three players at the showdown: the opener misses step 1 and is mucked by force;
    ///     both others then miss step 2: the pot is split between them as equal hands (split
    ///     settle, section 8.5); a strike each, no penalty.
    function test_D7_allMissShowdownEqualHands() public {
        _createTable(_params());
        _join(_player("a"), 0, 500);
        _join(_player("b"), 1, 500);
        _join(_player("c"), 2, 500);
        Deal memory d;
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = ("AsAd", "KcKh", "QcQh");
        d.board = "2c7d9hJs3d";
        _dealHand(d);
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _assertState(HandState.Showdown);
        uint8 opener = _hv().openerSeat;
        assertEq(core.obligations(tid).length, 1, "step 1: the opener alone");
        assertEq(core.obligations(tid)[0].seat, opener);
        _timeout(); // the opener misses step 1
        _assertState(HandState.Showdown);
        assertTrue(_hv().players[_rosterIndexOf(opener)].folded, "the opener is mucked by force");
        assertEq(core.obligations(tid).length, 2, "step 2: the two others");
        _timeout(); // both others miss step 2
        _assertState(HandState.Settle);
        _settle();
        assertEq(_stack(opener), 490, "the opener's blind or call stays in the pot");
        for (uint8 s; s < 3; ++s) {
            assertEq(_seatView(s).strikes, 1, "a strike each");
            assertEq(_seatView(s).bond, 100, "no penalty");
            assertEq(uint8(_seatView(s).status), uint8(SeatStatus.SittingOut), "sitOutNext applied");
            if (s != opener) assertEq(_stack(s), 505, "equal hands: half of the opener's 10 each");
        }
        _checkInvariants();
    }

    /// @dev Plaintexts of a heads-up deck as points: holes AsAd / KcKh, board 2c7d9hJs3d.
    function _points() internal view returns (Point[] memory holes, Point[5] memory board) {
        uint8[] memory h = _cards("AsKcAdKh"); // deck order: r0 first, r1 first, r0 second, r1 second
        holes = new Point[](4);
        for (uint256 i; i < 4; ++i) {
            holes[i] = TestG1.mulG(h[i]);
        }
        uint8[] memory b = _cards("2c7d9hJs3d");
        for (uint256 k; k < 5; ++k) {
            board[k] = TestG1.mulG(b[k]);
        }
    }

    /// D17: a revealed point is not a card: protocol fault; all contributions return, no
    ///      penalties, position history unchanged.
    function test_D17_revealedPointNotACard() public {
        _useAcceptingShuffle(); // no real shuffle yields a non-card or a repeated card
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        (Point[] memory holes, Point[5] memory board) = _points();
        board[1] = TestG1.mulG(53); // not a card
        _shufflePoints(holes, board);
        _fulfilAll();
        _act(0, Action.RaiseTo, 40);
        _act(1, Action.Call, 0);
        _fulfil(0);
        _fulfil(1); // completes the flop: 53*G is not in the card table
        _assertState(HandState.Idle);
        assertEq(_stack(0), 500, "contribution returned");
        assertEq(_stack(1), 500, "contribution returned");
        assertEq(_seatView(0).bond, 100);
        assertEq(_seatView(1).bond, 100);
        assertEq(_seatView(0).strikes + _seatView(1).strikes, 0, "no penalties");
        assertEq(bank.totalBurned(), 0);
        assertFalse(_tv().hasHistory, "history unchanged");
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.Ready));
        _checkInvariants();
    }

    /// Protocol fault (section 8.8): a community card that repeats a revealed one voids the hand.
    function test_protocolFault_repeatedBoardCardVoids() public {
        _useAcceptingShuffle(); // no real shuffle yields a non-card or a repeated card
        _headsUp(0, 500, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c2c9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _assertState(HandState.Idle);
        assertEq(_stack(0), 500);
        assertEq(_stack(1), 500);
        _checkInvariants();
    }

    /// Protocol fault (section 10.1): a hole card that is not a card is found at settle.
    function test_protocolFault_badHoleCardAtSettle() public {
        _useAcceptingShuffle(); // no real shuffle yields a non-card or a repeated card
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        (Point[] memory holes, Point[5] memory board) = _points();
        holes[1] = TestG1.mulG(77); // bob's first hole card
        _shufflePoints(holes, board);
        _fulfilAll();
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _assertState(HandState.Settle);
        _settle();
        _assertState(HandState.Idle);
        assertEq(_stack(0), 500);
        assertEq(_stack(1), 500);
        _checkInvariants();
    }

    /// Protocol fault (section 10.1): a hole card equal to a board card is found at settle.
    function test_protocolFault_holeCardRepeatsBoardAtSettle() public {
        _useAcceptingShuffle(); // no real shuffle yields a non-card or a repeated card
        _headsUp(0, 500, 1, 500);
        _dealHand(_deal2("AsAd", "2cKh", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        _assertState(HandState.Idle);
        assertEq(_stack(0), 500);
        assertEq(_stack(1), 500);
        _checkInvariants();
    }

    /// Runout (section 6.7): an all-in player who misses its runout shares is a community
    ///     offender: it folds (section 8.6) and the opponent takes the pot.
    function test_runoutAllInOffenderForfeits() public {
        _headsUp(0, 300, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.RaiseTo, 300); // alice all-in with the best hand
        _act(1, Action.Call, 0);
        _assertState(HandState.Runout);
        _fulfil(1);
        _timeout();
        HandView memory h = _hv();
        assertTrue(h.players[0].folded, "an all-in offender folds too");
        assertTrue(h.players[0].penalized);
        _assertState(HandState.Settle);
        _settle();
        assertEq(_stack(0), 0);
        assertEq(_stack(1), 800 + 50, "opponent takes the whole pot and the offender's P_mid");
        assertEq(_seatView(0).bond, 50);
        _checkInvariants();
    }

    /// Runout: both miss -> nobody remains: the hand is voided, the contributions return, and so
    ///     do the penalties, which nobody can receive (sections 8.6, 10.4).
    function test_runoutBothMissVoided() public {
        _headsUp(0, 300, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.RaiseTo, 300);
        _act(1, Action.Call, 0);
        _timeout();
        _assertState(HandState.Idle);
        assertEq(_stack(0), 300, "contribution returned");
        assertEq(_stack(1), 500, "contribution returned");
        assertEq(_seatView(0).bond, 100, "P_mid returned");
        assertEq(_seatView(1).bond, 100, "P_mid returned");
        assertEq(bank.totalBurned(), 0, "nothing burned");
        _checkInvariants();
    }

    /// Runout step 1 (board, protocol section 6.7): own hole-card shares are rejected until
    /// the whole board is public; step 2 (hands) starts with its own deadline.
    function test_runoutHoleSharesRejectedDuringBoardStep() public {
        _headsUp(0, 300, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.RaiseTo, 300); // all-in
        _act(1, Action.Call, 0);
        _assertState(HandState.Runout);
        assertEq(_hv().runoutStep, 1);
        uint64 board = (1 << 5) | (1 << 6) | (1 << 7) | (1 << 9) | (1 << 11);
        uint64 holeA = (1 << 0) | (1 << 2);
        // Board plus own hole cards, or own hole cards alone: rejected in step 1.
        ShareBatch[] memory both = _batches(0, board | holeA);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.BadCardSet.selector);
        core.submitShares(tid, both);
        ShareBatch[] memory own = _batches(0, holeA);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.BadCardSet.selector);
        core.submitShares(tid, own);
        _submitShares(0, board);
        uint64 step1Deadline = _hv().deadline;
        vm.warp(block.timestamp + 30);
        _submitShares(1, board); // completes the board
        HandView memory h = _hv();
        assertEq(h.runoutStep, 2, "hands follow the board");
        assertEq(h.board[4], _c("3d"), "board public before any hand");
        assertEq(h.deadline, block.timestamp + 60, "step 2 has its own deadline");
        assertGt(h.deadline, step1Deadline);
        // A community card in step 2 is beyond the obligation.
        ShareBatch[] memory late = _batches(0, holeA);
        late[0].cards[0] = 5;
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.BadCardSet.selector);
        core.submitShares(tid, late);
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 600);
        _checkInvariants();
    }

    /// Runout step 2: a missing hole reveal is a hole failure (forced muck, a strike and no
    /// penalty), not a community failure (protocol sections 6.7, 8.4, 8.5).
    function test_runoutHandsStepFailureIsForcedMuck() public {
        _headsUp(0, 300, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.RaiseTo, 300);
        _act(1, Action.Call, 0);
        _fulfilCurrent(); // board
        assertEq(_hv().runoutStep, 2);
        _fulfil(1); // bob shows; alice (the better hand) does not
        _timeout();
        assertTrue(_hv().players[0].folded, "forced muck");
        assertFalse(_hv().players[0].penalized);
        assertEq(_seatView(0).strikes, 1, "a strike");
        assertEq(_seatView(0).bond, 100, "no penalty");
        _settle();
        assertEq(_stack(1), 800);
        _checkInvariants();
    }
}

