// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {HandState, Action} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.3 (settlement), stage-3 rows.
contract SettlementScenarios is TableHarness {
    /// T6: showdown, all reveal; best hand wins; chips conserved.
    function test_T6_showdownAllRevealBestHandWins() public {
        _headsUp(0, 1000, 1, 1000);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        _assertState(HandState.Bet);
        // Each player sees exactly its own hole cards.
        assertEq(_peekHole(0, 0), _c("As"));
        assertEq(_peekHole(0, 1), _c("Kd"));
        assertEq(_peekHole(1, 0), _c("Qh"));
        assertEq(_peekHole(1, 1), _c("Qc"));

        _call(); // SB completes
        _check(); // BB option
        _assertState(HandState.Reveal);
        _fulfilAll();
        assertEq(_board()[0], _c("2c"));
        assertEq(_board()[2], _c("9h"));
        _checkDownAndReveal(); // flop -> turn
        _checkDownAndReveal(); // turn -> river
        _checkDownAndReveal(); // river -> showdown
        _assertState(HandState.Showdown);
        _fulfilAll();
        _assertState(HandState.Settle);
        _settle();
        _assertState(HandState.Idle);
        assertEq(_stack(0), 990, "alice loses the big blind");
        assertEq(_stack(1), 1010, "bob wins with queens");
        _checkInvariants();
    }

    /// @dev Hand cancelled in KeyGen with `offender` missing its key: its P_pre is shared by the
    ///      other participants (section 10.4). The offender restores its bond and sits in again.
    function _cancelWithOffender(uint8 offender) internal {
        _startHand();
        uint8 other = _rosterSeat(0) == offender ? _rosterSeat(1) : _rosterSeat(0);
        _submitKey(_rosterIndexOf(other));
        _timeout();
        Player memory p = seated[tid][offender];
        vm.startPrank(p.op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.stopPrank();
    }

    /// T2: split pot with an odd chip: the odd chip goes to the first winner clockwise after
    ///     the button.
    function test_T2_splitPotOddChipAfterButton() public {
        _createTable(_params());
        _join(_player("p0"), 0, 500);
        _join(_player("p1"), 1, 500);
        _join(_player("p2"), 2, 500);
        // Button 0, SB 1, BB 2. Seats 0 and 2 play the board (broadway): equal hands.
        Deal memory d;
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = ("2c3c", "4h5h", "2d3d");
        d.board = "AhKdQcJsTd";
        _dealHand(d);
        assertEq(_hv().buttonSeat, 0);
        _act(0, Action.Call, 0);
        _act(1, Action.Fold, 0); // the small blind leaves 5 in the pot
        _act(2, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll(); // showdown
        _settle();
        // Pot 25: 12 each, the odd chip to seat 2 (first winner clockwise after the button, seat 0).
        assertEq(_stack(0), 500 - 10 + 12);
        assertEq(_stack(2), 500 - 10 + 13);
        assertEq(_stack(1), 495);
        _checkInvariants();
    }

    /// T4 (protocol section 10.4): a penalty is shared at the end of its own hand and never
    ///     reaches a pot: the next hand's pot holds the contributions only.
    function test_T4_penaltySharedNeverInPot() public {
        _headsUp(0, 100, 1, 1000);
        _cancelWithOffender(1);
        assertEq(_stack(0), 110, "bob's P_pre goes to alice, the only other participant");
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        assertEq(_hv().pot, 15, "blinds only");
        assertEq(_hv().penaltyPool, 0, "the pool ended with its hand");
        _act(0, Action.RaiseTo, 110); // alice all-in
        _act(1, Action.RaiseTo, 300); // bob raises over the all-in
        _assertState(HandState.Runout);
        _fulfilAll();
        _settle();
        // Level 110: 220 to alice. Level 300: bob's 190 returned. No penalty in any pot.
        assertEq(_stack(0), 220);
        assertEq(_stack(1), 1000 - 300 + 190);
        assertEq(bank.totalForfeited(), 0);
        _checkInvariants();
    }

    /// T5: showdown, one player mucks heads-up: the other wins without revealing.
    function test_T5_muckHeadsUp() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        uint64 handId = _hv().handId;
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.muck(tid, handId);
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _assertState(HandState.Showdown);
        _muckAs(seated[tid][0].op); // alice (the better hand) gives up
        _assertState(HandState.Settle);
        assertTrue(_hv().players[0].folded);
        // Bob never revealed: his hole accumulators lack his own share.
        for (uint8 idx = 1; idx < 4; idx += 2) {
            (,,, uint16 mask,) = core.card(tid, idx);
            assertEq(mask & 2, 0, "winner did not reveal");
        }
        _settle();
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 510);
        _checkInvariants();
    }
}
