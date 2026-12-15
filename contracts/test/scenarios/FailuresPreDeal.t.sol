// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    HandKeys,
    ShareBatch,
    HandState,
    HandView,
    TableParams,
    SeatStatus,
    SeatView
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.4 (failures before betting).
contract FailuresPreDealScenarios is TableHarness {
    /// @dev Common checks of a pre-deal cancel (sections 8.1, 8.2): blinds back, P on every
    ///      offender, shared by the other participant (section 10.4), offender sits out, others
    ///      stay ready, history unchanged.
    function _assertCancelled(uint8 offender, uint8 other, uint128 penalty) internal view {
        _assertState(HandState.Idle);
        SeatView memory o = _seatView(offender);
        SeatView memory k = _seatView(other);
        assertEq(o.stack, 500, "offender's blind returned");
        assertEq(k.stack, 500 + penalty, "other blind returned, and the penalty as its share");
        assertEq(o.bond, 100 - penalty, "penalty from the bond");
        assertEq(k.bond, 100, "no penalty for the honest player");
        assertEq(o.strikes, 1);
        assertEq(k.strikes, 0);
        assertEq(uint8(o.status), uint8(SeatStatus.SittingOut), "offender sits out");
        assertEq(uint8(k.status), uint8(SeatStatus.Ready));
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        assertEq(_hv().penaltyPool, 0, "the pool is empty in Idle");
        assertFalse(_tv().hasHistory, "position history unchanged");
    }

    /// F1: one player misses KeyGen: cancel; blinds back; P_pre; offender sits out.
    function test_F1_missedKeyGen() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKey(0);
        vm.expectRevert(ITrustPoker.DeadlineNotReached.selector);
        core.timeout(tid);
        _timeout();
        _assertCancelled(1, 0, 10);
        _checkInvariants();
    }

    /// F2: the shuffler misses its round: same as F1.
    function test_F2_missedShuffleRound() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        assertEq(_hv().shuffleRound, 0);
        _timeout(); // roster 0 (seat 0) owes round 0
        _assertCancelled(0, 1, 10);
        _checkInvariants();
    }

    /// F3: a round whose input deck does not hash to the chain is rejected — another
    ///     hand's deck, a deck with one changed point, a valid output re-supplied as the input of
    ///     the same round.
    function test_F3_inputDeckMustMatchChain() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        (Point[104] memory d0,) = _initialDeck();
        HandView memory h = _hv();
        bytes32 ctx0 = _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0);
        (Point[104] memory out, bytes memory proof) =
            shuffleProver.prove(ctx0, h.J, d0, _rotation(0), "seed0");
        Point[104] memory changed = _copy(d0);
        changed[3] = TestG1.mulG(99);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector);
        core.submitShuffle(tid, changed, out, proof);
        vm.prank(seated[tid][0].op);
        core.submitShuffle(tid, d0, out, proof);
        // Round 1 must take `out` as its input; deck_0 or a changed `out` are rejected.
        bytes32 ctx1 = _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 1);
        (Point[104] memory out1, bytes memory proof1) =
            shuffleProver.prove(ctx1, h.J, d0, _rotation(1), "seed1");
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector);
        core.submitShuffleLast(tid, d0, out1, proof1);
        Point[104] memory tampered = _copy(out);
        tampered[0] = TestG1.add(tampered[0], TestG1.G());
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector);
        core.submitShuffleLast(tid, tampered, out1, proof1);
        assertEq(_hv().shuffleRound, 1, "round unchanged");
        assertEq(_hv().deckChain, keccak256(abi.encode(out)), "chain = round 0 output");
        _checkInvariants();
    }

    function test_F5_missedDealHole() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        _shuffle(_defaultDeal());
        _fulfil(1);
        _timeout();
        _assertCancelled(0, 1, 20);
        _checkInvariants();
    }

    /// F6: a duplicate key, the identity, a point outside G1, or a last key making J = O are
    ///     rejected (each with an otherwise valid proof); in a resilient hand also a board key
    ///     equal to O, to another key of the hand or to the seat's own hand key, and a last one
    ///     with Σ bpk_i = O.
    function test_F6_badKeysRejected() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKey(0);
        HandView memory h = _hv();
        Point memory pkA = h.players[0].pk;
        uint256 skA = _handSk(0);
        address bob = seated[tid][1].op;
        KeyProof memory dupProof = _keyProof(Ctx.DOMAIN_HAND, h.handId, 1, skA);
        KeyProof memory negProof = _keyProof(Ctx.DOMAIN_HAND, h.handId, 1, R - skA);
        KeyProof memory noProof;

        vm.prank(bob);
        vm.expectRevert(ITrustPoker.DuplicateKey.selector);
        core.submitKey(tid, _plainKeys(pkA, dupProof));

        vm.prank(bob);
        vm.expectRevert(ITrustPoker.IdentityKey.selector);
        core.submitKey(tid, _plainKeys(TestG1.O(), noProof));

        // Not on the curve: the proof's G1MSM rejects it (protocol §2.7).
        vm.prank(bob);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitKey(tid, _plainKeys(Point(0, 1, 0, 2), noProof));

        vm.prank(bob);
        vm.expectRevert(ITrustPoker.IdentityJointKey.selector);
        core.submitKey(tid, _plainKeys(TestG1.neg(pkA), negProof));

        _submitKey(1);
        _assertState(HandState.Shuffle);
        _checkInvariants();

        _resilientBoardKeys();
    }

    /// @dev Keys of roster index `i` whose board key is `bk·G` with a valid proof.
    function _withBoardKey(uint256 i, uint256 bk) internal view returns (HandKeys memory k) {
        k = _keysAt(i, _hv().handId, true);
        k.bpk = TestG1.mulG(bk);
        k.bpkProof = _keyProof(Ctx.DOMAIN_ESCROW, _hv().handId, _rosterSeat(i), bk);
    }

    function _keysReverts(uint8 seat, HandKeys memory k, bytes4 err) internal {
        vm.prank(seated[tid][seat].op);
        vm.expectRevert(err);
        core.submitKey(tid, k);
    }

    /// @dev F6, resilient hand of three: a board key equal to `O`, to another key of the hand or to
    ///      the seat's own hand key, and a last board key with `Σ bpk_i = O`, are rejected.
    function _resilientBoardKeys() internal {
        _createTable(_params());
        _join(_player("r0"), 0, 500);
        _join(_player("r1"), 1, 500);
        _join(_player("r2"), 2, 500);
        _startHand();
        assertTrue(_hv().resilient);
        _submitKey(0);
        uint256 sk0 = _handSk(0);
        uint256 bk0 = _boardSk(0);
        HandKeys memory k = _keysAt(1, _hv().handId, true);
        k.bpk = TestG1.O();
        _keysReverts(1, k, ITrustPoker.IdentityKey.selector);
        _keysReverts(1, _withBoardKey(1, sk0), ITrustPoker.DuplicateKey.selector); // another's pk
        _keysReverts(1, _withBoardKey(1, bk0), ITrustPoker.DuplicateKey.selector); // another's bpk
        _keysReverts(1, _withBoardKey(1, _handSk(1)), ITrustPoker.DuplicateKey.selector); // its own pk
        k = _keysAt(1, _hv().handId, true);
        k.pk = TestG1.mulG(bk0);
        k.pkProof = _keyProof(Ctx.DOMAIN_HAND, _hv().handId, 1, bk0);
        _keysReverts(1, k, ITrustPoker.DuplicateKey.selector); // a hand key equal to another's bpk
        _submitKey(1);
        uint256 last = R - addmod(bk0, _boardSk(1), R);
        _keysReverts(2, _withBoardKey(2, last), ITrustPoker.IdentityJointKey.selector);
        _submitKey(2);
        _assertState(HandState.Shuffle);
        _checkInvariants();
    }

    /// F7: the first shuffle round is bound to deck_0: a valid proof of a shuffle of another
    ///     deck is rejected.
    function test_F7_firstShuffleBoundToD0() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        (Point[104] memory d0,) = _initialDeck();
        Point[104] memory other = _copy(d0);
        (other[1], other[3]) = (d0[3], d0[1]); // cards 1 and 2 swapped: a different deck
        HandView memory h = _hv();
        bytes32 ctx = _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0);
        (Point[104] memory out, bytes memory proof) =
            shuffleProver.prove(ctx, h.J, other, _rotation(0), "seed");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector);
        core.submitShuffle(tid, other, out, proof);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, out, proof);
        _checkInvariants();
    }

    function test_F8_penaltyAboveBondRejected() public {
        TableParams[] memory bad = new TableParams[](5);
        for (uint256 i; i < bad.length; ++i) {
            bad[i] = _params();
        }
        bad[0].bond = 15; // default P_deal 20 and P_mid 50 exceed it
        bad[1].penalties.pre = 9; // below BB
        bad[2].penalties.pre = 30; // above the default P_deal (20)
        bad[3].penalties.deal = 60; // above the default P_mid (50)
        bad[4].penalties.mid = 101; // above the default bond (100)
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(ITrustPoker.InvalidParams.selector);
            core.createTable(bad[i], _noGrant(), "");
        }
        TableParams memory p = _params();
        p.bond = 10;
        p.penalties.pre = 10;
        p.penalties.deal = 10;
        p.penalties.mid = 10;
        _createTable(p);
        _join(_player("alice"), 0, 500);
        _join(_player("bob"), 1, 500);
        _startHand();
        _submitKeys();
        _shuffle(_defaultDeal());
        _fulfil(1);
        _timeout(); // alice misses DealHole
        SeatView memory s = _seatView(0);
        assertEq(s.bond, 0, "the bond pays the whole penalty");
        assertEq(s.stack, 500, "the stack is untouched");
        assertEq(_seatView(1).stack, 510, "bob's share");
        assertEq(bank.totalForfeited(), 0);
        _checkInvariants();
    }

    /// F9: third strike: the seat is vacated at hand end; stack and bond are released.
    function test_F9_thirdStrikeVacatesSeat() public {
        _headsUp(0, 500, 1, 500);
        address alice = seated[tid][0].owner;
        uint256 free = bank.balanceOf(alice);
        for (uint256 k; k < 3; ++k) {
            _startHand();
            _submitKey(_rosterIndexOf(1));
            _timeout(); // alice misses KeyGen
            if (k < 2) {
                assertEq(_seatView(0).strikes, k + 1);
                vm.startPrank(alice);
                core.topUpBond(tid);
                core.sitIn(tid);
                vm.stopPrank();
            }
        }
        SeatView memory s = _seatView(0);
        assertEq(s.owner, address(0), "seat vacated");
        assertEq(uint8(s.status), uint8(SeatStatus.Empty));
        // Released: stack 500 and the bond left after the third penalty (90). Two bond
        // top-ups of 10 were locked in between.
        assertEq(bank.balanceOf(alice), free - 10 - 10 + 500 + 90);
        assertEq(_seatView(1).stack, 530, "bob received the three penalties");
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        _checkInvariants();
    }

    /// S20: strikes survive leaving the table (protocol section 8.9): a seat that was removed
    ///      at the strike limit rejoins one strike below it, and one more offence removes it again;
    ///      a voluntary leave keeps the strikes as they are.
    function test_S20_strikesSurviveLeaveAndRejoin() public {
        _headsUp(0, 500, 1, 500);
        Player memory alice = seated[tid][0];
        // One strike, then a voluntary leave: the strike comes back with the next join.
        _startHand();
        _submitKey(_rosterIndexOf(1));
        _timeout();
        assertEq(_seatView(0).strikes, 1);
        vm.prank(alice.owner);
        core.leaveTable(tid);
        _join(alice, 2, 500);
        assertEq(_seatView(2).strikes, 1, "voluntary leave keeps the strike");
        // Two more: removed at the limit (3).
        for (uint256 k; k < 2; ++k) {
            _startHand();
            _submitKey(_rosterIndexOf(1));
            _timeout(); // alice misses KeyGen
            if (k == 0) {
                vm.startPrank(alice.owner);
                core.topUpBond(tid);
                core.sitIn(tid);
                vm.stopPrank();
            }
        }
        assertEq(_seatView(2).owner, address(0), "removed at the strike limit");
        // Rejoin: one strike below the limit; one more offence removes it again.
        _join(alice, 2, 500);
        assertEq(_seatView(2).strikes, 2, "rejoins one strike below the limit");
        _startHand();
        _submitKey(_rosterIndexOf(1));
        _timeout();
        assertEq(_seatView(2).owner, address(0), "removed after one more offence");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ shuffle checks

    /// @dev Round 0 of a fresh heads-up hand, proven for (ctx, J) — by default the honest ones.
    function _round0(bytes32 ctx, Point memory J)
        internal
        view
        returns (Point[104] memory d0, Point[104] memory out, bytes memory proof)
    {
        (d0,) = _initialDeck();
        (out, proof) = shuffleProver.prove(ctx, J, d0, _rotation(0), "seed");
    }

    function _headsUpInShuffle() internal returns (HandView memory h) {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        h = _hv();
    }

    /// F10: points that are not canonical, not on the curve or outside G1 in a deck or a proof,
    ///      and a proof scalar ≥ r, are rejected (protocol §2.7).
    function test_F10_invalidPointsAndScalarsRejected() public {
        HandView memory h = _headsUpInShuffle();
        (Point[104] memory d0, Point[104] memory out, bytes memory proof) =
            _round0(_ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0), h.J);
        address op = seated[tid][0].op;
        // On y² = x³ + 4 (x = 4) but not in G1.
        Point memory torsion = Point(
            0,
            4,
            0x0a989badd40d6212b33cffc3f3763e9b,
            0xc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c
        );
        Point[104] memory bad = _copy(out);
        bad[7] = torsion;
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, bad, proof);
        bad = _copy(out);
        bad[9].xHi |= 1 << 200; // a non-zero padding byte
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, bad, proof);
        bad = _copy(out);
        bad[11] = Point(0, 1, 0, 2); // off the curve
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, bad, proof);
        bytes memory nc = bytes.concat(proof);
        uint256 sc;
        assembly ("memory-safe") {
            sc := mload(add(nc, add(32, 1152)))
        }
        sc += R; // the same residue, not canonical
        assembly ("memory-safe") {
            mstore(add(nc, add(32, 1152)), sc)
        }
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, out, nc);
        vm.prank(op);
        core.submitShuffle(tid, d0, out, proof);
        _checkInvariants();
    }

    /// F11: a shuffle proof made for another joint key is rejected.
    function test_F11_shuffleProofForAnotherJointKeyRejected() public {
        HandView memory h = _headsUpInShuffle();
        (Point[104] memory d0, Point[104] memory out, bytes memory proof) =
            _round0(_ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0), TestG1.mulG(7));
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, out, proof);
        assertEq(_hv().shuffleRound, 0, "round unchanged");
        _checkInvariants();
    }

    /// F12: a shuffle proof copied from another seat's or another hand's round (another ctx).
    function test_F12_copiedShuffleProofRejected() public {
        HandView memory h = _headsUpInShuffle();
        address op = seated[tid][0].op;
        // Made for seat 1's context, for another hand, and for another table.
        bytes32[3] memory ctxs = [
            _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 1),
            _ctx(Ctx.DOMAIN_SHUFFLE, h.handId + 1, 0),
            _ctx(Ctx.DOMAIN_HAND, h.handId, 0)
        ];
        for (uint256 k; k < 3; ++k) {
            (Point[104] memory d0, Point[104] memory out, bytes memory proof) = _round0(ctxs[k], h.J);
            vm.prank(op);
            vm.expectRevert(ITrustPoker.InvalidProof.selector);
            core.submitShuffle(tid, d0, out, proof);
        }
        _checkInvariants();
    }

    /// F13: a shuffle that is not a re-encryption permutation, or any changed proof element, is
    ///      rejected: two outputs swapped after proving, a substituted card, a re-randomised
    ///      plaintext, a flipped bit in a proof point and in a proof scalar.
    function test_F13_dishonestShuffleRejected() public {
        HandView memory h = _headsUpInShuffle();
        (Point[104] memory d0, Point[104] memory out, bytes memory proof) =
            _round0(_ctx(Ctx.DOMAIN_SHUFFLE, h.handId, 0), h.J);
        address op = seated[tid][0].op;
        Point[104] memory bad = _copy(out);
        (bad[0], bad[1], bad[2], bad[3]) = (out[2], out[3], out[0], out[1]);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, bad, proof);
        bad = _copy(out);
        (bad[4], bad[5]) = (TestG1.mulG(3), TestG1.add(TestG1.mulG(9), TestG1.mul(h.J, 3)));
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, bad, proof);
        bad = _copy(out);
        bad[5] = TestG1.add(bad[5], TestG1.G());
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, bad, proof);
        bytes memory flipped = bytes.concat(proof);
        flipped[127] ^= 0x01;
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, out, flipped);
        flipped = bytes.concat(proof);
        flipped[6079] ^= 0x01; // the last byte of the 6,080-byte proof
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShuffle(tid, d0, out, flipped);
        assertEq(_hv().shuffleRound, 0, "round unchanged");
        _checkInvariants();
    }

    /// F14: key and share proofs made for another context, key, card or share are rejected.
    function test_F14_keyAndShareProofsBound() public {
        _headsUpInShuffle();
        _shuffle(_defaultDeal());
        // Seat 0's hole shares (seat 1's cards) carry seat 0's proof; seat 1 cannot reuse them.
        uint64 mask = uint64((1 << 1) | (1 << 3));
        ShareBatch[] memory b0 = _batches(0, mask);
        vm.prank(seated[tid][1].op);
        vm.expectRevert();
        core.submitShares(tid, b0);
        // A share for another card under the same proof.
        ShareBatch[] memory wrong = _batches(0, mask);
        (wrong[0].d[0], wrong[0].d[1]) = (wrong[0].d[1], wrong[0].d[0]);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShares(tid, wrong);
        // A proof for another key (the shares themselves are those of that key).
        ShareBatch[] memory other = _batchesWith(12345, mask);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitShares(tid, other);
        vm.prank(seated[tid][0].op);
        core.submitShares(tid, b0);
        _checkInvariants();
    }
}
