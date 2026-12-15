// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {TableHarness} from "../utils/TableHarness.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {SettlementLib} from "../../src/core/SettlementLib.sol";
import {HandLib} from "../../src/core/HandLib.sol";
import {Point, HandState, HandView, TableParams} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Regression tests for the findings of the first independent review.
contract ReviewFindingsRegression is TableHarness {
    /// HIGH-1: a shuffler with VALID shuffle proofs emits a deck of values >= p. Every point of
    /// the output deck is checked with the proof (canonical encoding, on the curve, in G1): a deck
    /// with coordinates >= p is rejected when it is submitted, and only the stalling shuffler can
    /// time out.
    function test_review_high1_outOfFieldEmittedDeckRejected() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        HandView memory h = _hv();
        (Point[104] memory d0,) = _initialDeck();
        (Point[104] memory out, bytes memory proof) =
            shuffleProver.prove(_ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0), h.J, d0, _rotation(0), "seed");
        Point[104] memory garbage = out;
        for (uint256 k; k < 104; ++k) {
            garbage[k].xHi += 0x1a0111ea397fe69a4b1ba7b6434bacd7; // a coordinate out of range or off the curve
        }
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, garbage, proof);
        assertEq(_hv().shuffleRound, 0, "round not accepted");
        // The attacker can only time out itself: the honest player is never the offender here.
        _timeout();
        _assertState(HandState.Idle);
        assertEq(_seatView(0).strikes, 1, "the stalling shuffler is the offender");
        assertEq(_seatView(1).strikes, 0, "the honest player is not penalized");
        _checkInvariants();
    }

    /// LOW-1: the opponent of a penalized player evicts it after `maxSitOutTime` to collect its
    /// penalty as the last leaver. A penalty is shared at the end of the hand in which it was
    /// charged (protocol section 10.4): evicting the offender later adds nothing.
    function test_review_low1_opponentCannotHarvestPenalty() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKey(_rosterIndexOf(0));
        _timeout(); // bob misses KeyGen: P_pre = 10 shared (all to alice), bob sits out
        assertEq(_stack(0), 510, "alice's share of the hand she was in");
        address alice = seated[tid][0].owner;
        address bob = seated[tid][1].owner;
        uint256 before = bank.balanceOf(alice);
        uint256 bobBefore = bank.balanceOf(bob);
        vm.warp(block.timestamp + 901);
        vm.prank(alice);
        core.evict(tid, 1);
        assertEq(bank.balanceOf(bob) - bobBefore, 500 + 90, "bob keeps his stack and the rest of his bond");
        vm.prank(alice);
        core.leaveTable(tid);
        assertEq(bank.balanceOf(alice) - before, 510 + 100, "alice gets her stack and bond, nothing more");
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        _checkInvariants();
    }

    /// Info: `tableView().params.inviteSigner` follows `setInviteSigner`.
    function test_review_inviteSignerViewConsistent() public {
        address host = makeAddr("host");
        TableParams memory p = _params();
        p.inviteSigner = makeAddr("signer1");
        vm.prank(host);
        _createTable(p);
        vm.prank(host);
        core.setInviteSigner(tid, makeAddr("signer2"));
        assertEq(_tv().inviteSigner, makeAddr("signer2"));
        assertEq(_tv().params.inviteSigner, makeAddr("signer2"));
    }
}

/// @notice Library call protection: non-view external functions of the linked libraries revert
///         when called directly (not through the core's DELEGATECALL), so the library addresses
///         expose no state-changing entry point (first independent review).
contract LibraryCallProtectionRegression is Test {
    function test_review_libraryCallProtection() public {
        address lib = address(0xBEEF01);
        vm.etch(lib, vm.getDeployedCode("SettlementLib.sol:SettlementLib"));
        (bool ok,) = lib.call(abi.encodeWithSelector(SettlementLib.cancel.selector, uint256(0)));
        assertFalse(ok, "cancel callable directly");
        address lib2 = address(0xBEEF02);
        vm.etch(lib2, vm.getDeployedCode("HandLib.sol:HandLib"));
        (ok,) = lib2.call(abi.encodeWithSelector(HandLib.startHand.selector, uint256(0), uint256(1)));
        assertFalse(ok, "startHand callable directly");
    }
}
