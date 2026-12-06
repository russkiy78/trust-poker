// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {SigmaProver} from "../utils/SigmaProver.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    DleqProof,
    KeyEscrow,
    HandState,
    HandView,
    TableParams,
    TableMode,
    SeatStatus,
    Action
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.13: key escrow and escrow complaints (section 6.13). A recipient
///         proves the decryption key of its share (Chaum–Pedersen, §2.9); the contract decrypts
///         and compares with the dealer's Feldman commitments.
contract EscrowComplaintScenarios is TableHarness {
    function _resilientTable() internal {
        _createTable(_params()); // resilient: the default mode
        _join(_player("p0"), 0, 500);
        _join(_player("p1"), 1, 500);
        _join(_player("p2"), 2, 500);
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

    /// @notice Escrow of roster index `i` in hand `handId` whose share for recipient `j` is wrong.
    function _badEscrow(uint256 i, uint256 j, uint64 handId) internal view returns (KeyEscrow memory e) {
        e = _escrowForAt(i, handId);
        e.ct[j < i ? j : j - 1] = addmod(e.ct[j < i ? j : j - 1], 1, R);
    }

    function _submitKeyWith(uint256 i, KeyEscrow memory e) internal {
        uint8 seat = _rosterSeat(i);
        HandView memory h = _hv();
        uint256 sk = _handSk(seat);
        Point memory pk = TestG1.mulG(sk);
        KeyProof memory kp = _keyProof(Ctx.DOMAIN_ESCROW, h.handId, seat, sk);
        vm.prank(seated[tid][seat].op);
        core.submitKey(tid, pk, e, kp);
    }

    /// @notice Keys of the hand, dealer `dealer`'s escrow wrong for `victim`.
    function _keysWithBadShare(uint256 dealer, uint256 victim) internal returns (KeyEscrow memory bad) {
        bad = _badEscrow(dealer, victim, _hv().handId);
        for (uint256 i; i < 3; ++i) {
            if (i == dealer) _submitKeyWith(i, bad);
            else _submitKey(i);
        }
    }

    /// @notice `complainer`'s complaint data about the escrow of `dealerSeat` in hand `handId`: its
    ///         share's key `K = sk_enc·pk_dealer` and the complaint proof with its seat key.
    function _evidence(uint8 complainer, uint8 dealerSeat, uint64 handId)
        internal
        view
        returns (Point memory K, DleqProof memory proof)
    {
        Point memory pkD = TestG1.mulG(_handSkAt(dealerSeat, handId));
        uint256 w = seated[tid][complainer].encSk;
        (K, proof) = SigmaProver.proveComplaint(w, pkD, _nonce(abi.encode("complaint", pkD, w)));
    }

    function _complain(uint8 complainer, uint8 dealerSeat, uint64 handId, KeyEscrow memory e) internal {
        (Point memory K, DleqProof memory proof) = _evidence(complainer, dealerSeat, handId);
        vm.prank(seated[tid][complainer].op);
        core.complainEscrow(tid, handId, dealerSeat, e, K, proof);
    }

    function _expectComplaint(
        uint8 complainer,
        uint8 dealerSeat,
        uint64 handId,
        KeyEscrow memory e,
        bytes4 err
    ) internal {
        (Point memory K, DleqProof memory proof) = _evidence(complainer, dealerSeat, handId);
        vm.prank(seated[tid][complainer].op);
        vm.expectRevert(err);
        core.complainEscrow(tid, handId, dealerSeat, e, K, proof);
    }

    /// @notice What a recipient's client checks (§6.13): s = ct − Pad(K), s·G == P_ij.
    function _shareChecks(uint8 recipient, uint256 dealerIdx, KeyEscrow memory e, uint64 handId)
        internal
        view
        returns (bool)
    {
        uint256 j = _rosterIndexOf(recipient);
        uint256 k = j < dealerIdx ? j : j - 1;
        Point memory pkD = TestG1.mulG(_handSkAt(_rosterSeat(dealerIdx), handId));
        Point memory K = TestG1.mul(pkD, seated[tid][recipient].encSk);
        bytes32 ctxD = _ctx(Ctx.DOMAIN_ESCROW, handId, _rosterSeat(dealerIdx));
        uint256 s = addmod(
            e.ct[k], R - SigmaProver.escrowPad(ctxD, uint8(j + 1), pkD, K, keccak256(abi.encode(e.A))), R
        );
        return TestG1.eq(TestG1.mulG(s), TestG1.mulG(_escrowShareAt(_rosterSeat(dealerIdx), j, handId)));
    }

    // ------------------------------------------------------------------ E1

    /// E1: a dealer's share to `j` is wrong; `j` complains in `Shuffle`: the dealer is the
    ///     offender (`P_pre`), the hand is cancelled, blinds return.
    function test_E1_wrongShareConvictsDealer() public {
        _resilientTable();
        _startHand();
        assertTrue(_hv().resilient, "three players at a resilient table");
        KeyEscrow memory bad = _keysWithBadShare(0, 1);
        _assertState(HandState.Shuffle);
        uint64 handId = _hv().handId;
        assertEq(
            _hv().players[0].escrowHash,
            keccak256(abi.encode(TestG1.mulG(_handSk(0)), bad.A, bad.ct)),
            "the stored escrow hash binds the key"
        );
        assertFalse(_shareChecks(1, 0, bad, handId), "the recipient's client sees the bad share");
        assertTrue(_shareChecks(2, 0, bad, handId), "the other share is fine");
        _drainLogs();
        vm.expectEmit(true, true, true, true, address(core));
        emit ITrustPoker.EscrowComplaint(tid, handId, 0, 1, false);
        _complain(1, 0, handId, bad);
        _assertState(HandState.Idle);
        assertEq(_seatView(0).bond, 100 - 10, "dealer pays P_pre");
        assertEq(_seatView(0).strikes, 1);
        assertEq(uint8(_seatView(0).status), uint8(SeatStatus.SittingOut));
        assertEq(_seatView(1).bond, 100, "complainer not penalized");
        assertEq(_seatView(2).bond, 100);
        assertEq(
            _stack(0) + _stack(1) + _stack(2), 1500 + 10, "blinds returned; P_pre shared by the two others"
        );
        assertEq(_stack(1), _stack(2), "equal shares");
        assertEq(bank.totalForfeited(), 0);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ E2, E3

    /// E2: a complaint about a correct share is rejected; nothing changes.
    function test_E2_correctShareComplaintRejected() public {
        _resilientTable();
        _startHand();
        _submitKeys();
        uint64 handId = _hv().handId;
        KeyEscrow memory good = _escrowFor(0);
        assertTrue(_shareChecks(1, 0, good, handId));
        _expectComplaint(1, 0, handId, good, ITrustPoker.InvalidComplaint.selector);
        _assertState(HandState.Shuffle);
        _shuffle(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _checkInvariants();
    }

    /// E3: a key K that is not sk_enc·pk_dealer (a proof for another seat key, or K changed) is rejected.
    function test_E3_wrongKeyRejected() public {
        _resilientTable();
        _startHand();
        KeyEscrow memory bad = _keysWithBadShare(0, 1);
        uint64 handId = _hv().handId;
        Point memory pkD = TestG1.mulG(_handSkAt(0, handId));
        // Proven with seat 2's key: valid for E = encPk_2, not for the complainer's seat key.
        (Point memory K2, DleqProof memory p2) = SigmaProver.proveComplaint(seated[tid][2].encSk, pkD, 77);
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.complainEscrow(tid, handId, 0, bad, K2, p2);
        // The right key, changed after proving.
        (Point memory K, DleqProof memory p) = _evidence(1, 0, handId);
        Point memory changed = TestG1.add(K, TestG1.G());
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.complainEscrow(tid, handId, 0, bad, changed, p);
        _assertState(HandState.Shuffle);
        // The genuine complaint still works.
        vm.prank(seated[tid][1].op);
        core.complainEscrow(tid, handId, 0, bad, K, p);
        _assertState(HandState.Idle);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ E4

    /// E4: a complaint in `DealHole` before the complainer's own `DealHole` transaction, while
    ///     another participant's shares are still missing, cancels the hand with `P_deal`; after
    ///     its own transaction, or once every other participant delivered (the complainer could
    ///     have opened its hole cards), it is rejected.
    function test_E4_dealHoleWindow() public {
        _resilientTable();
        _startHand();
        KeyEscrow memory bad = _keysWithBadShare(0, 1);
        _shuffle(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _assertState(HandState.DealHole);
        uint64 handId = _hv().handId;
        uint256 snap = vm.snapshotState();
        _fulfil(1); // seat 1 delivered: no complaint any more
        _expectComplaint(1, 0, handId, bad, ITrustPoker.WrongState.selector);
        vm.revertToState(snap);
        _fulfil(0);
        _fulfil(2); // every other participant delivered: seat 1 could know its cards
        _assertState(HandState.DealHole);
        _expectComplaint(1, 0, handId, bad, ITrustPoker.WrongState.selector);
        vm.revertToState(snap);
        _fulfil(2); // the dealer's shares are still missing: the complaint is in time
        _complain(1, 0, handId, bad);
        _assertState(HandState.Idle);
        assertEq(_seatView(0).bond, 100 - 20, "dealer pays P_deal");
        assertEq(_seatView(1).bond, 100);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ E5, E6

    /// @notice A resilient hand in `Bet` (where the next hand can be prepared).
    function _inBet() internal {
        _resilientTable();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _assertState(HandState.Bet);
    }

    /// @notice Prepared keys of hand `next`, dealer 0's escrow wrong for seat 1.
    function _prepareWithBadShare(uint64 next) internal returns (KeyEscrow memory bad) {
        bytes32 fp = _fp();
        bad = _badEscrow(0, 1, next);
        uint256 sk = _handSkAt(0, next);
        KeyProof memory kp = _keyProof(Ctx.DOMAIN_ESCROW, next, 0, sk);
        Point memory pk = TestG1.mulG(sk);
        vm.prank(seated[tid][0].op);
        core.submitNextKey(tid, next, fp, pk, bad, kp);
        _nextKey(1, next, fp);
        _nextKey(2, next, fp);
    }

    /// E5: a complaint about a prepared escrow discards the preparation; nobody is penalized and
    ///     hand h is unchanged; a later `submitNextKey` opens it again.
    function test_E5_preparedComplaintDiscards() public {
        _inBet();
        uint64 next = _hv().handId + 1;
        KeyEscrow memory bad = _prepareWithBadShare(next);
        assertEq(core.nextHand(tid).keyMask, 7);
        assertTrue(core.nextHand(tid).resilient, "a resilient preparation");
        HandView memory before = _hv();
        _drainLogs();
        vm.expectEmit(true, true, true, true, address(core));
        emit ITrustPoker.EscrowComplaint(tid, next, 0, 1, true);
        _complain(1, 0, next, bad);
        assertEq(core.nextHand(tid).handId, 0, "preparation discarded");
        HandView memory after_ = _hv();
        assertEq(uint8(after_.state), uint8(before.state), "hand h unchanged");
        assertEq(after_.deadline, before.deadline);
        assertEq(_seatView(0).bond, 100, "no penalty in a preparation");
        assertEq(_seatView(0).strikes, 0);
        // Opened again by the next prepared key.
        _nextKey(1, next, _fp());
        assertEq(core.nextHand(tid).keyMask, uint16(1 << 1));
        // A complaint about a correct prepared share is rejected.
        _nextKey(0, next, _fp());
        _expectComplaint(1, 0, next, _escrowForAt(0, next), ITrustPoker.InvalidComplaint.selector);
        _checkInvariants();
    }

    /// E6: a complaint about an adopted prepared escrow in hand h+1: as E1.
    function test_E6_adoptedComplaintConvicts() public {
        _inBet();
        uint64 next = _hv().handId + 1;
        KeyEscrow memory bad = _prepareWithBadShare(next);
        // Hand h ends; hand h+1 adopts the keys (state Shuffle, round 0).
        while (_state() != HandState.Idle) {
            if (_state() == HandState.Bet) {
                HandView memory h = _hv();
                Action a = h.players[h.toAct].streetAmount == h.currentBet ? Action.Check : Action.Call;
                _act(h.players[h.toAct].seat, a, 0);
            } else if (_state() == HandState.Settle) {
                _settle();
            } else {
                _fulfilAll();
            }
        }
        _startHand();
        _assertState(HandState.Shuffle);
        assertEq(_hv().handId, next);
        assertEq(
            _hv().players[0].escrowHash,
            keccak256(abi.encode(TestG1.mulG(_handSkAt(0, next)), bad.A, bad.ct)),
            "the adopted escrow is the hand's"
        );
        _complain(1, 0, next, bad);
        _assertState(HandState.Idle);
        assertEq(_seatView(0).strikes, 1, "the dealer is the offender");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ E7, E8

    /// E7: in a resilient hand a key without an escrow, with arrays of the wrong length, a
    ///     commitment outside G1, a `ct >= r` or a `hand`-domain proof is rejected; in a strict
    ///     hand a key with an escrow is rejected.
    function test_E7_badEscrowRejected() public {
        _resilientTable();
        _startHand();
        HandView memory h = _hv();
        uint8 seat = _rosterSeat(0);
        uint256 sk = _handSk(seat);
        Point memory pk = TestG1.mulG(sk);
        KeyProof memory kp = _keyProof(Ctx.DOMAIN_ESCROW, h.handId, seat, sk);
        KeyProof memory handKp = _keyProof(Ctx.DOMAIN_HAND, h.handId, seat, sk);
        Point memory torsion = Point(
            0,
            4,
            0x0a989badd40d6212b33cffc3f3763e9b,
            0xc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c
        );
        address op = seated[tid][seat].op;
        KeyEscrow memory e = _escrowFor(0);
        e.A[0] = torsion;
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitKey(tid, pk, e, kp);
        e = _escrowFor(0);
        e.ct[0] += R;
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, pk, e, kp);
        e = _escrowFor(0);
        e.A = new Point[](0);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, pk, e, kp);
        e = _escrowFor(0);
        e.ct = new uint256[](1);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, pk, e, kp);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, pk, _noEscrow(), handKp); // no escrow
        e = _escrowFor(0);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitKey(tid, pk, e, handKp); // the `hand` domain
        _submitKey(0);

        // A strict table: a key with an escrow is rejected.
        strictTables = true;
        _createTable(_params());
        _join(_player("s0"), 0, 500);
        _join(_player("s1"), 1, 500);
        _join(_player("s2"), 2, 500);
        _startHand();
        assertFalse(_hv().resilient, "a strict table's hand");
        uint8 s = _rosterSeat(0);
        uint256 ssk = _handSk(s);
        Point memory spk = TestG1.mulG(ssk);
        KeyProof memory skp = _keyProof(Ctx.DOMAIN_ESCROW, _hv().handId, s, ssk);
        KeyEscrow memory se = _escrowFor(0);
        vm.prank(seated[tid][s].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, spk, se, skp);
        _submitKeys();
        assertEq(_hv().players[0].escrowHash, bytes32(0), "strict hand: no escrow");
        _checkInvariants();
    }

    /// E8: complaints by the dealer itself, about a dealer without a key, with an escrow that does
    ///     not match the stored hash, for a hand without an open preparation, by a stranger,
    ///     outside the window, or in a strict hand are rejected.
    function test_E8_complaintPreconditions() public {
        _resilientTable();
        _startHand();
        uint64 handId = _hv().handId;
        KeyEscrow memory bad = _badEscrow(0, 1, handId);
        _submitKeyWith(0, bad);
        // Seat 2 has no key yet: no escrow to complain about.
        _expectComplaint(1, 2, handId, _escrowFor(2), ITrustPoker.InvalidEscrow.selector);
        _submitKey(1);
        _submitKey(2);
        // The dealer cannot complain about itself.
        (Point memory K, DleqProof memory p) = _evidence(1, 0, handId);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.complainEscrow(tid, handId, 0, bad, K, p);
        // An escrow that does not match the stored hash.
        KeyEscrow memory other = _escrowFor(0);
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.complainEscrow(tid, handId, 0, other, K, p);
        // Another hand id (no preparation open), and an old one.
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.complainEscrow(tid, handId + 1, 0, bad, K, p);
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.complainEscrow(tid, handId - 1, 0, bad, K, p);
        // A stranger.
        vm.prank(stranger);
        vm.expectRevert();
        core.complainEscrow(tid, handId, 0, bad, K, p);
        // Outside the window: Bet.
        _shuffle(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _fulfilCurrent();
        _assertState(HandState.Bet);
        _expectComplaint(1, 0, handId, bad, ITrustPoker.WrongState.selector);
        _checkInvariants();
        _strictHandHasNoEscrowComplaints();
    }

    /// @notice No complaints in a strict hand (two players at a resilient table: no escrow).
    function _strictHandHasNoEscrowComplaints() internal {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKeys();
        KeyEscrow memory none;
        Point memory K = TestG1.G();
        DleqProof memory p;
        uint64 handId = _hv().handId; // views before the prank
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.complainEscrow(tid, handId, 0, none, K, p);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ E9

    /// E9: a dealer copies another dealer's escrow ciphertext for an honest recipient into its own
    ///     escrow, so that the recipient complains. The complaint proves `K` against the cheating
    ///     dealer's own key: it convicts the cheater, `K` is a value the cheater could compute
    ///     itself and opens nothing of the other dealer's escrow, and a proof against the other
    ///     dealer's key is rejected.
    function test_E9_complaintIsNoDecryptionOracle() public {
        _resilientTable();
        _startHand();
        uint64 handId = _hv().handId;
        _submitKey(1); // the honest dealer
        KeyEscrow memory honest1 = _escrowFor(1);
        KeyEscrow memory evil = _escrowFor(0);
        evil.ct[1] = honest1.ct[1]; // both escrows hold recipient seat 2 in slot 1
        _submitKeyWith(0, evil);
        _submitKey(2);
        _assertState(HandState.Shuffle);
        (Point memory K, DleqProof memory p) = _evidence(2, 0, handId);
        assertTrue(
            TestG1.eq(K, TestG1.mul(TestG1.mulG(seated[tid][2].encSk), _handSkAt(0, handId))),
            "K = sk_0 * encPk_2: the cheater's own Diffie-Hellman value"
        );
        Point memory pk1 = TestG1.mulG(_handSkAt(1, handId));
        bytes32 ctx1 = _ctx(Ctx.DOMAIN_ESCROW, handId, 1);
        uint256 guess = addmod(
            honest1.ct[1], R - SigmaProver.escrowPad(ctx1, 3, pk1, K, keccak256(abi.encode(honest1.A))), R
        );
        assertTrue(guess != _escrowShareAt(1, 2, handId), "the honest dealer's share stays secret");
        (Point memory K1, DleqProof memory p1) = SigmaProver.proveComplaint(seated[tid][2].encSk, pk1, 99);
        vm.prank(seated[tid][2].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.complainEscrow(tid, handId, 0, evil, K1, p1);
        vm.prank(seated[tid][2].op);
        core.complainEscrow(tid, handId, 0, evil, K, p);
        _assertState(HandState.Idle);
        assertEq(_seatView(0).strikes, 1, "the cheater is the offender");
        assertEq(_seatView(2).strikes, 0);
        _checkInvariants();
    }
}
