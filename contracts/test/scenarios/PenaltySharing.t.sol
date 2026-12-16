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
    SeatStatus
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.10: a hand's penalties are shared at its end among the
///         participants that were not penalized in it (section 10.4); returned to its payers
///         only when every participant was penalized.
contract PenaltySharingScenarios is TableHarness {
    function _three(TableParams memory p, uint128[3] memory stacks) internal {
        _createTable(p);
        _join(_player("p0"), 0, stacks[0]);
        _join(_player("p1"), 1, stacks[1]);
        _join(_player("p2"), 2, stacks[2]);
    }

    function _deal3(string memory h0, string memory h1, string memory h2, string memory board)
        internal
        pure
        returns (Deal memory d)
    {
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = (h0, h1, h2);
        d.board = board;
    }

    function _seats(uint8 a, uint8 b) internal pure returns (uint8[] memory s) {
        s = new uint8[](2);
        (s[0], s[1]) = (a, b);
    }

    /// @dev `timeout()` that must emit `PenaltiesShared(amount, seats)`.
    function _timeoutExpectShare(uint128 amount, uint8[] memory seats) internal {
        _warpPastDeadline();
        uint64 handId = _hv().handId;
        vm.expectEmit(true, true, false, true, address(core));
        emit ITrustPoker.PenaltiesShared(tid, handId, amount, seats);
        vm.prank(stranger);
        core.timeout(tid);
        _drainLogs();
    }

    /// @dev `settle()` that must emit `PenaltiesShared(amount, seats)`.
    function _settleExpectShare(uint128 amount, uint8[] memory seats) internal {
        uint64 handId = _hv().handId;
        vm.expectEmit(true, true, false, true, address(core));
        emit ITrustPoker.PenaltiesShared(tid, handId, amount, seats);
        core.settle(tid);
        _drainLogs();
    }

    /// C1 (n = 3): one player misses KeyGen: cancel; its P_pre is shared equally by the other two,
    ///    listed clockwise after the button (seat 0); nothing is burned.
    function test_C1_missedKeyGenSharedByTheOthers() public {
        _three(_params(), [uint128(500), 500, 500]);
        _startHand(); // button 0, SB 1, BB 2
        _submitKey(_rosterIndexOf(0));
        _submitKey(_rosterIndexOf(1));
        _timeoutExpectShare(10, _seats(1, 0));
        _assertState(HandState.Idle);
        assertEq(_stack(0), 505, "blind back and half of P_pre");
        assertEq(_stack(1), 505);
        assertEq(_stack(2), 500, "the offender gets its blind back, no share");
        assertEq(_seatView(2).bond, 90, "P_pre from the bond");
        assertEq(_seatView(0).bond, 100);
        assertEq(_seatView(1).bond, 100);
        assertEq(bank.totalBurned(), 0, "nothing burned");
        assertEq(_hv().penaltyPool, 0);
        assertTrue(_hv().players[_rosterIndexOf(2)].penalized, "the view marks the offender");
        assertFalse(_hv().players[_rosterIndexOf(0)].penalized);
        _checkInvariants();
    }

    /// C2 (n = 3): a penalty that does not divide by the number of recipients: the odd chip goes
    ///    to the first recipient clockwise after the button.
    function test_C2_oddChipClockwiseAfterButton() public {
        TableParams memory p = _params();
        p.penalties.pre = 11;
        _three(p, [uint128(500), 500, 500]);
        _startHand(); // button 0
        _submitKey(_rosterIndexOf(0));
        _submitKey(_rosterIndexOf(1));
        _timeoutExpectShare(11, _seats(1, 0));
        assertEq(_stack(1), 506, "first after the button: 5 and the odd chip");
        assertEq(_stack(0), 505);
        assertEq(_seatView(2).bond, 89);
        _checkInvariants();
    }

    /// C3 (n = 3): one player folds preflop; on the flop an active player misses its
    ///    shares: the last player takes the pot, and the offender's P_mid is shared by it and the
    ///    folded player.
    function test_C3_foldedPlayerShares() public {
        _three(_params(), [uint128(500), 500, 500]);
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _act(0, Action.Fold, 0); // released with its fold
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _assertState(HandState.Reveal);
        _fulfil(1);
        _timeout(); // seat 2 misses its flop shares: folded, one player left
        _assertState(HandState.Settle);
        _settleExpectShare(50, _seats(1, 0));
        assertEq(_stack(0), 500 + 25, "the folded player's share");
        assertEq(_stack(1), 510 + 25, "the pot of 20 and the other share");
        assertEq(_stack(2), 490);
        assertEq(_seatView(2).bond, 50);
        assertEq(bank.totalBurned(), 0);
        _checkInvariants();
    }

    /// C4 (n = 3): every participant misses KeyGen: nobody to share with, so each gets its own
    ///    P_pre back (`PenaltiesReturned`); the strikes stay and nothing is burned.
    function test_C4_everyoneFailsPenaltiesReturned() public {
        _three(_params(), [uint128(500), 500, 500]);
        _startHand();
        _timeoutExpectReturn(30, _all3());
        for (uint8 s; s < 3; ++s) {
            assertEq(_stack(s), 500, "blinds back");
            assertEq(_seatView(s).bond, 100, "P_pre back");
            assertEq(_seatView(s).strikes, 1, "the strike stays");
            assertEq(uint8(_seatView(s).status), uint8(SeatStatus.SittingOut), "sits out the next hand");
        }
        assertEq(bank.totalBurned(), 0, "nothing burned");
        _checkInvariants();
    }

    /// C9 (n = 3): every participant fails, at different times: a community offender folds, then
    ///    both holders of the new deck miss their re-encryption. Nobody can win (the hand is
    ///    voided) and nobody can receive the pool: each gets back exactly the penalty it paid.
    function test_C9_everyoneFailsInTurnPenaltiesReturned() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three(_params(), [uint128(500), 500, 500]);
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _fulfilAllBut(0);
        _timeout(); // p0 misses its flop shares: P_mid, folded; p1 and p2 hold the new deck
        _assertState(HandState.Redeal);
        _timeoutExpectReturn(150, _all3()); // both miss their re-encryption: nobody is left
        _assertState(HandState.Idle);
        for (uint8 s; s < 3; ++s) {
            assertEq(_stack(s), 500, "contribution back");
            assertEq(_seatView(s).bond, 100, "P_mid back");
            assertEq(_seatView(s).strikes, 1, "the strike stays");
        }
        assertEq(bank.totalBurned(), 0, "nothing burned");
        _checkInvariants();
    }

    /// @dev `timeout()` that must emit `PenaltiesReturned(amount, seats)`.
    function _timeoutExpectReturn(uint128 amount, uint8[] memory seats) internal {
        _warpPastDeadline();
        uint64 handId = _hv().handId;
        vm.expectEmit(true, true, false, true, address(core));
        emit ITrustPoker.PenaltiesReturned(tid, handId, amount, seats);
        vm.prank(stranger);
        core.timeout(tid);
        _drainLogs();
    }

    function _all3() internal pure returns (uint8[] memory s) {
        s = new uint8[](3);
        s[1] = 1;
        s[2] = 2;
    }

    /// C5 (n = 3): a community offender folds; then a holder misses its round of the new deck:
    ///    both penalties go to the one seat never penalized, which also takes the pot; neither
    ///    offender receives any of them.
    function test_C5_secondOffenderGetsNothing() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three(_params(), [uint128(500), 500, 500]);
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _fulfilAllBut(0);
        _timeout(); // p0 misses its flop shares: P_mid, folded; p1 and p2 make a new deck
        _assertState(HandState.Redeal);
        _reencryptAll();
        _resetChain();
        _redealRound(0, _rotation(11)); // p1's round
        _timeout(); // p2 misses its round: P_mid, folded; p1 is left
        _assertState(HandState.Settle);
        HandView memory h = _hv();
        assertTrue(h.players[0].penalized && h.players[2].penalized);
        assertFalse(h.players[1].penalized);
        assertTrue(h.players[2].folded, "the holder that missed its round folds");
        _settleExpectShare(100, _oneSeat(1));
        assertEq(_stack(1), 520 + 100, "the pot of 30 and both P_mid");
        assertEq(_stack(0), 490, "the first offender gets nothing of the second penalty");
        assertEq(_stack(2), 490);
        assertEq(bank.totalBurned(), 0);
        _checkInvariants();
    }

    function _oneSeat(uint8 a) internal pure returns (uint8[] memory s) {
        s = new uint8[](1);
        s[0] = a;
    }

    /// C6 (n = 3): a seat fails on the flop; the new deck then reveals a point that is not a card
    ///    (protocol fault, section 8.8): contributions are refunded, and the earlier penalty stands
    ///    and is shared by the other two.
    function test_C6_voidSharesEarlierPenalty() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _useAcceptingShuffle(); // the void needs a deck with a non-card point
        _three(_params(), [uint128(500), 500, 500]);
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _fulfilAllBut(0);
        _timeout(); // p0 misses its flop shares: P_mid, folded; p1 and p2 make a new deck
        assertEq(_hv().penaltyPool, 50);
        uint8[] memory ids = _cards("7c9d4sJh2h5h6h8h");
        Point[] memory tops = new Point[](9);
        tops[0] = TestG1.mulG(53); // the new flop's first card is not a card
        for (uint256 k; k < 8; ++k) {
            tops[k + 1] = TestG1.mulG(ids[k]);
        }
        _redealRigged(tops);
        _exclude();
        _assertState(HandState.Reveal);
        _fulfilAll(); // the flop reveals the non-card: voided
        _assertState(HandState.Idle);
        assertEq(_stack(0), 500, "contribution refunded, no share");
        assertEq(_stack(1), 525, "contribution refunded and half of P_mid");
        assertEq(_stack(2), 525);
        assertEq(_seatView(0).bond, 50, "the earlier penalty stands");
        assertEq(bank.totalBurned(), 0);
        _checkInvariants();
    }

    /// C7 (n = 3): a timeout-folded seat misses its release (as D3); the other two go on with a
    ///    new deck. Of the two recipients one asked to leave during the hand, the other loses its
    ///    whole stack at the showdown: the leaver's share is released with its stack and bond; the
    ///    other keeps its share and is not busted.
    function test_C7_shareReleasedOrKeepsSeat() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three(_params(), [uint128(500), 500, 100]);
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh")); // button 0, SB 1, BB 2
        address leaver = seated[tid][1].owner;
        vm.prank(seated[tid][1].op);
        core.leaveTable(tid); // deferred to the end of the hand
        _timeout(); // p0 times out facing the big blind: an automatic fold, unreleased
        _act(1, Action.RaiseTo, 100);
        _act(2, Action.Call, 0); // all-in: betting closed
        _assertState(HandState.Runout);
        _timeout(); // p0 misses its release: P_mid; p1 and p2 make a new deck
        _assertState(HandState.Redeal);
        assertEq(_hv().penaltyPool, 50);
        uint256 before = bank.balanceOf(leaver);
        _setRedealTop("Ah7c9d4sJh");
        _fulfilAll();
        _assertState(HandState.Settle);
        assertEq(_board()[0], _c("Ah"), "the board of the new deck");
        _settleExpectShare(50, _seats(1, 2));
        assertEq(
            bank.balanceOf(leaver) - before, 600 + 25 + 100, "stack with the pot and the share, and bond"
        );
        assertEq(_seatView(1).owner, address(0), "the leaver's seat is vacated");
        assertEq(_stack(2), 25, "lost the pot, kept the share");
        assertEq(uint8(_seatView(2).status), uint8(SeatStatus.Ready), "not busted");
        assertEq(_stack(0), 500);
        _checkInvariants();
    }

    /// C8: the pool during a hand and in `Idle`: `penaltyPool` shows the penalties charged so far,
    ///    is 0 in `Idle`, and never counts towards `pot`.
    function test_C8_poolVisibleUntilHandEnd() public {
        _headsUp(0, 500, 1, 500);
        assertEq(_hv().penaltyPool, 0, "no hand yet");
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _assertState(HandState.Reveal);
        uint128 pot = _hv().pot;
        _fulfil(1);
        _timeout(); // alice misses her flop shares
        HandView memory h = _hv();
        assertEq(h.penaltyPool, 50, "P_mid in the pool");
        assertEq(h.pot, pot, "not in the pot");
        assertEq(bank.totalLocked(), 1200, "the pool stays in custody");
        _settle();
        assertEq(_hv().penaltyPool, 0, "0 in Idle");
        assertEq(_stack(1), 510 + 50);
        _checkInvariants();
    }
}
