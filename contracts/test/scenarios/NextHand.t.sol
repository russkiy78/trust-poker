// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Vm} from "forge-std/Test.sol";
import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {D0} from "../../src/core/Types.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    KeyEscrow,
    HandState,
    Action,
    HandView,
    NextHandView,
    SeatStatus,
    SeatView,
    Obligation
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.8: preparing the next hand (section 6.10). Hand `h` is played
///         while its participants submit the keys and shuffle rounds of hand `h+1`; `startHand`
///         adopts or discards the preparation.
contract NextHandScenarios is TableHarness {
    /// @dev The participants' fingerprint a prepared key is made for (§6.10), read before a prank.
    bytes32 internal fp;

    function _syncFp() internal {
        fp = _fp();
    }

    // ------------------------------------------------------------------ helpers

    function _nh() internal view returns (NextHandView memory) {
        return core.nextHand(tid);
    }

    function _nextId() internal view returns (uint64) {
        return _hv().handId + 1;
    }

    /// @notice Hand key of `seat` in hand `handId` (as `_handSk` derives it for the current hand).
    function _skAt(uint8 seat, uint64 handId) internal view returns (uint256) {
        return TestG1.scalar(abi.encode("hand", tid, handId, seat, seated[tid][seat].owner));
    }

    /// @notice Roster index `i` of the current hand prepares its key of the next hand.
    function _prepKey(uint256 i) internal {
        _syncFp();
        _nextKey(i, _nextId(), fp);
    }

    function _prepKeys() internal {
        uint256 n = _hv().n;
        for (uint256 i; i < n; ++i) {
            _prepKey(i);
        }
        NextHandView memory v = _nh();
        assertEq(v.keyMask, uint16((1 << n) - 1), "every key prepared");
        Point memory sum = TestG1.O();
        bool res = _preparesResilient();
        for (uint256 i; i < n; ++i) {
            sum = TestG1.add(sum, TestG1.mulG(_skAt(v.roster[i], v.handId)));
            if (res) sum = TestG1.add(sum, TestG1.mulG(_boardSkAt(v.roster[i], v.handId)));
        }
        assertTrue(TestG1.eq(sum, v.J), "J_next = sum of the prepared full keys");
    }

    /// @notice Prepared round `r` (not the last) by its shuffler (real proof).
    function _prepRound(uint8 r) internal {
        _nextRound(r, _nh().handId, _rotation(r));
    }

    /// @notice Every remaining prepared round, the last one yielding deal `d`.
    function _prepShuffle(Deal memory d) internal {
        NextHandView memory v = _nh();
        _nextRounds(v.round, v.n, v.handId, d);
        assertTrue(_nh().ready, "final deck stored");
    }

    /// @notice Plays the current hand to `Idle` by checking/calling down and sharing.
    function _finishHand() internal {
        for (uint256 guard; guard < 60; ++guard) {
            HandState s = _state();
            if (s == HandState.Idle) return;
            if (s == HandState.Bet) {
                HandView memory h = _hv();
                uint8 seat = h.players[h.toAct].seat;
                Action a = h.players[h.toAct].streetAmount == h.currentBet ? Action.Check : Action.Call;
                _act(seat, a, 0);
            } else if (s == HandState.Settle) {
                _settle();
            } else {
                _fulfilAll();
            }
        }
        revert("hand did not finish");
    }

    function _noProof() internal pure returns (KeyProof memory p) {}

    function _three() internal {
        _createTable(_params());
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

    /// @notice The obligation set of the current state as a seat bitmask of open obligations.
    function _openSeats() internal view returns (uint16 m) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (!obs[k].fulfilled) m |= uint16(1 << obs[k].seat);
        }
    }

    // ------------------------------------------------------------------ N1

    /// N1: stable heads-up table; both prepare keys and both rounds during hand 1: hand 2 starts
    ///     in `DealHole` with the prepared deck, the cards decode as dealt, and the preparation
    ///     never touched hand 1 (deadline, obligations, state).
    function test_N1_preparedHandStartsWithTheDeal() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _assertState(HandState.Bet);
        HandView memory before = _hv();
        uint16 open = _openSeats();
        uint256 prepBlock = block.number + 1;
        vm.roll(prepBlock);

        _prepKeys();
        Deal memory next = _deal2("7h7d", "8s8c", "AhKhQhJhTh");
        _prepShuffle(next);
        NextHandView memory v = _nh();
        assertEq(v.handId, 2);
        assertEq(v.startBlock, prepBlock, "prepBlock");
        assertTrue(v.fingerprintMatches);

        // Inv. 15: hand 1 is untouched.
        HandView memory after_ = _hv();
        assertEq(after_.deadline, before.deadline, "deadline unchanged");
        assertEq(uint8(after_.state), uint8(before.state));
        assertEq(after_.handId, 1);
        assertEq(after_.deckChain, before.deckChain);
        assertTrue(TestG1.eq(after_.J, before.J), "J of hand 1 unchanged");
        assertEq(_openSeats(), open, "obligations unchanged");
        _checkInvariants();

        _finishHand();
        vm.roll(block.number + 5);
        vm.recordLogs();
        core.startHand(tid);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool deckFinal;
        for (uint256 k; k < logs.length; ++k) {
            if (logs[k].topics[0] == ITrustPoker.DeckFinal.selector) {
                deckFinal = uint64(uint256(logs[k].topics[2])) == 2;
            }
        }
        assertTrue(deckFinal, "DeckFinal of hand 2 at startHand");

        HandView memory h = _hv();
        assertEq(h.handId, 2);
        _assertState(HandState.DealHole);
        assertEq(h.startBlock, prepBlock, "startBlock = prepBlock");
        assertEq(h.shuffleRound, 2);
        assertTrue(TestG1.eq(h.J, v.J), "adopted J");
        for (uint256 i; i < 2; ++i) {
            assertTrue(TestG1.eq(h.players[i].pk, TestG1.mulG(_handSk(h.players[i].seat))), "adopted key");
        }
        assertEq(_nh().handId, 0, "the preparation ended");
        _fulfilCurrent();
        assertEq(_peekHole(0, 0), _c("7h"));
        assertEq(_peekHole(0, 1), _c("7d"));
        assertEq(_peekHole(1, 0), _c("8s"));
        assertEq(_peekHole(1, 1), _c("8c"));
        _finishHand();
        assertEq(_board()[0], _c("Ah"), "board of the prepared deck");
        assertEq(_board()[4], _c("Th"));
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N2

    /// N2: three seats; keys and round 0 prepared: hand 2 starts in `Shuffle[1]` with the
    ///     prepared commitment and a deadline armed by `startHand`; rounds 1 and 2 as usual.
    function test_N2_preparedRoundsContinueInTheHand() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _prepKeys();
        _prepRound(0);
        assertEq(_nh().round, 1);
        assertEq(_nh().deckChain, keccak256(prepDeckB));
        _finishHand();

        vm.warp(block.timestamp + 1000);
        _startHand();
        HandView memory h = _hv();
        _assertState(HandState.Shuffle);
        assertEq(h.shuffleRound, 1);
        assertEq(h.deckChain, keccak256(prepDeckB), "prepared chain");
        assertEq(h.deadline, block.timestamp + _tv().params.timeouts.shuffleRound, "armed by startHand");
        assertEq(_openSeats(), uint16(1 << 1), "roster 1 owes round 1");
        _checkInvariants();

        _shuffle(_deal3("5c5d", "6c6d", "7c7s", "2h3h4h9sTs")); // rounds 1 and 2 from the prepared chain
        _assertState(HandState.DealHole);
        _fulfilCurrent();
        assertEq(_peekHole(1, 0), _c("6c"));
        _finishHand();
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N3

    /// N3: some keys prepared, others not: hand 2 starts in `KeyGen` with obligations only for
    ///     the missing keys; at the timeout only those seats are offenders.
    function test_N3_partialKeysLeaveOnlyMissingObligations() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _prepKey(0);
        _prepKey(2);
        _finishHand();
        _startHand();
        _assertState(HandState.KeyGen);
        assertEq(_openSeats(), uint16(1 << 1), "only seat 1 owes a key");
        Point memory pk0 = TestG1.mulG(_handSk(0));
        KeyProof memory none;
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.AlreadyFulfilled.selector);
        core.submitKey(tid, _plainKeys(pk0, none));
        _checkInvariants();

        uint256 snap = vm.snapshotState();
        _timeout();
        _assertState(HandState.Idle);
        assertEq(_seatView(1).strikes, 1, "the missing key is the offence");
        assertEq(_seatView(0).strikes, 0);
        assertEq(_seatView(2).strikes, 0);
        _checkInvariants();
        vm.revertToState(snap);

        _submitKey(1);
        _assertState(HandState.Shuffle);
        _assertKeys();
        _shuffle(_deal3("5c5d", "6c6d", "7c7s", "2h3h4h9sTs"));
        _fulfilCurrent();
        assertEq(_peekHole(2, 1), _c("7s"));
        _finishHand();
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N4

    /// N4: the participant set of hand 2 differs (a seat leaves): the preparation is discarded,
    ///     hand 2 starts with `KeyGen` and no prepared key is a key of the hand.
    function test_N4_otherParticipantsDiscard() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _prepKeys();
        _prepShuffle(_deal3("5c5d", "6c6d", "7c7s", "2h3h4h9sTs"));
        vm.prank(seated[tid][2].op);
        core.leaveTable(tid); // leaves after this hand
        _finishHand();
        assertEq(uint8(_seatView(2).status), uint8(SeatStatus.Empty));
        assertFalse(_nh().fingerprintMatches, "seat 2 is gone");
        _startHand();
        _assertState(HandState.KeyGen);
        HandView memory h = _hv();
        assertEq(h.n, 2);
        assertEq(_openSeats(), uint16(3), "every key owed");
        for (uint256 i; i < 2; ++i) {
            Point memory prepared = TestG1.mulG(_skAt(h.players[i].seat, 2));
            assertFalse(TestG1.eq(h.players[i].pk, prepared), "no prepared key adopted");
        }
        assertEq(h.deckChain, D0);
        _checkInvariants();
        _submitKeys();
        _shuffle(_defaultDeal());
        _fulfilCurrent();
        _finishHand();
        _checkInvariants();
    }

    /// N4: a seat sits out for the next hand: discarded.
    function test_prepSitOutDiscards() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _prepKeys();
        vm.prank(seated[tid][1].op);
        core.sitOut(tid);
        _finishHand();
        _startHand();
        _assertState(HandState.KeyGen);
        assertEq(_hv().n, 2);
        assertEq(_openSeats(), uint16((1 << 0) | (1 << 2)));
        _checkInvariants();
    }

    /// N4: a new player joins while hand 1 is played; the next roster grows: discarded.
    function test_prepNewSeatDiscards() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _prepKeys();
        _prepShuffle(_deal2("7h7d", "8s8c", "AhKhQhJhTh"));
        _join(_player("carol"), 2, 500);
        // carol is not a participant of hand 1: no preparation call is hers.
        Point memory pk = TestG1.mulG(7);
        _syncFp();
        vm.prank(seated[tid][2].op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, _noProof()));
        _finishHand();
        _startHand();
        HandView memory h = _hv();
        if (h.n == 3) {
            _assertState(HandState.KeyGen);
            assertEq(_openSeats(), uint16(7));
        } else {
            // carol waits for the big blind (section 5 rule 2): same participants, adopted.
            _assertState(HandState.DealHole);
        }
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N5

    /// N5: same seats, but seat 1 changed hands after the keys were prepared: discarded at
    ///     `startHand`.
    function test_N5_newOccupantDiscards() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _prepKeys();
        _prepShuffle(_deal2("7h7d", "8s8c", "AhKhQhJhTh"));
        _finishHand();
        vm.prank(seated[tid][1].op);
        core.leaveTable(tid);
        _join(_player("carol"), 1, 500);
        assertFalse(_nh().fingerprintMatches);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.n, 2, "same seats");
        _assertState(HandState.KeyGen);
        assertEq(_openSeats(), uint16(3), "every key owed");
        _checkInvariants();
    }

    /// N5: the same owner leaves and takes its seat again: the fingerprint (seat, owner) is
    ///     unchanged and the prepared keys, its own, are adopted (there is no seat key).
    function test_prepSameOwnerRejoinsKeeps() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _prepKeys();
        _finishHand();
        Player memory bob = seated[tid][1];
        vm.prank(bob.op);
        core.leaveTable(tid);
        _join(bob, 1, 500);
        assertTrue(_nh().fingerprintMatches, "same occupants");
        _startHand();
        _assertState(HandState.Shuffle);
        assertEq(_hv().shuffleRound, 0, "both keys adopted");
        _checkInvariants();
    }

    /// N5: after the participants changed, a shuffle submission is rejected and the next key
    ///     opens the preparation again from nothing; a preparation redone by the new occupants
    ///     is adopted.
    function test_prepChangedParticipantsReopen() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _prepKeys();
        bytes32 before = _fp();
        _finishHand();
        vm.prank(seated[tid][1].op);
        core.leaveTable(tid);
        _join(_player("carol"), 1, 500);

        // A key made for the former participants (its client read the table before the change) is
        // rejected rather than accepted into a reopened preparation.
        Point memory stale = TestG1.mulG(_skAt(0, 2));
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.submitNextKey(tid, 2, before, _plainKeys(stale, _noProof()));
        assertEq(_nh().keyMask, 3, "the old preparation is unchanged");

        Point[104] memory zero;
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitNextShuffle(tid, 2, zero, zero, "");

        _prepKey(1); // carol
        NextHandView memory v = _nh();
        assertEq(v.keyMask, uint16(1 << 1), "reopened: only carol's key");
        assertTrue(v.fingerprintMatches);
        _prepKey(0);
        _prepShuffle(_deal2("7h7d", "8s8c", "AhKhQhJhTh"));
        _startHand();
        _assertState(HandState.DealHole);
        _fulfilCurrent();
        assertEq(_peekHole(1, 0), _c("8s"), "carol's cards");
        _finishHand();
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N6

    /// N6: calls outside the window or by non-participants are rejected.
    function test_N6_windowAndCallerRejected() public {
        _headsUp(0, 500, 1, 500);
        Point memory pk = TestG1.mulG(_skAt(0, 1));
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // no hand yet
        core.submitNextKey(tid, 1, fp, _plainKeys(pk, _noProof()));

        _startHand();
        pk = TestG1.mulG(_skAt(0, 2));
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // KeyGen of hand 1
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, _noProof()));
        _submitKeys();
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // Shuffle
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, _noProof()));
        _shuffle(_defaultDeal());
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // DealHole
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, _noProof()));
        _fulfilCurrent();
        _assertState(HandState.Bet);

        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.StaleAction.selector); // not the next hand
        core.submitNextKey(tid, 3, fp, _plainKeys(pk, _noProof()));
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.submitNextKey(tid, 1, fp, _plainKeys(pk, _noProof()));
        _syncFp();
        vm.prank(stranger);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, _noProof()));

        _prepKey(0);
        Point memory again = TestG1.mulG(5);
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.AlreadyFulfilled.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(again, _noProof()));
        _checkInvariants();
    }

    /// N6: bad keys: off-curve, identity, duplicate, `J_next = O` (each duplicate or cancelling
    ///     key with a valid proof of its own secret).
    function test_prepBadKeysRejected() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        Point memory k11 = TestG1.mulG(11);
        Point memory minus = TestG1.neg(k11);
        Point memory o = TestG1.O();
        KeyProof memory p0 = _keyProof(Ctx.DOMAIN_HAND, 2, 0, 11);
        KeyProof memory dup1 = _keyProof(Ctx.DOMAIN_HAND, 2, 1, 11);
        KeyProof memory neg1 = _keyProof(Ctx.DOMAIN_HAND, 2, 1, R - 11);
        _syncFp();
        vm.startPrank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(Point(0, 1, 0, 2), p0)); // off the curve
        vm.expectRevert(ITrustPoker.IdentityKey.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(o, p0));
        core.submitNextKey(tid, 2, fp, _plainKeys(k11, p0));
        vm.stopPrank();
        _syncFp();
        vm.startPrank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.DuplicateKey.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(k11, dup1));
        vm.expectRevert(ITrustPoker.IdentityJointKey.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(minus, neg1));
        vm.stopPrank();
        _checkInvariants();
    }

    /// N6: a key proof with the context of another hand, or of another seat, is rejected: the
    ///     core checks the proof against the context of hand `h+1` and the caller's seat.
    function test_prepKeyProofOfAnotherHandRejected() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        uint256 sk = _skAt(0, 2);
        Point memory pk = TestG1.mulG(sk);
        KeyProof memory hand1 = _keyProof(Ctx.DOMAIN_HAND, 1, 0, sk); // the same key, hand 1's context
        KeyProof memory seat1 = _keyProof(Ctx.DOMAIN_HAND, 2, 1, sk); // seat 1's context
        KeyProof memory hand2 = _keyProof(Ctx.DOMAIN_HAND, 2, 0, sk);
        _syncFp();
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, hand1));
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, seat1));
        vm.prank(seated[tid][0].op);
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, hand2));
        assertEq(_nh().keyMask, 1);
    }

    /// N6: shuffle rounds before every key, out of turn, of the wrong kind, with an input deck
    ///     that does not hash to the preparation's chain, for another hand.
    function test_prepBadRoundsRejected() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        Point[104] memory zero;
        _prepKey(0);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // keys missing
        core.submitNextShuffle(tid, 2, zero, zero, "");
        _prepKey(1);
        _prepKey(2);

        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.NotYourTurn.selector);
        core.submitNextShuffle(tid, 2, zero, zero, "");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // round 0 is not the last
        core.submitNextShuffleLast(tid, 2, zero, zero, "");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector); // input is not deck_0
        core.submitNextShuffle(tid, 2, zero, zero, "");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.submitNextShuffle(tid, 3, zero, zero, "");

        _prepRound(0);
        _prepRound(1);
        vm.prank(seated[tid][2].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // the last round needs the last call
        core.submitNextShuffle(tid, 2, zero, zero, "");
        _prepShuffle(_deal3("5c5d", "6c6d", "7c7s", "2h3h4h9sTs"));
        vm.prank(seated[tid][2].op);
        vm.expectRevert(ITrustPoker.WrongState.selector); // already final
        core.submitNextShuffleLast(tid, 2, zero, zero, "");
        _checkInvariants();
    }

    /// N6: a prepared round is checked with `J_next`, the preparation's chain (deck_0 for round 0)
    ///     and the context of hand `h+1`, never with the values of the current hand.
    function test_prepRoundsBoundToThePreparation() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        Point memory j1 = _hv().J;
        bytes32 chain1 = _hv().deckChain;
        _prepKeys();
        Point memory jNext = _nh().J;
        (Point[104] memory d0,) = _initialDeck();
        bytes32 ctxNext = _ctx(Ctx.DOMAIN_SHUFFLE, 2, 0);
        // A proof under hand 1's J.
        (Point[104] memory out1, bytes memory p1) = shuffleProver.prove(ctxNext, j1, d0, _rotation(0), "a");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitNextShuffle(tid, 2, d0, out1, p1);
        // A proof with hand 1's context.
        (Point[104] memory out2, bytes memory p2) =
            shuffleProver.prove(_ctx(Ctx.DOMAIN_SHUFFLE, 1, 0), jNext, d0, _rotation(0), "b");
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitNextShuffle(tid, 2, d0, out2, p2);
        // Hand 1's final deck as the input of the preparation's round 0.
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.CommitmentMismatch.selector);
        core.submitNextShuffle(tid, 2, _chain(), out2, p2);
        // The right statement.
        (Point[104] memory out3, bytes memory p3) = shuffleProver.prove(ctxNext, jNext, d0, _rotation(0), "c");
        vm.prank(seated[tid][0].op);
        core.submitNextShuffle(tid, 2, d0, out3, p3);
        assertEq(_nh().deckChain, keccak256(abi.encode(out3)));
        assertEq(_hv().deckChain, chain1, "hand 1's chain untouched");
    }

    // ------------------------------------------------------------------ N7

    /// N7: a participant never submits its prepared round: after adoption it is its ordinary
    ///     round; at the timeout the hand is cancelled and it pays `P_pre` (as F2).
    function test_N7_missedPreparedRoundIsOrdinaryOffence() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _prepKeys();
        _prepRound(0); // roster 1 never shuffles
        _finishHand();
        uint128[3] memory stacks = [_stack(0), _stack(1), _stack(2)];
        _startHand();
        _assertState(HandState.Shuffle);
        assertEq(_hv().shuffleRound, 1);
        _timeout();
        _assertState(HandState.Idle);
        assertEq(_seatView(1).strikes, 1, "the silent shuffler is the offender");
        assertEq(_seatView(1).bond, 90, "P_pre");
        assertEq(_seatView(0).bond, 100);
        assertEq(_seatView(2).bond, 100);
        assertEq(_stack(0), stacks[0] + 5, "blinds back, and half of P_pre");
        assertEq(_stack(2), stacks[2] + 5, "blinds back, and half of P_pre");
        assertEq(uint8(_seatView(1).status), uint8(SeatStatus.SittingOut));
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N9

    /// N9: resilient table, three seats: prepared keys with escrows are adopted; a seat fails on
    ///     the flop of hand 2: its shares are recovered with the adopted escrows (as V1).
    function test_N9_adoptedEscrowsRecover() public {
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _prepKeys();
        assertTrue(_nh().resilient, "a resilient preparation");
        _prepShuffle(_deal3("AsKd", "QhQc", "5c6c", "2c7d9hJs3d"));
        _finishHand();
        _startHand();
        HandView memory h = _hv();
        assertEq(h.handId, 2);
        _assertState(HandState.DealHole);
        assertTrue(h.resilient);
        for (uint256 i; i < 3; ++i) {
            KeyEscrow memory e = _escrowFor(i);
            assertEq(
                h.players[i].escrowHash, keccak256(abi.encode(h.players[i].bpk, e.A, e.ct)), "adopted escrow"
            );
        }
        _fulfilCurrent();
        while (_state() == HandState.Bet) {
            HandView memory b = _hv();
            Action a = b.players[b.toAct].streetAmount == b.currentBet ? Action.Check : Action.Call;
            _act(b.players[b.toAct].seat, a, 0);
        }
        _assertState(HandState.Reveal);
        _passDesignationBlock();
        uint8 des = _hv().designatedSeat;
        uint8 f = des == 0 ? 1 : 0;
        _fulfilAllBut(f);
        _timeout(); // f misses its flop shares
        h = _hv();
        assertEq(h.recoveredSeat, f);
        assertEq(h.deckGen, 0);
        _fulfilAll(); // recovery shares with the adopted escrows
        _assertState(HandState.Bet);
        assertEq(_board()[0], _c("2c"), "the flop of the prepared deck");
        assertEq(_board()[2], _c("9h"));
        _finishHand();
        assertEq(_board()[4], _c("3d"));
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N10

    /// @notice Stacks, bonds, strikes and statuses of seats 0..2 and the treasury's balance.
    function _outcome() internal view returns (bytes32) {
        bytes memory o;
        for (uint8 s; s < 3; ++s) {
            SeatView memory v = _seatView(s);
            o = abi.encode(o, v.stack, v.bond, v.strikes, v.status);
        }
        return keccak256(abi.encode(o, bank.balanceOf(treasury), _state()));
    }

    /// N10: a preparation exists while hand 1 ends by a timeout fold: hand 1 settles exactly as
    ///      without it; the preparation is then adopted.
    function test_prepHandEndsByTimeout() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        uint256 snap = vm.snapshotState();
        _timeoutFold();
        bytes32 without = _outcome();
        vm.revertToState(snap);

        _prepKeys();
        _prepShuffle(_deal2("7h7d", "8s8c", "AhKhQhJhTh"));
        uint8 folder = _timeoutFold();
        assertEq(_outcome(), without, "hand 1 ends exactly as without the preparation");
        assertEq(_stack(folder), 495, "the small blind lost");
        _checkInvariants();
        vm.prank(seated[tid][folder].op);
        core.sitIn(tid); // timed out: sits out until it sits in again
        _startHand();
        _assertState(HandState.DealHole);
        _checkInvariants();
    }

    function _timeoutFold() internal returns (uint8 folder) {
        folder = _toActSeat();
        _timeout(); // the small blind folds automatically
        _assertState(HandState.Settle);
        _settle();
        _assertState(HandState.Idle);
    }

    /// N10: a preparation exists while hand 1 has a community failure in `Reveal` (the offender
    ///      folds, the others go on with a new deck): hand 1 ends exactly as without it; the
    ///      offender sits out, so hand 2 has other participants and the preparation is discarded.
    function test_N10_voidedHandWithPreparation() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _three();
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        uint256 snap = vm.snapshotState();
        _failInReveal();
        bytes32 without = _outcome();
        vm.revertToState(snap);

        _prepKeys();
        _prepRound(0);
        _failInReveal();
        assertEq(_outcome(), without, "hand 1 ends exactly as without the preparation");
        _checkInvariants();
        _startHand();
        _assertState(HandState.KeyGen);
        assertEq(_hv().n, 2);
        _checkInvariants();
    }

    function _failInReveal() internal {
        while (_state() == HandState.Bet) {
            HandView memory h = _hv();
            Action act = h.players[h.toAct].streetAmount == h.currentBet ? Action.Check : Action.Call;
            _act(h.players[h.toAct].seat, act, 0);
        }
        _assertState(HandState.Reveal);
        _fulfilAllBut(2);
        _timeout(); // seat 2 misses the flop: it folds, the others go on with a new deck
        _assertState(HandState.Redeal);
        _finishHand();
    }

    // ------------------------------------------------------------------ N12

    /// N12: a preparation opened more than 10,000 blocks before `startHand` is discarded (the
    ///      table waited; the hand's events would start far back).
    function test_N12_oldPreparationDiscarded() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _prepKeys();
        _prepShuffle(_deal2("7h7d", "8s8c", "AhKhQhJhTh"));
        uint256 opened = _nh().startBlock;
        _finishHand();
        uint256 snap = vm.snapshotState();
        vm.roll(opened + 10_000);
        _startHand();
        _assertState(HandState.DealHole); // exactly at the limit: adopted
        vm.revertToState(snap);
        vm.roll(opened + 10_001);
        _startHand();
        _assertState(HandState.KeyGen);
        assertEq(_openSeats(), uint16(3), "every key owed");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ N11

    /// N11: after `startHand(h+1)` preparation calls for `h+1` are rejected; the preparation of
    ///      `h+2` opens only once `h+1` is past its deal.
    function test_N11_oldPreparationClosedByStartHand() public {
        _headsUp(0, 500, 1, 500);
        _dealHand(_defaultDeal());
        _prepKey(0);
        _finishHand();
        _startHand();
        _assertState(HandState.KeyGen);
        assertEq(_nh().handId, 0, "ended by startHand");
        Point memory pk = TestG1.mulG(_skAt(1, 2));
        _syncFp();
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.StaleAction.selector);
        core.submitNextKey(tid, 2, fp, _plainKeys(pk, _noProof()));
        pk = TestG1.mulG(_skAt(1, 3));
        _syncFp();
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitNextKey(tid, 3, fp, _plainKeys(pk, _noProof()));
        _submitKey(1); // seat 0's key was prepared and adopted
        _assertState(HandState.Shuffle);
        _assertKeys();
        _shuffle(_defaultDeal());
        _fulfilCurrent();
        _prepKey(1);
        assertEq(_nh().handId, 3);
        assertEq(_nh().keyMask, 2);
        _checkInvariants();
    }
}
