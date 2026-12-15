// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {HandState, Action, HandView, ShareBatch} from "../../src/interfaces/ITrustPokerTypes.sol";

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
        assertEq(_hv().openerSeat, 1, "checked river: the first seat after the button opens");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.muck(tid, handId); // alice is not the opener: step 2 is not open
        _muckAs(seated[tid][1].op); // bob, the opener, gives up
        _assertState(HandState.Settle);
        assertTrue(_hv().players[1].folded);
        // Alice never revealed: her hole accumulators lack her own share.
        for (uint8 idx = 0; idx < 4; idx += 2) {
            (,,, uint16 mask,) = core.card(tid, idx);
            assertEq(mask & 1, 0, "winner did not reveal");
        }
        _settle();
        assertEq(_stack(0), 510);
        assertEq(_stack(1), 490);
        _checkInvariants();
    }

    /// @dev Three players, button seat 0; checked down to the river.
    function _threeToRiver(string memory prefix) internal {
        _createTable(_params());
        _join(_player(string.concat(prefix, "0")), 0, 500);
        _join(_player(string.concat(prefix, "1")), 1, 500);
        _join(_player(string.concat(prefix, "2")), 2, 500);
        Deal memory d;
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = ("AsKd", "QhQc", "5c6c");
        d.board = "2c7d9hJs3d";
        _dealHand(d);
        _checkDownAndReveal(); // preflop -> flop
        _checkDownAndReveal(); // flop -> turn
        _checkDownAndReveal(); // turn -> river
        _assertState(HandState.Bet);
    }

    /// @dev A reveal (shares of its own hole cards) and a muck by `seat` are both rejected.
    function _notOpenFor(uint8 seat) internal {
        uint64 handId = _hv().handId;
        address op = seated[tid][seat].op;
        uint256 i = _rosterIndexOf(seat);
        uint64 mask = uint64(1 << i) | uint64(1 << (i + _hv().n));
        ShareBatch[] memory b = _batches(seat, mask); // before the prank: precompile calls consume it
        vm.prank(op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitShares(tid, b);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.muck(tid, handId);
    }

    /// T7: a river bet is called: the bettor opens the showdown; only its reveal or muck is
    ///     accepted in step 1; step 2 opens after it with its own deadline; the caller mucks unseen
    ///     and the opener wins. Another hand with the river checked around: the first non-folded
    ///     seat after the button opens.
    function test_T7_showdownOpener() public {
        _threeToRiver("p");
        _act(1, Action.Check, 0);
        _act(2, Action.RaiseTo, 50); // the first bet of the river
        _act(0, Action.Fold, 0);
        _act(1, Action.Call, 0);
        _assertState(HandState.Showdown);
        HandView memory h = _hv();
        assertEq(h.openerSeat, 2, "the river's last raiser");
        assertEq(h.tier, 1, "step 1");
        _notOpenFor(1);
        uint32 reveal = _tv().params.timeouts.reveal;
        vm.warp(block.timestamp + 11);
        _fulfil(2); // the bettor shows 5c6c
        h = _hv();
        assertEq(h.tier, 5, "step 2");
        assertEq(h.deadline, block.timestamp + reveal, "its own deadline");
        _muckAs(seated[tid][1].op); // the caller gives up its queens unseen
        _assertState(HandState.Settle);
        _settle();
        assertEq(_stack(2), 500 + 10 + 10 + 50, "the opener wins the pot");
        assertEq(_stack(1), 500 - 10 - 50);
        (,,, uint16 mask,) = core.card(tid, 1);
        assertEq(mask & 2, 0, "the caller never revealed");
        _checkInvariants();

        // The river checked around: the first non-folded seat after the button opens. Seat 1
        // follows the button but has folded, so seat 2 opens.
        _createTable(_params());
        _join(_player("q0"), 0, 500);
        _join(_player("q1"), 1, 500);
        _join(_player("q2"), 2, 500);
        Deal memory d;
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = ("AsKd", "QhQc", "5c6c");
        d.board = "2c7d9hJs3d";
        _dealHand(d);
        _act(0, Action.Call, 0);
        _act(1, Action.Fold, 0);
        _act(2, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _assertState(HandState.Showdown);
        assertEq(_hv().openerSeat, 2, "no river bet: the first non-folded seat after the button");
        _notOpenFor(0);
        _fulfil(2);
        _fulfil(0);
        _settle();
        assertEq(_stack(0), 500 + 15, "ace high beats jack high");
        _checkInvariants();
    }

    /// T8: three players at the showdown, the opener mucks: step 2 for the two others. Heads-up,
    ///     the opener misses step 1: a forced muck with a strike, and the other wins without
    ///     revealing.
    function test_T8_openerMucksOrMisses() public {
        _threeToRiver("p");
        _checkDown();
        _assertState(HandState.Showdown);
        assertEq(_hv().openerSeat, 1);
        _muckAs(seated[tid][1].op);
        HandView memory h = _hv();
        assertEq(h.tier, 5, "step 2 for the two others");
        assertEq(_seatView(1).strikes, 0, "a muck is no failure");
        _fulfil(2);
        _fulfil(0);
        _settle();
        assertEq(_stack(0), 520, "ace high wins the limped pot");
        _checkInvariants();

        _headsUp(0, 500, 1, 500);
        _dealHand(_deal2("AsAd", "KcKh", "2c7d9hJs3d"));
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _assertState(HandState.Showdown);
        assertEq(_hv().openerSeat, 1);
        _timeout(); // the opener misses step 1
        _assertState(HandState.Settle);
        assertTrue(_hv().players[1].folded, "mucked by force");
        assertEq(_seatView(1).strikes, 1, "a strike");
        assertEq(_seatView(1).bond, _tv().params.bond, "no chip");
        _settle();
        assertEq(_stack(0), 510, "the other wins without revealing");
        for (uint8 idx = 0; idx < 4; idx += 2) {
            (,,, uint16 m,) = core.card(tid, idx);
            assertEq(m & 1, 0, "the winner did not reveal");
        }
        _checkInvariants();
    }
}
