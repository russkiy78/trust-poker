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
    SeatStatus,
    SeatView,
    ShareBatch,
    Obligation
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.6 (table and seats), stage-3 rows.
contract TableSeatsScenarios is TableHarness {
    /// S8: a busted player sits out and cannot sit in with an empty stack.
    function test_S8_bustedPlayerCannotSitIn() public {
        _headsUp(0, 200, 1, 1000);
        _dealHand(_deal2("2c7h", "AsAd", "AhKs9d8c3h"));
        _act(0, Action.RaiseTo, 200); // alice all-in, loses
        _act(1, Action.Call, 0);
        _fulfilAll();
        _settle();
        SeatView memory a = _seatView(0);
        assertEq(a.stack, 0);
        assertEq(uint8(a.status), uint8(SeatStatus.SittingOut), "busted -> SittingOut");
        assertFalse(a.established);
        address alice = seated[tid][0].op;
        vm.prank(alice);
        vm.expectRevert(ITrustPoker.SitInNotAllowed.selector);
        core.sitIn(tid);
        vm.expectRevert(ITrustPoker.NotEnoughReadySeats.selector);
        core.startHand(tid);
        // A top-up restores the right to sit in.
        vm.startPrank(alice);
        core.topUp(tid, 100);
        core.sitIn(tid);
        vm.stopPrank();
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.Ready));
        _checkInvariants();
    }

    /// S9: `timeout()` before the deadline is rejected in every state with a deadline;
    ///     `Idle` and `Settle` have none.
    function test_S9_timeoutBeforeDeadlineRejected() public {
        _headsUp(0, 500, 1, 500);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.timeout(tid); // Idle
        _startHand();
        _expectEarlyTimeoutRejected(); // KeyGen
        _submitKeys();
        _expectEarlyTimeoutRejected(); // Shuffle
        _shuffle(_defaultDeal());
        _expectEarlyTimeoutRejected(); // DealHole
        _fulfilCurrent();
        _expectEarlyTimeoutRejected(); // Bet
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _expectEarlyTimeoutRejected(); // Reveal
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _expectEarlyTimeoutRejected(); // Showdown
        _fulfilAll();
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.timeout(tid); // Settle
        _checkInvariants();
    }

    function _expectEarlyTimeoutRejected() internal {
        uint64 dl = _hv().deadline;
        assertGt(dl, block.timestamp);
        vm.expectRevert(ITrustPoker.DeadlineNotReached.selector);
        core.timeout(tid);
        vm.warp(dl); // the deadline itself is still in time
        vm.expectRevert(ITrustPoker.DeadlineNotReached.selector);
        core.timeout(tid);
        _checkInvariants();
    }

    /// S10: a share from a non-obligated seat, or beyond the obligation, is rejected.
    function test_S10_sharesOutsideObligationRejected() public {
        strictTables = true; // DealHole owes hole cards only (resilient hands: E10)
        _headsUp(0, 500, 1, 500);
        _join(_player("carol"), 3, 500); // three-handed: seats 0, 1, 3
        _startHand();
        _submitKeys();
        _shuffle(_deal3());
        _assertState(HandState.DealHole);
        uint8 alice = 0;
        address aliceOp = seated[tid][alice].op;

        // DealHole, alice owes bob's (roster 1) hole cards: deck indices 1 and 4 (n = 3).
        uint256 n = _hv().n;
        assertEq(n, 3);
        uint64 owed = _owedMask(alice);
        assertEq(owed, (1 << 1) | (1 << 2) | (1 << 4) | (1 << 5), "others' hole cards");

        // Own hole card (inv. 7): rejected in DealHole.
        _expectShares(alice, owed | 1, ITrustPoker.BadCardSet.selector);
        // Burn card (2n = 6) and a community card (2n + 1 = 7): not owed.
        _expectShares(alice, owed | (1 << 6), ITrustPoker.BadCardSet.selector);
        _expectShares(alice, owed | (1 << 7), ITrustPoker.BadCardSet.selector);
        // Partial set.
        _expectShares(alice, owed & ~uint64(1 << 5), ITrustPoker.BadCardSet.selector);
        // Duplicate card in one call.
        {
            ShareBatch[] memory b = _batches(alice, owed);
            b[0].cards[1] = b[0].cards[0];
            b[0].d[1] = b[0].d[0];
            vm.prank(aliceOp);
            vm.expectRevert(ITrustPoker.BadCardSet.selector);
            core.submitShares(tid, b);
        }
        // Mismatched lengths, empty batch, off-curve share, oversized batch.
        {
            ShareBatch[] memory b = _batches(alice, owed);
            b[0].d = new Point[](1);
            vm.prank(aliceOp);
            vm.expectRevert(ITrustPoker.BadCardSet.selector);
            core.submitShares(tid, b);
            b = _batches(alice, owed);
            b[0].d[1] = Point(0, 1, 0, 2); // off the curve: the proof's G1MSM rejects it
            vm.prank(aliceOp);
            vm.expectRevert(ITrustPoker.InvalidProof.selector);
            core.submitShares(tid, b);
            b = new ShareBatch[](1);
            b[0].cards = new uint8[](27);
            b[0].d = new Point[](27);
            vm.prank(aliceOp);
            vm.expectRevert(ITrustPoker.BatchTooLarge.selector);
            core.submitShares(tid, b);
            vm.prank(aliceOp);
            vm.expectRevert(ITrustPoker.BadCardSet.selector);
            core.submitShares(tid, new ShareBatch[](0));
        }
        // Outsiders.
        ShareBatch[] memory valid = _batches(alice, owed);
        vm.prank(stranger);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitShares(tid, valid);
        Player memory dave = _player("dave");
        _join(dave, 5, 500); // joins mid-hand: not in the roster
        vm.prank(dave.op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitShares(tid, valid);

        // The exact set is accepted; a second submission is rejected.
        _submitShares(alice, owed);
        _expectShares(alice, owed, ITrustPoker.AlreadyFulfilled.selector);
        _fulfilCurrent();
        _assertState(HandState.Bet);
        // No shares in Bet.
        _expectShares(alice, 1 << 7, ITrustPoker.WrongState.selector);

        // Reveal[Flop]: only the three flop cards, all of them. Three contenders: one is designated
        // (section 6.11); in the block of the draw every contender's share is rejected.
        _callAround();
        _assertState(HandState.Reveal);
        uint64 flop = (1 << 7) | (1 << 8) | (1 << 9);
        _expectShares(alice, flop, ITrustPoker.DesignationPending.selector);
        _passDesignationBlock();
        uint8 designated = _hv().designatedSeat;
        _expectShares(designated, flop, ITrustPoker.NotObligated.selector); // its shares wait for phase B
        uint8 who = designated == alice ? 1 : alice;
        uint64 ownHole = uint64(1) << _rosterIndexOf(who);
        assertEq(_owedMask(who), flop);
        _expectShares(who, flop | (1 << 11), ITrustPoker.BadCardSet.selector); // turn too early
        _expectShares(who, flop | ownHole, ITrustPoker.BadCardSet.selector); // own hole card
        _expectShares(who, (1 << 7) | (1 << 8), ITrustPoker.BadCardSet.selector); // partial
        _fulfilAll();
        _assertState(HandState.Bet);
        _checkInvariants();
    }

    function _deal3() internal pure returns (Deal memory d) {
        d.holes = new string[](3);
        d.holes[0] = "AsKd";
        d.holes[1] = "QhQc";
        d.holes[2] = "5c6c";
        d.board = "2c7d9hJs3d";
    }

    function _callAround() internal {
        while (_state() == HandState.Bet) {
            HandView memory h = _hv();
            Action a = h.players[h.toAct].streetAmount == h.currentBet ? Action.Check : Action.Call;
            _act(h.players[h.toAct].seat, a, 0);
        }
    }

    function _owedMask(uint8 seat) internal view returns (uint64) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat == seat) return obs[k].cardMask;
        }
        return 0;
    }

    function _expectShares(uint8 seat, uint64 mask, bytes4 err) internal {
        // Real shares and proof where every card is stored (a valid proof for the wrong set must
        // still be rejected), dummy ones otherwise (rejected before the proof is checked).
        uint256 n = _hv().n;
        uint64 stored = uint64((1 << (2 * n + 8)) - 1)
            & ~uint64((1 << (2 * n)) | (1 << (2 * n + 4)) | (1 << (2 * n + 6)));
        bool real = mask & ~stored == 0 && _hv().state != HandState.Idle && _hv().shuffleRound == n;
        ShareBatch[] memory b = real ? _batches(seat, mask) : _sharesFor(seat, mask);
        vm.prank(seated[tid][seat].op);
        vm.expectRevert(err);
        core.submitShares(tid, b);
    }

    /// @dev Like `_batches`, but readable for any deck index (cards not stored get dummy c1).
    function _sharesFor(uint8 seat, uint64 mask) internal view returns (ShareBatch[] memory out) {
        uint256 cnt;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 1) ++cnt;
        }
        out = new ShareBatch[](1);
        out[0].cards = new uint8[](cnt);
        out[0].d = new Point[](cnt);
        uint256 k;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 0) continue;
            out[0].cards[k] = uint8(idx);
            out[0].d[k] = TestG1.mulG(idx + 1 + seat);
            ++k;
        }
    }

    // ------------------------------------------------------------------ seat lifecycle

    /// S4: `leaveTable` during a hand is deferred to the hand end; the obligations remain.
    function test_S4_leaveDuringHandDeferred() public {
        _headsUp(0, 500, 1, 500);
        address alice = seated[tid][0].owner;
        uint256 free = bank.balanceOf(alice);
        _dealHand(_defaultDeal());
        vm.prank(alice);
        core.leaveTable(tid);
        assertTrue(_seatView(0).leaveRequested);
        assertEq(_seatView(0).owner, alice, "still seated");
        assertEq(_toActSeat(), 0, "obligation remains");
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _act(1, Action.RaiseTo, 50);
        _act(0, Action.Fold, 0);
        _settle();
        assertEq(_seatView(0).owner, address(0), "vacated at hand end");
        assertEq(bank.balanceOf(alice), free + 490 + 100, "stack and bond released");
        _checkInvariants();
    }

    /// S5: `evict` before / after `maxSitOutTime`: rejected / seat vacated, chips released.
    function test_S5_evict() public {
        _headsUp(0, 500, 1, 500);
        address alice = seated[tid][0].owner;
        uint256 free = bank.balanceOf(alice);
        vm.expectRevert(ITrustPoker.NotSittingOut.selector);
        core.evict(tid, 0);
        vm.expectRevert(ITrustPoker.NotSeated.selector);
        core.evict(tid, 4);
        vm.prank(alice);
        core.sitOut(tid);
        uint256 since = block.timestamp;
        vm.warp(since + 600);
        vm.prank(alice);
        core.sitOut(tid); // sitting out again does not restart the clock
        assertEq(_seatView(0).sitOutSince, since);
        vm.warp(since + 900);
        vm.prank(stranger);
        vm.expectRevert(ITrustPoker.EvictTooEarly.selector);
        core.evict(tid, 0);
        vm.warp(since + 901);
        vm.prank(stranger);
        core.evict(tid, 0);
        assertEq(_seatView(0).owner, address(0));
        assertEq(bank.balanceOf(alice), free + 600, "released to the owner");
        assertEq(bank.balanceOf(stranger), 0);
        _checkInvariants();
    }

    /// S6 (protocol section 10.4): a penalty is shared at the end of its hand, so the last leaver
    ///     of a table (here the offender) receives only its own stack and bond.
    function test_S6_lastLeaverOnlyOwnChips() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKey(0);
        _timeout(); // bob misses KeyGen: P_pre 10 shared at the end of the hand, all to alice
        assertEq(_stack(0), 510, "alice's share");
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        address alice = seated[tid][0].owner;
        address bob = seated[tid][1].owner;
        uint256 aliceFree = bank.balanceOf(alice);
        uint256 bobFree = bank.balanceOf(bob);
        vm.prank(alice);
        core.leaveTable(tid);
        assertEq(bank.balanceOf(alice), aliceFree + 610, "stack (with her share) and bond");
        vm.prank(bob);
        core.leaveTable(tid);
        assertEq(bank.balanceOf(bob), bobFree + 500 + 90, "last leaver: stack and bond only");
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        assertEq(bank.totalLocked(), 0);
        _checkInvariants();
    }

    /// S7: `topUp` during a hand, or above `maxBuyIn`, is rejected.
    function test_S7_topUpRules() public {
        _headsUp(0, 500, 1, 500);
        address alice = seated[tid][0].owner;
        vm.startPrank(alice);
        vm.expectRevert(ITrustPoker.BuyInOutOfRange.selector);
        core.topUp(tid, 1501); // 500 + 1501 > 2000
        vm.expectRevert(ITrustPoker.BuyInOutOfRange.selector);
        core.topUp(tid, 0);
        core.topUp(tid, 1500);
        vm.stopPrank();
        assertEq(_stack(0), 2000);
        _startHand();
        vm.startPrank(alice);
        vm.expectRevert(ITrustPoker.InHand.selector);
        core.topUp(tid, 1);
        vm.expectRevert(ITrustPoker.InHand.selector);
        core.topUpBond(tid);
        vm.stopPrank();
        // A seat that is not in the hand may top up during it.
        Player memory carol = _player("carol");
        _join(carol, 3, 100);
        vm.prank(carol.owner);
        core.topUp(tid, 50);
        assertEq(_stack(3), 150);
        _checkInvariants();
    }
}
