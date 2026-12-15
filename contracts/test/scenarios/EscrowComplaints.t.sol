// SPDX-License-Identifier: MIT OR Apache-2.0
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
    HandKeys,
    HandState,
    HandView,
    TableParams,
    TableMode,
    SeatStatus,
    Action,
    ShareBatch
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
        HandKeys memory k = _keysAt(i, _hv().handId, true);
        k.escrow = e;
        vm.prank(seated[tid][seat].op);
        core.submitKey(tid, k);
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
    ///         share's key `K = sk_enc·bpk_dealer` and the complaint proof with its seat key.
    function _evidence(uint8 complainer, uint8 dealerSeat, uint64 handId)
        internal
        view
        returns (Point memory K, DleqProof memory proof)
    {
        Point memory bpkD = TestG1.mulG(_boardSkAt(dealerSeat, handId));
        uint256 w = seated[tid][complainer].encSk;
        (K, proof) = SigmaProver.proveComplaint(w, bpkD, _nonce(abi.encode("complaint", bpkD, w)));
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
        Point memory bpkD = TestG1.mulG(_boardSkAt(_rosterSeat(dealerIdx), handId));
        Point memory K = TestG1.mul(bpkD, seated[tid][recipient].encSk);
        bytes32 ctxD = _ctx(Ctx.DOMAIN_ESCROW, handId, _rosterSeat(dealerIdx));
        uint256 s = addmod(
            e.ct[k], R - SigmaProver.escrowPad(ctxD, uint8(j + 1), bpkD, K, keccak256(abi.encode(e.A))), R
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
            keccak256(abi.encode(TestG1.mulG(_boardSk(0)), bad.A, bad.ct)),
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

    /// E3: a key K that is not sk_enc·bpk_dealer (a proof for another seat key, or K changed) is rejected.
    function test_E3_wrongKeyRejected() public {
        _resilientTable();
        _startHand();
        KeyEscrow memory bad = _keysWithBadShare(0, 1);
        uint64 handId = _hv().handId;
        Point memory bpkD = TestG1.mulG(_boardSkAt(0, handId));
        // Proven with seat 2's key: valid for E = encPk_2, not for the complainer's seat key.
        (Point memory K2, DleqProof memory p2) = SigmaProver.proveComplaint(seated[tid][2].encSk, bpkD, 77);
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
        HandKeys memory k = _keysAt(0, next, true);
        k.escrow = bad;
        vm.prank(seated[tid][0].op);
        core.submitNextKey(tid, next, fp, k);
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
            keccak256(abi.encode(TestG1.mulG(_boardSkAt(0, next)), bad.A, bad.ct)),
            "the adopted escrow is the hand's"
        );
        _complain(1, 0, next, bad);
        _assertState(HandState.Idle);
        assertEq(_seatView(0).strikes, 1, "the dealer is the offender");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ E7, E8

    /// E7: in a resilient hand a key without a board key or an escrow, with arrays of the wrong
    ///     length, a commitment outside G1, a `ct >= r` or a board-key proof of the `hand` domain
    ///     is rejected; in a strict hand (a strict table, or two players at a resilient table,
    ///     `test_V7_...`) a board key or an escrow is rejected.
    function test_E7_badEscrowRejected() public {
        _resilientTable();
        _startHand();
        HandView memory h = _hv();
        uint8 seat = _rosterSeat(0);
        Point memory torsion = Point(
            0,
            4,
            0x0a989badd40d6212b33cffc3f3763e9b,
            0xc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c
        );
        address op = seated[tid][seat].op;
        HandKeys memory k = _keysAt(0, h.handId, true);
        k.escrow.A[0] = torsion;
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, h.handId, true);
        k.escrow.ct[0] += R;
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, h.handId, true);
        k.escrow.A = new Point[](0);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, h.handId, true);
        k.escrow.ct = new uint256[](1);
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, h.handId, false); // no board key, no escrow
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, h.handId, true);
        k.bpk = TestG1.O();
        vm.prank(op);
        vm.expectRevert(ITrustPoker.IdentityKey.selector);
        core.submitKey(tid, k); // an escrow without a board key
        k = _keysAt(0, h.handId, true);
        k.bpkProof = _keyProof(Ctx.DOMAIN_HAND, h.handId, seat, _boardSk(seat));
        vm.prank(op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitKey(tid, k); // the `hand` domain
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
        HandKeys memory sk3 = _keysAt(0, _hv().handId, true); // board key and escrow
        vm.prank(seated[tid][s].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, sk3);
        sk3.escrow = _noEscrow(); // a board key alone
        vm.prank(seated[tid][s].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, sk3);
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
            TestG1.eq(K, TestG1.mul(TestG1.mulG(seated[tid][2].encSk), _boardSkAt(0, handId))),
            "K = bk_0 * encPk_2: the cheater's own Diffie-Hellman value"
        );
        Point memory bpk1 = TestG1.mulG(_boardSkAt(1, handId));
        bytes32 ctx1 = _ctx(Ctx.DOMAIN_ESCROW, handId, 1);
        uint256 guess = addmod(
            honest1.ct[1], R - SigmaProver.escrowPad(ctx1, 3, bpk1, K, keccak256(abi.encode(honest1.A))), R
        );
        assertTrue(guess != _escrowShareAt(1, 2, handId), "the honest dealer's share stays secret");
        (Point memory K1, DleqProof memory p1) = SigmaProver.proveComplaint(seated[tid][2].encSk, bpk1, 99);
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

    // ------------------------------------------------------------------ E10 .. E12: board key

    function _concat(ShareBatch[] memory a, ShareBatch[] memory b)
        internal
        pure
        returns (ShareBatch[] memory out)
    {
        out = new ShareBatch[](a.length + b.length);
        for (uint256 k; k < a.length; ++k) {
            out[k] = a[k];
        }
        for (uint256 k; k < b.length; ++k) {
            out[a.length + k] = b[k];
        }
    }

    function _sharesReverts(uint8 seat, ShareBatch[] memory b, bytes4 err) internal {
        vm.prank(seated[tid][seat].op);
        vm.expectRevert(err);
        core.submitShares(tid, b);
    }

    /// @notice `b` (one batch) with deck index `idx` added; the proof is left as it is, since the
    ///         card set is checked first.
    function _withCard(ShareBatch[] memory b, uint8 idx) internal pure returns (ShareBatch[] memory out) {
        uint256 m = b[0].cards.length;
        out = new ShareBatch[](1);
        out[0].cards = new uint8[](m + 1);
        out[0].d = new Point[](m + 1);
        for (uint256 k; k < m; ++k) {
            out[0].cards[k] = b[0].cards[k];
            out[0].d[k] = b[0].d[k];
        }
        out[0].cards[m] = idx;
        out[0].d[m] = b[0].d[0];
        out[0].proof = b[0].proof;
    }

    /// @notice Deck indices of the board at three players: 7, 8, 9, 11, 13 (§6.3).
    uint64 internal constant BOARD3 = (7 << 7) | (1 << 11) | (1 << 13);

    /// E10 (R, n = 3): every `DealHole` transaction carries the hand-key parts of the five
    ///     community cards; one without them, with a part for a hole, burn or unused card, or with a
    ///     part proven for another key is rejected. After the last one a community card opens with
    ///     board-key shares alone; a share of it made with the full key is rejected.
    function test_E10_dealHoleCarriesHandKeyParts() public {
        _resilientTable();
        _startHand();
        _submitKeys();
        _shuffle(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _assertState(HandState.DealHole);
        uint64 holes = 0x3f & ~uint64((1 << 0) | (1 << 3)); // the others' hole cards
        uint256 q = _fullSk(0);
        uint256 sk = _handSk(0);
        uint256 bk = _boardSk(0);
        Point memory Q = TestG1.mulG(q);
        Point memory pk = TestG1.mulG(sk);
        ShareBatch[] memory own = _batchesFor(Q, q, holes);
        _sharesReverts(0, own, ITrustPoker.BadCardSet.selector); // without the parts
        ShareBatch[] memory parts = _batchesFor(pk, sk, BOARD3);
        _sharesReverts(0, _concat(own, _withCard(parts, 6)), ITrustPoker.BadCardSet.selector); // a burn
        _sharesReverts(0, _concat(own, _withCard(parts, 20)), ITrustPoker.BadCardSet.selector); // unused
        _sharesReverts(
            0,
            _concat(_batchesFor(Q, q, holes), _concat(_batchesFor(pk, sk, BOARD3), _batchesFor(pk, sk, 1))),
            ITrustPoker.BadCardSet.selector
        ); // its own hole card
        _sharesReverts(0, _concat(own, _batchesFor(Q, q, BOARD3)), ITrustPoker.InvalidProof.selector); // full key
        _sharesReverts(
            0, _concat(own, _batchesFor(TestG1.mulG(bk), bk, BOARD3)), ITrustPoker.InvalidProof.selector
        );
        _fulfilCurrent();
        _assertState(HandState.Bet);
        // Every hand-key part is in: acc = (sk_0 + sk_1 + sk_2)·c1 on each community card.
        uint256 skSum = addmod(addmod(_handSk(0), _handSk(1), R), _handSk(2), R);
        (Point memory c1,, Point memory acc,,) = core.card(tid, 7);
        assertTrue(TestG1.eq(acc, TestG1.mul(c1, skSum)), "the parts of the three hand keys");

        _checkDown();
        _assertState(HandState.Reveal);
        _passDesignationBlock();
        uint8 d = _hv().designatedSeat;
        uint8 first = d == 0 ? 1 : 0;
        uint256 qf = _fullSk(first);
        _sharesReverts(first, _batchesFor(TestG1.mulG(qf), qf, 7 << 7), ITrustPoker.InvalidProof.selector);
        _fulfilAll(); // board-key shares alone
        _assertState(HandState.Bet);
        assertEq(_board()[0], _c("Ah"));
        assertEq(_board()[2], _c("9d"));
        _checkInvariants();
    }

    /// E11 (R, n = 3): seats 1 and 2 decrypt their escrow shares of seat 0's board key and rebuild
    ///     it. With it and their own keys they decode the community cards before `Reveal`; seat 0's
    ///     hole cards do not decode: what is left on them is `M + sk_0·c1`, not a card (inv. 24).
    function test_E11_rebuiltBoardKeyOpensTheBoardOnly() public {
        _resilientTable();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _assertState(HandState.Bet);
        uint64 handId = _hv().handId;
        KeyEscrow memory e = _escrowForAt(0, handId); // as published with seat 0's key
        Point memory bpk0 = _hv().players[0].bpk;
        bytes32 ctx0 = _ctx(Ctx.DOMAIN_ESCROW, handId, 0);
        bytes32 aHash = keccak256(abi.encode(e.A));
        uint256[2] memory sh;
        for (uint256 j = 1; j <= 2; ++j) {
            Point memory K = TestG1.mul(bpk0, seated[tid][uint8(j)].encSk);
            // forge-lint: disable-next-line(unsafe-typecast)
            sh[j - 1] = addmod(e.ct[j - 1], R - SigmaProver.escrowPad(ctx0, uint8(j + 1), bpk0, K, aHash), R);
        }
        // f(0) from x = 2 and x = 3: λ = 3 and −2.
        uint256 bk0 = addmod(mulmod(3, sh[0], R), R - mulmod(2, sh[1], R), R);
        assertEq(bk0, _boardSk(0), "seat 0's board key rebuilt");
        uint256 bkSum = addmod(addmod(bk0, _boardSk(1), R), _boardSk(2), R);
        string[5] memory board = ["Ah", "7c", "9d", "4s", "Jh"];
        uint8[5] memory idx = [7, 8, 9, 11, 13];
        for (uint256 k; k < 5; ++k) {
            (Point memory c1, Point memory c2, Point memory acc,,) = core.card(tid, idx[k]);
            Point memory M = TestG1.sub(TestG1.sub(c2, acc), TestG1.mul(c1, bkSum));
            assertEq(cardTable.idOf(M), _c(board[k]), "the board before Reveal");
        }
        for (uint8 k; k < 2; ++k) {
            (Point memory c1, Point memory c2, Point memory acc,,) = core.card(tid, k * 3);
            Point memory left = TestG1.sub(TestG1.sub(c2, acc), TestG1.mul(c1, bk0));
            assertEq(cardTable.idOf(left), 0, "M + sk_0 c1: not a card");
        }
        _checkInvariants();
    }

    /// E12: a strict hand: a key submission with a board key, and a `DealHole` transaction with
    ///     hand-key parts, are rejected.
    function test_E12_strictHandHasNoBoardKey() public {
        TableParams memory p = _params();
        p.mode = TableMode.Strict;
        _createTable(p);
        _join(_player("s0"), 0, 500);
        _join(_player("s1"), 1, 500);
        _join(_player("s2"), 2, 500);
        _startHand();
        HandKeys memory k = _keysAt(0, _hv().handId, true);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, _hv().handId, false);
        k.bpk = TestG1.mulG(_boardSk(0));
        k.bpkProof = _keyProof(Ctx.DOMAIN_ESCROW, _hv().handId, 0, _boardSk(0));
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k); // a board key without an escrow
        _submitKeys();
        _shuffle(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _assertState(HandState.DealHole);
        uint256 sk = _handSk(0);
        uint64 holes = 0x3f & ~uint64((1 << 0) | (1 << 3));
        _sharesReverts(
            0,
            _concat(_batchesFor(TestG1.mulG(sk), sk, holes), _batchesFor(TestG1.mulG(sk), sk, BOARD3)),
            ITrustPoker.BadCardSet.selector
        );
        _fulfilCurrent();
        _assertState(HandState.Bet);
        _checkInvariants();
    }
}
