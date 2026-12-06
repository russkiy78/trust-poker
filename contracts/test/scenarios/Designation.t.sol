// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    HandState,
    Action,
    HandView,
    TableParams,
    ShareBatch,
    Obligation,
    ObligationKind
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.12: the designated contender of the community-card phases
///         (section 6.11).
contract DesignationScenarios is TableHarness {
    uint8 internal constant NONE = type(uint8).max;

    // ------------------------------------------------------------------ helpers

    /// @notice Table with `n` players at seats 0 .. n−1, `stacks[s]` each (SB 5, BB 10).
    function _tableOf(uint256 n, uint128[6] memory stacks) internal {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        for (uint8 s; s < n; ++s) {
            _join(_player(string.concat("p", vm.toString(uint256(s)))), s, stacks[s]);
        }
    }

    function _table(uint256 n) internal {
        _tableOf(n, [uint128(500), 500, 500, 500, 500, 500]);
    }

    function _deal(uint256 n) internal pure returns (Deal memory d) {
        string[6] memory holes = ["AsKd", "QhQc", "5c6c", "8d8h", "Th9s", "2d2s"];
        d.holes = new string[](n);
        for (uint256 i; i < n; ++i) {
            d.holes[i] = holes[i];
        }
        d.board = "2c7d9hJs3d";
    }

    /// @notice Seats of the contenders (not folded), in roster order.
    function _contenders() internal view returns (uint8[] memory out) {
        HandView memory h = _hv();
        uint256 c;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].folded) ++c;
        }
        out = new uint8[](c);
        c = 0;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].folded) out[c++] = h.players[i].seat;
        }
    }

    /// @notice The draw of section 6.11 for the current phases with block hash `bh`.
    function _drawWith(bytes32 bh) internal view returns (uint8) {
        HandView memory h = _hv();
        uint8[] memory c = _contenders();
        uint256 seed = uint256(keccak256(abi.encode(bh, tid, h.handId, h.deckGen, h.state, h.street)));
        return c[seed % c.length];
    }

    /// @notice Gives block `b` a hash whose draw designates `seat` (once block `b` has passed).
    function _forceDesignated(uint8 seat) internal {
        uint64 b = _hv().phaseBlock;
        for (uint256 i; i < 100; ++i) {
            bytes32 bh = keccak256(abi.encode("designate", i));
            if (_drawWith(bh) != seat) continue;
            vm.setBlockhash(b, bh);
            assertEq(_hv().designatedSeat, seat, "forced draw");
            return;
        }
        revert("no hash designates the seat");
    }

    function _obligationOf(uint8 seat) internal view returns (Obligation memory) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat == seat) return obs[k];
        }
        revert("no obligation");
    }

    function _sharesReverts(uint8 seat, uint64 mask, bytes4 err) internal {
        ShareBatch[] memory b = _batches(seat, mask);
        vm.prank(seated[tid][seat].op);
        vm.expectRevert(err);
        core.submitShares(tid, b);
    }

    /// @notice The rest of the hand checked down to the settlement.
    function _finish() internal {
        _fulfilAll();
        for (uint256 guard; guard < 4 && _state() == HandState.Bet; ++guard) {
            _checkDownAndReveal();
        }
        _fulfilAll();
        _settle();
    }

    // ------------------------------------------------------------------ scenarios

    /// L1 (n = 5, one seat folded unreleased): four contenders at a flop reveal. The designated
    ///    seat is the draw of section 6.11 for the block that entered `Reveal` (view, event);
    ///    phase A is the other three contenders and the folded holder's release, the designated
    ///    seat's share is rejected there, and phase B is the designated seat alone.
    function test_L1_designatedContenderAtFlop() public {
        _table(5);
        _dealHand(_deal(5));
        _act(3, Action.Call, 0);
        _timeout(); // seat 4 times out: folded, its release still owed
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _assertState(HandState.Reveal);
        HandView memory h = _hv();
        assertTrue(h.designating, "four contenders");
        assertEq(h.phaseBlock, vm.getBlockNumber(), "drawn from the block that entered Reveal");
        assertEq(h.designatedSeat, NONE, "not known in that block");
        assertEq(core.obligations(tid).length, 5, "phase A: everyone until the draw is known");
        vm.roll(vm.getBlockNumber() + 1);
        vm.setBlockhash(h.phaseBlock, keccak256("L1"));
        uint8 d = _drawWith(keccak256("L1"));
        assertEq(_hv().designatedSeat, d, "the view shows the draw once block b has passed");
        // Phase A: the other three contenders and seat 4's release.
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, 4);
        for (uint256 k; k < obs.length; ++k) {
            assertTrue(obs[k].seat != d, "the designated seat owes nothing in phase A");
            ObligationKind want = obs[k].seat == 4 ? ObligationKind.Release : ObligationKind.StreetShares;
            assertEq(uint8(obs[k].kind), uint8(want));
        }
        // The first contender share fixes the draw.
        uint8 first = d == 0 ? 1 : 0;
        ShareBatch[] memory b = _batches(first, _obligationOf(first).cardMask);
        vm.expectEmit(address(core));
        emit ITrustPoker.Designated(tid, h.handId, d);
        vm.prank(seated[tid][first].op);
        core.submitShares(tid, b);
        _drainLogs();
        _sharesReverts(d, _unrevealedMask() & 0x3800, ITrustPoker.NotObligated.selector);
        _fulfilAllBut(d);
        // Phase B: the designated seat alone.
        h = _hv();
        assertEq(h.sharePhase, 2);
        obs = core.obligations(tid);
        assertEq(obs.length, 1);
        assertEq(obs[0].seat, d);
        assertEq(uint8(obs[0].kind), uint8(ObligationKind.StreetShares));
        assertTrue(h.players[4].released, "the release came in phase A");
        _fulfil(d);
        _assertState(HandState.Bet);
        assertTrue(_board()[0] != 0, "the flop is revealed");
        _finish();
        _checkInvariants();
    }

    /// L2 (n = 4, one seat folded unreleased): in the block that opened the phase a contender's
    ///    share reverts `DesignationPending`; the folded holder's release is accepted.
    function test_L2_phaseBlockSharesPending() public {
        _table(4);
        _dealHand(_deal(4));
        _timeout(); // seat 3 times out: folded, its release still owed
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _assertState(HandState.Reveal);
        HandView memory h = _hv();
        assertTrue(h.designating, "three contenders");
        assertEq(h.phaseBlock, vm.getBlockNumber());
        uint64 flop = _obligationOf(0).cardMask;
        _sharesReverts(0, flop, ITrustPoker.DesignationPending.selector);
        _sharesReverts(2, flop, ITrustPoker.DesignationPending.selector);
        _submitShares(3, _obligationOf(3).cardMask); // a release in block b
        _drainLogs();
        h = _hv();
        assertTrue(h.players[3].released, "the release is accepted in block b");
        assertEq(h.designatedSeat, NONE);
        vm.roll(vm.getBlockNumber() + 1);
        _fulfilAll();
        _assertState(HandState.Bet);
        _finish();
        _checkInvariants();
    }

    /// L3: two contenders, heads-up or after folds: nobody is designated; phase A holds the
    ///    folded holders' releases, phase B both contenders.
    function test_L3_twoContendersNoDesignation() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _checkDown();
        _assertState(HandState.Reveal);
        HandView memory h = _hv();
        assertFalse(h.designating, "heads-up");
        assertEq(h.designatedSeat, NONE);
        assertEq(h.sharePhase, 2, "no release owed: phase B at once");
        assertEq(core.obligations(tid).length, 2);
        _fulfilAll(); // in the block that entered Reveal: nothing is pending
        _assertState(HandState.Bet);
        _checkInvariants();

        _table(3);
        _dealHand(_deal(3));
        _timeout(); // seat 0 times out: folded, its release still owed
        _act(1, Action.Call, 0);
        _act(2, Action.Check, 0);
        _assertState(HandState.Reveal);
        h = _hv();
        assertFalse(h.designating, "two contenders after a fold");
        assertEq(h.sharePhase, 1);
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, 1);
        assertEq(obs[0].seat, 0);
        assertEq(uint8(obs[0].kind), uint8(ObligationKind.Release));
        _sharesReverts(1, _unrevealedMask() & 0x380, ITrustPoker.NotObligated.selector);
        _fulfil(0);
        h = _hv();
        assertEq(h.sharePhase, 2);
        obs = core.obligations(tid);
        assertEq(obs.length, 2, "phase B: both contenders");
        assertTrue(obs[0].seat == 1 && obs[1].seat == 2);
        _fulfilAll();
        _assertState(HandState.Bet);
        _finish();
        _checkInvariants();
    }

    /// L4 (n = 4): the designated seat misses phase B: it folds and pays P_mid; a new deck among
    ///    the other three.
    function test_L4_designatedMissesPhaseB() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _table(4);
        Deal memory d = _deal(4);
        (d.holes[0], d.holes[1], d.holes[2], d.holes[3]) = ("AsAd", "KsKd", "QsQd", "JcJd");
        _dealHand(d);
        _checkDown();
        _assertState(HandState.Reveal);
        vm.roll(vm.getBlockNumber() + 1);
        _forceDesignated(0);
        _fulfilAllBut(0);
        HandView memory h = _hv();
        assertEq(h.sharePhase, 2);
        assertEq(core.obligations(tid).length, 1, "phase B: the designated seat alone");
        _timeout();
        _assertState(HandState.Redeal);
        h = _hv();
        assertTrue(h.players[0].folded && h.players[0].penalized, "the designated offender folds");
        assertFalse(h.players[0].holder);
        assertTrue(h.players[1].holder && h.players[2].holder && h.players[3].holder);
        assertEq(h.deckGen, 1);
        assertEq(_seatView(0).bond, 50, "P_mid");
        _setRedealTop("2h7c9d4s3s");
        _redeal();
        _finish();
        // P_mid 50 to seats 1, 2, 3 (clockwise from the first seat after the button): 17, 17, 16.
        assertEq(_stack(1), 490 + 40 + 17, "the kings win");
        assertEq(_stack(2), 490 + 17);
        assertEq(_stack(3), 490 + 16);
        assertEq(_stack(0), 490);
        _checkInvariants();
    }

    /// L5 (n = 3): the draw fixed more than 256 blocks after the phase opened: the block hash is
    ///    taken as 0, and every later call gives the same seat.
    function test_L5_drawAfter256Blocks() public {
        _table(3);
        _dealHand(_deal(3));
        _checkDown();
        HandView memory h = _hv();
        assertTrue(h.designating);
        uint64 b = h.phaseBlock;
        vm.roll(b + 300);
        assertEq(blockhash(b), bytes32(0), "older than 256 blocks");
        uint8 d = _drawWith(bytes32(0));
        assertEq(_hv().designatedSeat, d);
        vm.roll(b + 1000);
        assertEq(_hv().designatedSeat, d, "the same seat later");
        uint8 first = d == 0 ? 1 : 0;
        ShareBatch[] memory batch = _batches(first, _obligationOf(first).cardMask);
        vm.expectEmit(address(core));
        emit ITrustPoker.Designated(tid, h.handId, d);
        vm.prank(seated[tid][first].op);
        core.submitShares(tid, batch);
        _drainLogs();
        vm.roll(b + 5000);
        assertEq(_hv().designatedSeat, d, "the recorded seat");
        _fulfilAll();
        _assertState(HandState.Bet);
        _checkInvariants();
    }

    /// L6 (n = 3): an all-in player at a `Reveal` owes the street's shares like an active player,
    ///    not a release.
    function test_L6_allInOwesStreetShares() public {
        _tableOf(3, [uint128(100), 500, 500, 0, 0, 0]);
        _dealHand(_deal(3));
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.Call, 0);
        _act(2, Action.Call, 0);
        _assertState(HandState.Reveal);
        HandView memory h = _hv();
        assertTrue(h.players[0].allIn && h.designating, "three contenders, one all-in");
        vm.roll(vm.getBlockNumber() + 1);
        _forceDesignated(1);
        Obligation memory ob = _obligationOf(0);
        assertEq(uint8(ob.kind), uint8(ObligationKind.StreetShares));
        assertEq(ob.cardMask, (1 << 7) | (1 << 8) | (1 << 9), "the flop only");
        _sharesReverts(0, _unrevealedMask(), ITrustPoker.BadCardSet.selector); // a release
        _fulfil(0);
        assertFalse(_hv().players[0].released, "an all-in contender is not released");
        _fulfilAll();
        _assertState(HandState.Bet);
        _checkDown();
        _assertState(HandState.Reveal);
        ob = _obligationOf(0);
        assertEq(ob.cardMask, 1 << 11, "the turn only");
        _finish();
        _checkInvariants();
    }
}
