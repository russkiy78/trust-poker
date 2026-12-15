// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {G1} from "../../src/core/G1.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    HandState,
    Action,
    HandView,
    SeatStatus,
    SeatView
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Regression tests for three attacks on naive mental-poker table designs
///         (protocol section 13 inv. 11).
contract DesignAttacksRegression is TableHarness {
    // ------------------------------------------------------------------ pre-armed hole deadline

    /// A design that lets a player arm the decryption deadline of its own hole card before the
    /// shuffle, then expire it right after the deal and strike the honest opponent. Here no
    /// entry point arms a deadline; the DealHole deadline starts when DealHole is entered.
    function test_attack_preArmedHoleDeadlineDoesNotReproduce() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        // Such an entry point does not exist here (any unknown selector reverts).
        (bool ok,) = address(core)
            .call(abi.encodeWithSignature("armDecryptDeadline(bytes32,uint8)", bytes32(tid), uint8(0)));
        assertFalse(ok, "no armDecryptDeadline");
        (ok,) =
            address(core).call(abi.encodeWithSignature("armDecryptDeadline(uint256,uint8)", tid, uint8(0)));
        assertFalse(ok, "no armDecryptDeadline");

        // The griefer (roster 0) stalls its shuffle until the last allowed second, and so does
        // the second shuffler: together longer than the DealHole timeout.
        vm.warp(_hv().deadline);
        _shuffleRound0();
        vm.warp(_hv().deadline);
        _shuffleLast();
        _assertState(HandState.DealHole);
        assertEq(_hv().deadline, block.timestamp + 60, "DealHole deadline armed on entry");

        // The griefer delivers at once and tries to expire the opponent immediately.
        _fulfil(0);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.DeadlineNotReached.selector);
        core.timeout(tid);
        // The honest player has the full window.
        vm.warp(block.timestamp + 59);
        _fulfil(1);
        _assertState(HandState.Bet);
        assertEq(_seatView(1).strikes, 0, "honest player not struck");
        assertEq(_stack(0) + _stack(1), 1000 - 15, "nobody gained the blinds");
        _checkInvariants();
    }

    function _shuffleRound0() internal {
        _resetChain();
        _shuffleRound(0, _rotation(0));
    }

    function _shuffleLast() internal {
        _shuffleRound(1, _permFor(chainOrder, _targetOrder(_defaultDeal(), 2)));
    }

    // ------------------------------------------------------------------ busted seat resurrection

    /// A design that pays part of a voided hand's forfeited chips to an eliminated seat. Here a
    /// busted seat sits out, is never in the roster, and receives nothing from a failed,
    /// cancelled or voided hand of the others.
    function test_attack_bustedSeatDoesNotResurrect() public {
        _createTable(_params());
        _join(_player("alice"), 0, 1000);
        _join(_player("carol"), 2, 100);
        // Hand 1: carol goes all-in and busts.
        _dealHand(_deal2("AsAd", "2c7h", "AhKs9d8c3h"));
        _act(0, Action.RaiseTo, 100);
        _act(2, Action.Call, 0);
        _fulfilAll();
        _settle();
        SeatView memory c = _seatView(2);
        assertEq(c.stack, 0, "carol busted");
        assertEq(uint8(c.status), uint8(SeatStatus.SittingOut));

        // Bob joins; hand 2 (alice vs bob) fails: both miss the flop and fold, nobody remains.
        _join(_player("bob"), 1, 500);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.n, 2, "busted seat not dealt in");
        for (uint256 i; i < h.n; ++i) {
            assertTrue(h.players[i].seat != 2, "busted seat in the roster");
        }
        _submitKeys();
        _shuffle(_defaultDeal());
        _fulfilCurrent();
        _call();
        _check();
        _timeout(); // both fold (section 8.6): nobody remains, the hand is voided
        _assertState(HandState.Idle);
        assertEq(_stack(2), 0, "busted seat received nothing from the void");

        // Hand 3: cancelled in KeyGen (dead money returns to the table, not to carol).
        Player memory bob = seated[tid][1];
        vm.startPrank(bob.op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.stopPrank();
        vm.startPrank(seated[tid][0].op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.stopPrank();
        _startHand();
        _submitKey(0);
        _timeout();
        assertEq(_stack(2), 0, "busted seat received nothing from a cancel");

        // The busted seat cannot rejoin play without new chips.
        vm.prank(seated[tid][2].op);
        vm.expectRevert(ITrustPoker.SitInNotAllowed.selector);
        core.sitIn(tid);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ torsion-tagged initial deck

    /// A design that accepts any initial deck, or points outside the prime-order group, lets a
    /// shuffler tag a card with a torsion component that survives every re-encryption and is
    /// publicly detectable. Here the first round must re-supply exactly deck_0 (`D0`), and every
    /// point of every deck passes the `G1MSM` subgroup check (protocol §2.7, §13 inv. 14): a
    /// tagged input is rejected by the chain, a tagged output by the proof's check.
    function test_attack_taggedInitialDeckDoesNotReproduce() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        HandView memory h = _hv();
        (Point[104] memory d0,) = _initialDeck();
        // On y² = x³ + 4 (x = 4) but not in G1: G1ADD accepts it, G1MSM does not.
        Point memory torsion = Point(
            0,
            4,
            0x0a989badd40d6212b33cffc3f3763e9b,
            0xc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c
        );
        Point[104] memory tagged = _copy(d0);
        tagged[9] = G1.add(d0[9], torsion); // card 5's c2 carries the tag
        bytes32 ctx = _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0);
        // A tagged deck_0' is not deck_0.
        (Point[104] memory out,) = shuffleProver.prove(ctx, h.J, d0, _rotation(0), "honest");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector);
        core.submitShuffle(tid, tagged, out, "");
        // A tagged output: the honest proof's statement does not hold for it, and the check rejects the
        // point itself.
        (Point[104] memory out2, bytes memory proof2) =
            shuffleProver.prove(ctx, h.J, d0, _rotation(0), "honest2");
        Point[104] memory taggedOut = _copy(out2);
        taggedOut[3] = G1.add(out2[3], torsion);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, taggedOut, proof2);
        // The honest round is accepted.
        vm.prank(seated[tid][0].op);
        core.submitShuffle(tid, d0, out2, proof2);
        assertEq(_hv().deckChain, keccak256(abi.encode(out2)));
        _checkInvariants();
    }
}
