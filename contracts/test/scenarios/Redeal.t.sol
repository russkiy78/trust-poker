// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {SigmaProver} from "../utils/SigmaProver.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {D0} from "../../src/core/Types.sol";
import {
    Point,
    HandState,
    Street,
    Action,
    HandView,
    TableParams,
    ShareBatch,
    Obligation,
    ObligationKind,
    RedealStep,
    RedealView,
    ReencProof,
    BlindProof,
    DleqProof
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.10: the new deck after a community failure (section 9): its
///         shuffle rounds with the holders' hole re-encryptions, the exclusion passes, failures
///         inside it, and rejected submissions.
contract RedealScenarios is TableHarness {
    /// @notice Strict tables: every community failure starts a new deck (section 15.10).
    function setUp() public override {
        super.setUp();
        strictTables = true;
    }

    // ------------------------------------------------------------------ helpers

    /// @notice Name prefix of the players of the next table: a player sits at one table only.
    string internal prefix = "p";

    /// @notice Table with `n` players at seats 0 .. n−1, `stacks[s]` each (SB 5, BB 10).
    function _tableOf(uint256 n, uint128[9] memory stacks) internal {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        p.maxSeats = 9;
        _createTable(p);
        for (uint8 s; s < n; ++s) {
            _join(_player(string.concat(prefix, vm.toString(uint256(s)))), s, stacks[s]);
        }
    }

    function _table(uint256 n) internal {
        _tableOf(n, [uint128(500), 500, 500, 500, 500, 500, 500, 500, 500]);
    }

    /// @notice Hole cards of roster index i (for up to nine players) and `board`.
    function _deal(uint256 n, string memory board) internal pure returns (Deal memory d) {
        string[9] memory holes = ["AsKd", "QhQc", "5c6c", "8d8h", "Th9s", "2d2s", "4c4h", "KhKs", "AhJd"];
        d.holes = new string[](n);
        for (uint256 i; i < n; ++i) {
            d.holes[i] = holes[i];
        }
        d.board = board;
    }

    function _eq(Point memory a, Point memory b) internal pure returns (bool) {
        return keccak256(abi.encode(a)) == keccak256(abi.encode(b));
    }

    /// @notice The obligations are exactly one: `seat`'s, of `kind`.
    function _assertOnly(uint8 seat, ObligationKind kind) internal view {
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, 1, "one obligation");
        assertEq(obs[0].seat, seat, "obliged seat");
        assertEq(uint8(obs[0].kind), uint8(kind), "obligation kind");
    }

    /// @notice Every holder owes `kind` for the candidates `mask`.
    function _assertExclusion(ObligationKind kind, uint64 mask) internal view {
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, _holders().length, "one obligation per holder");
        for (uint256 k; k < obs.length; ++k) {
            assertEq(uint8(obs[k].kind), uint8(kind), "exclusion step");
            assertEq(obs[k].cardMask, mask, "candidates owed");
        }
    }

    /// @notice A seat misses the current street (both phases of the others done): community failure.
    function _miss(uint8 seat) internal {
        _fulfilAllBut(seat);
        _timeout();
    }

    /// @notice A shuffle round of the new deck with a real proof under `J`, not yet submitted.
    struct RoundTx {
        uint8 seat;
        Point[104] input;
        Point[104] out;
        bytes proof;
    }

    function _roundTx(uint8 r, Point memory J) internal view returns (RoundTx memory t) {
        HandView memory h = _hv();
        t.seat = h.players[_holders()[r]].seat;
        t.input = _chain();
        (t.out, t.proof) = shuffleProver.prove(
            _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, t.seat), J, t.input, _rotation(11), keccak256("round")
        );
    }

    /// @notice `submitRedeal` by `op` with the round `t` must revert with `err`.
    function _roundReverts(address op, RoundTx memory t, bytes4 err) internal {
        vm.prank(op);
        vm.expectRevert(err);
        core.submitRedeal(tid, t.input, t.out, t.proof);
    }

    /// @notice `submitReencrypt` by `op` for the statement `s` (a consistent proof for that
    ///         statement) must revert with `err`.
    function _reencReverts(address op, SigmaProver.Reenc memory s, bytes4 err) internal {
        (Point[2] memory H1, Point[2] memory H2, ReencProof memory p) =
            SigmaProver.proveReencrypt(s, 11, 12, 13);
        vm.prank(op);
        vm.expectRevert(err);
        core.submitReencrypt(tid, H1, H2, p);
    }

    /// @notice Every obligation is `kind`, one per seat of `seats`, none fulfilled.
    function _assertAll(ObligationKind kind, uint8[] memory seats) internal view {
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, seats.length, "one obligation per seat");
        for (uint256 k; k < obs.length; ++k) {
            assertEq(obs[k].seat, seats[k], "obliged seat");
            assertEq(uint8(obs[k].kind), uint8(kind), "obligation kind");
            assertFalse(obs[k].fulfilled, "open");
        }
    }

    function _seats3(uint8 a, uint8 b, uint8 c) internal pure returns (uint8[] memory s) {
        s = new uint8[](3);
        (s[0], s[1], s[2]) = (a, b, c);
    }

    function _seats2(uint8 a, uint8 b) internal pure returns (uint8[] memory s) {
        s = new uint8[](2);
        (s[0], s[1]) = (a, b);
    }

    function _blindsReverts(address op, uint8[] memory cands, BlindData memory b, bytes4 err) internal {
        (Point[] memory B1, Point[] memory B2, BlindProof memory p) =
            SigmaProver.proveBlinds(b.D1, b.D2, b.a, b.u);
        vm.prank(op);
        vm.expectRevert(err);
        core.submitBlinds(tid, cands, B1, B2, p);
    }

    function _openingsReverts(
        address op,
        uint8[] memory cands,
        Point[] memory e,
        DleqProof memory p,
        bytes4 err
    ) internal {
        vm.prank(op);
        vm.expectRevert(err);
        core.submitOpenings(tid, cands, e, p);
    }

    function _op(uint8 seat) internal view returns (address) {
        return seated[tid][seat].op;
    }

    /// @notice No hole card of the hand has been revealed.
    function _assertHolesHidden() internal view {
        uint256 n = _hv().n;
        for (uint256 idx; idx < 2 * n; ++idx) {
            (,,,, uint8 id) = core.card(tid, uint8(idx));
            assertEq(id, 0, "a hole card was revealed");
        }
    }

    // ------------------------------------------------------------------ scenarios

    /// R1 (n = 3): an active player misses its flop shares: it folds and pays P_mid; the other two
    ///    make a new deck (the re-encryption step, two shuffle rounds, one exclusion pass); the
    ///    flop comes from it, betting goes on, and the first deck's hole cards decide the showdown.
    function test_R1_activeMissesFlopNewDeck() public {
        _table(3);
        _dealHand(_deal(3, "2c7d9hJs3d"));
        _checkDown();
        _assertState(HandState.Reveal);
        _miss(0);
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertTrue(h.players[0].folded && h.players[0].penalized, "the offender folds, penalized");
        assertFalse(h.players[0].holder, "the offender holds no share of the new deck");
        assertTrue(h.players[1].holder && h.players[2].holder);
        assertEq(h.deckGen, 1);
        assertEq(h.deckChain, D0, "the new deck's chain starts at deck_0");
        assertTrue(_eq(h.J, TestG1.add(h.players[1].pk, h.players[2].pk)), "J of the holders");
        assertEq(_seatView(0).bond, 50, "P_mid");
        // Re-encryption step: both holders at once, in any order.
        assertEq(uint8(h.redealStep), uint8(RedealStep.Reencrypt));
        _assertAll(ObligationKind.Reencrypt, _seats2(1, 2));
        _submitReencrypt(2);
        RedealView memory v = core.redealView(tid);
        assertTrue(_eq(v.holeH1[0], TestG1.O()), "seat 1 not re-encrypted yet");
        assertFalse(_eq(v.holeH1[2], TestG1.O()), "seat 2 re-encrypted");
        assertEq(uint8(_hv().redealStep), uint8(RedealStep.Reencrypt), "the step waits for every holder");
        _submitReencrypt(1);
        // Shuffle step: seat 1's round, then seat 2's.
        h = _hv();
        assertEq(uint8(h.redealStep), uint8(RedealStep.Shuffle));
        assertEq(h.redealRound, 0);
        _assertOnly(1, ObligationKind.RedealShuffle);
        _resetChain();
        _redealRound(0, _rotation(11));
        assertEq(_hv().redealRound, 1);
        _assertOnly(2, ObligationKind.RedealShuffle);
        _setRedealTop("4d7h8sKcAh");
        _redealRound(1, _permFor(chainOrder, _redealOrder()));
        // One pass: the five board cards are needed, five candidates tested.
        h = _hv();
        assertEq(uint8(h.redealStep), uint8(RedealStep.Blind));
        assertEq(h.passStart, 0);
        assertEq(h.passEnd, 5);
        v = core.redealView(tid);
        assertEq(v.candC1.length, 5 + 2 * 2, "K = 5 + 2m candidates");
        assertEq(v.targets, 4, "the two holders' hole cards");
        assertEq(v.holeH1.length, 4);
        _assertExclusion(ObligationKind.Blind, 0x1f);
        _blind(1, 0x1f);
        assertEq(uint8(_hv().redealStep), uint8(RedealStep.Blind), "the open step waits for every holder");
        _blind(2, 0x1f);
        assertEq(uint8(_hv().redealStep), uint8(RedealStep.Open));
        _assertExclusion(ObligationKind.Open, 0x1f);
        _open(1, 0x1f);
        _open(2, 0x1f);
        _assertState(HandState.Reveal);
        h = _hv();
        assertEq(uint8(h.street), uint8(Street.Flop), "the flop, from the new deck");
        assertEq(uint8(h.redealStep), uint8(RedealStep.None));
        _assertHolesHidden();
        _fulfilAll();
        assertEq(_board()[0], _c("4d"));
        assertEq(_board()[1], _c("7h"));
        assertEq(_board()[2], _c("8s"));
        _act(1, Action.RaiseTo, 20); // betting goes on
        _act(2, Action.Call, 0);
        _fulfilAll(); // turn
        _checkDownAndReveal(); // river
        _checkDownAndReveal(); // showdown
        _fulfilAll();
        _settle();
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 470 + 25, "half of P_mid");
        assertEq(_stack(2), 470 + 70 + 25, "the first deck's 5c6c makes the straight on the new board");
        _checkInvariants();
    }

    /// R2 (n = 3): the new deck's first candidates are a holder's hole card and a card on the
    ///    board: the first pass burns both unopened, a second pass tests the next two; the board
    ///    repeats no card, shows no holder's hole card, and no hole card is revealed.
    function test_R2_candidatesOnTargetsBurned() public {
        _table(3);
        _dealHand(_deal(3, "2c7d9hJs3d"));
        _checkDown();
        _fulfilAll(); // flop 2c 7d 9h
        _checkDown();
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        _miss(0);
        _assertState(HandState.Redeal);
        _setRedealTop("Qh2cJs3d"); // Qh: seat 1's hole card; 2c: on the board
        _reencryptAll();
        _redealRounds();
        RedealView memory v = core.redealView(tid);
        assertEq(v.targets, 4 + 3, "the holders' hole cards and the flop");
        assertEq(v.passStart, 0);
        assertEq(v.passEnd, 2, "turn and river needed");
        _blind(1, 0x3);
        _blind(2, 0x3);
        _open(1, 0x3);
        (uint8[] memory cands, Point[] memory e, DleqProof memory p) = _openData(2, 0x3);
        uint64 handId = _hv().handId;
        vm.expectEmit(address(core));
        emit ITrustPoker.PassTested(tid, handId, 0, 2, 0);
        vm.prank(_op(2));
        core.submitOpenings(tid, cands, e, p);
        _drainLogs();
        HandView memory h = _hv();
        _assertState(HandState.Redeal);
        assertEq(uint8(h.redealStep), uint8(RedealStep.Blind), "a second pass");
        assertEq(h.passStart, 2);
        assertEq(h.passEnd, 4);
        assertEq(h.cleanMask, 0, "both burned");
        _assertExclusion(ObligationKind.Blind, 0xc);
        _exclude();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        _assertHolesHidden();
        _fulfilAll();
        assertEq(_board()[3], _c("Js"), "the first clean candidate");
        _checkDownAndReveal();
        assertEq(_board()[4], _c("3d"));
        assertEq(_board()[0], _c("2c"), "the flop stays");
        _assertHolesHidden();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        assertEq(_stack(1), 490 + 30 + 25, "the queens win");
        assertEq(_stack(2), 490 + 25);
        assertEq(_stack(0), 490);
        _checkInvariants();
    }

    /// R3 (n = 4): a shuffler misses its round of the new deck: it folds and pays P_mid, and a new
    ///    deck is made among the two left; when one of those misses its round, the last player wins.
    function test_R3_shufflerMissesRedealRound() public {
        _table(4);
        _dealHand(_deal(4, "2c7d9hJs3d"));
        _checkDown();
        _miss(0); // generation 1 among seats 1, 2, 3
        assertEq(_hv().deckGen, 1);
        _reencryptAll();
        _resetChain();
        _redealRound(0, _rotation(11)); // seat 1's round
        _assertOnly(2, ObligationKind.RedealShuffle);
        _timeout(); // seat 2 misses its round
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2, "a new deck among the two left");
        assertTrue(h.players[2].folded && h.players[2].penalized);
        assertFalse(h.players[2].holder);
        assertEq(uint8(h.redealStep), uint8(RedealStep.Reencrypt), "from the re-encryption");
        assertEq(h.deckChain, D0);
        assertTrue(_eq(h.J, TestG1.add(h.players[1].pk, h.players[3].pk)), "J of the holders left");
        assertEq(_seatView(2).bond, 50, "P_mid");
        _reencryptAll();
        assertEq(_hv().redealRound, 0, "from the first round");
        _resetChain();
        _redealRound(0, _rotation(12)); // seat 1's round
        _assertOnly(3, ObligationKind.RedealShuffle);
        _timeout(); // seat 3 misses its round: seat 1 is left
        _assertState(HandState.Settle);
        _settle();
        assertEq(_stack(1), 490 + 40 + 150, "the pot and the three penalties");
        assertEq(_stack(0), 490);
        assertEq(_stack(2), 490);
        assertEq(_stack(3), 490);
        _checkInvariants();
    }

    /// R4 (n = 4): a holder misses its blinds: it folds and pays P_mid, a new deck among the two
    ///    left; there a holder misses its openings: the last player wins.
    function test_R4_holderMissesBlindsOrOpenings() public {
        _table(4);
        _dealHand(_deal(4, "2c7d9hJs3d"));
        _checkDown();
        _miss(0); // generation 1 among seats 1, 2, 3
        _reencryptAll();
        _redealRounds();
        _excludeBut(2); // seats 1 and 3 blind, seat 2 does not
        assertEq(uint8(_hv().redealStep), uint8(RedealStep.Blind));
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2);
        assertTrue(h.players[2].folded && h.players[2].penalized);
        assertEq(uint8(h.redealStep), uint8(RedealStep.Reencrypt));
        _reencryptAll();
        _redealRounds();
        _blind(1, 0x1f);
        _blind(3, 0x1f);
        _open(1, 0x1f);
        Obligation[] memory obs = core.obligations(tid);
        assertEq(obs.length, 2);
        assertTrue(obs[0].seat == 1 && obs[0].fulfilled, "seat 1 opened");
        assertTrue(
            obs[1].seat == 3 && !obs[1].fulfilled && obs[1].cardMask == 0x1f, "seat 3 owes its openings"
        );
        _timeout(); // seat 3 misses its openings: seat 1 is left
        _assertState(HandState.Settle);
        assertTrue(_hv().players[3].penalized);
        _settle();
        assertEq(_stack(1), 490 + 40 + 150);
        assertEq(_stack(0), 490);
        assertEq(_stack(2), 490);
        assertEq(_stack(3), 490);
        _checkInvariants();
    }

    /// R5 (n = 4): a second community failure after a new deck: generation 2 among the two left,
    ///    under their keys' sum; the flop of generation 1 stays and the hand completes.
    function test_R5_secondFailureSecondGeneration() public {
        _table(4);
        _dealHand(_deal(4, "2c7d9hJs3d"));
        _checkDown();
        _miss(0); // generation 1 among seats 1, 2, 3
        _setRedealTop("2c7d9hJs3d");
        _redeal();
        _fulfilAll(); // the flop of generation 1
        assertEq(_board()[0], _c("2c"));
        _checkDown();
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        _miss(2); // seat 2 misses the turn
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2);
        assertTrue(h.players[2].folded && h.players[2].penalized);
        assertTrue(h.players[1].holder && h.players[3].holder);
        assertFalse(h.players[0].holder || h.players[2].holder);
        assertTrue(_eq(h.J, TestG1.add(h.players[1].pk, h.players[3].pk)), "J of the two left");
        _setRedealTop("Js3d");
        _redeal();
        _assertState(HandState.Reveal);
        _fulfilAll();
        assertEq(_board()[3], _c("Js"), "the turn from generation 2");
        assertEq(_board()[0], _c("2c"), "the flop stays");
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        assertEq(_stack(1), 490 + 40 + 50, "the queens win, and half of both penalties");
        assertEq(_stack(3), 490 + 50);
        assertEq(_stack(0), 490);
        assertEq(_stack(2), 490);
        _checkInvariants();
    }

    /// R6 (n = 6): after a new deck a holder folds (its fold carries releases for the new deck's
    ///    unrevealed cards), another times out facing a bet (it owes its release in the next phase
    ///    A).
    function test_R6_foldsAfterNewDeck() public {
        _table(6);
        _dealHand(_deal(6, "2c7d9hJs3d"));
        _act(3, Action.Fold, 0); // before the failure, released
        _checkDown();
        _miss(0); // generation 1 among seats 1, 2, 4, 5
        HandView memory h = _hv();
        assertTrue(h.players[3].holder, "a seat folded before the failure holds the new deck");
        _setRedealTop("4d7h8sKcAh");
        _redeal();
        _fulfilAll(); // flop, with seat 3's release
        _act(1, Action.RaiseTo, 20);
        _actReverts(_op(2), ITrustPoker.BadCardSet.selector, Action.Fold, 0, new ShareBatch[](0));
        _act(2, Action.Fold, 0); // carries the new deck's turn and river shares
        assertTrue(_hv().players[2].released);
        _act(4, Action.Call, 0);
        _timeout(); // seat 5 times out facing the bet: folded, not released
        h = _hv();
        assertTrue(h.players[5].folded && !h.players[5].released && !h.players[5].penalized);
        _assertState(HandState.Reveal);
        assertEq(uint8(h.street), uint8(Street.Turn));
        assertFalse(h.designating, "two contenders");
        assertEq(h.sharePhase, 1);
        _assertOnly(5, ObligationKind.Release);
        assertEq(core.obligations(tid)[0].cardMask, _unrevealedMask(), "the new deck's turn and river");
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        assertEq(_stack(1), 470 + 90 + 10, "the queens win; P_mid shared by five");
        assertEq(_stack(0), 490);
        assertEq(_stack(2), 490 + 10);
        assertEq(_stack(3), 500 + 10);
        assertEq(_stack(4), 470 + 10);
        assertEq(_stack(5), 490 + 10);
        _checkInvariants();
    }

    /// R7 (n = 3): three all-in players in `Runout`; one misses its board shares: it folds and
    ///    pays P_mid; a new deck among the two; the board from it, then the hands and settlement.
    function test_R7_runoutAllInMissesBoardShares() public {
        _tableOf(3, [uint128(100), 200, 200, 0, 0, 0, 0, 0, 0]);
        _dealHand(_deal(3, "2c7d9hJs3d"));
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.RaiseTo, 200);
        _act(2, Action.Call, 0);
        _assertState(HandState.Runout);
        assertEq(_hv().runoutStep, 1);
        _miss(0);
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertTrue(h.players[0].folded && h.players[0].penalized, "an all-in offender folds");
        _setRedealTop("Kc9c4dJh2s");
        _redeal();
        _assertState(HandState.Runout);
        assertEq(_hv().runoutStep, 1, "the board from the new deck");
        _fulfilAll();
        assertEq(_board()[0], _c("Kc"));
        _settle();
        assertEq(_stack(1), 500 + 25, "both pots; the folded all-in's chips stay in");
        assertEq(_stack(2), 25);
        assertEq(_stack(0), 0);
        _checkInvariants();
    }

    /// R8 (n = 3): a re-encryption of another card or under another key, a blinding proof for
    ///    other differences, an opening for another point or under another key, and any proof
    ///    element changed: rejected.
    function test_R8_invalidProofsRejected() public {
        _table(3);
        _dealHand(_deal(3, "2c7d9hJs3d"));
        Point memory J0 = _hv().J;
        _checkDown();
        _miss(0);
        // Re-encryption of seat 2's hole cards with seat 1's key.
        SigmaProver.Reenc memory s = _reencStatement(1);
        SigmaProver.Reenc memory other = _reencStatement(2);
        (s.c1, s.R) = (other.c1, other.R);
        _reencReverts(_op(1), s, ITrustPoker.InvalidProof.selector);
        // Under the first deck's key.
        s = _reencStatement(1);
        s.J = J0;
        _reencReverts(_op(1), s, ITrustPoker.InvalidProof.selector);
        // A proof element changed.
        s = _reencStatement(1);
        (Point[2] memory H1, Point[2] memory H2, ReencProof memory rp) =
            SigmaProver.proveReencrypt(s, 11, 12, 13);
        rp.zr[1] = addmod(rp.zr[1], 1, R);
        vm.prank(_op(1));
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitReencrypt(tid, H1, H2, rp);
        _reencryptAll();
        _redealRounds();
        // Blinds: a proof for other differences; B that is not a·Δ; a proof element changed.
        BlindData memory b = _blindData(1, 0x1f);
        BlindData memory w = _blindData(1, 0x1f);
        (w.D1[0], w.D2[0]) = (w.D1[1], w.D2[1]);
        _blindsReverts(_op(1), b.cands, w, ITrustPoker.InvalidProof.selector);
        (Point[] memory B1, Point[] memory B2, BlindProof memory bp) =
            SigmaProver.proveBlinds(b.D1, b.D2, b.a, b.u);
        B1[0] = B1[1];
        BlindProof memory bq = SigmaProver.proveBlindsFor(b.D1, b.D2, B1, B2, b.a, b.u);
        vm.prank(_op(1));
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitBlinds(tid, b.cands, B1, B2, bq);
        (B1, B2, bp) = SigmaProver.proveBlinds(b.D1, b.D2, b.a, b.u);
        bp.z[3] = addmod(bp.z[3], 1, R);
        vm.prank(_op(1));
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.submitBlinds(tid, b.cands, B1, B2, bp);
        _blind(1, 0x1f);
        _blind(2, 0x1f);
        // Openings: for another point; under another key; a proof element changed.
        RedealView memory v = core.redealView(tid);
        uint256 sk = _handSk(1);
        Point[] memory X = new Point[](v.pairS1.length);
        Point[] memory e = new Point[](X.length);
        for (uint256 x; x < X.length; ++x) {
            X[x] = x == 0 ? TestG1.mulG(1) : v.pairS1[x];
            e[x] = TestG1.mul(X[x], sk);
        }
        DleqProof memory dp = SigmaProver.proveSharesFor(TestG1.mulG(sk), sk, X, e, 21);
        _openingsReverts(_op(1), b.cands, e, dp, ITrustPoker.InvalidProof.selector);
        uint256 sk2 = addmod(sk, 1, R);
        (e, dp) = SigmaProver.proveShares(TestG1.mulG(sk2), sk2, v.pairS1, 22);
        _openingsReverts(_op(1), b.cands, e, dp, ITrustPoker.InvalidProof.selector);
        (, e, dp) = _openData(1, 0x1f);
        dp.z = addmod(dp.z, 1, R);
        _openingsReverts(_op(1), b.cands, e, dp, ITrustPoker.InvalidProof.selector);
        _exclude();
        _assertState(HandState.Reveal);
        _checkInvariants();
    }

    /// R9 (n = 3): redeal submissions by a seat that is not a holder, out of turn, from a
    ///    stranger, from an input deck other than deck_0, with a shuffle proof for the first deck's
    ///    key; a second re-encryption; a re-encryption or a round outside its step; blinds or
    ///    openings outside the pass, covered twice, or in the wrong step: rejected.
    function test_R9_misplacedSubmissionsRejected() public {
        _table(3);
        _dealHand(_deal(3, "2c7d9hJs3d"));
        Point memory J0 = _hv().J;
        Point[104] memory firstDeck = _chain();
        _checkDown();
        _miss(0);
        // Re-encryption step.
        _resetChain();
        RoundTx memory rt = _roundTx(0, _hv().J); // seat 1's round
        _roundReverts(_op(1), rt, ITrustPoker.WrongState.selector); // still re-encrypting
        _reencReverts(_op(0), _reencStatement(0), ITrustPoker.NotObligated.selector); // the offender
        _reencReverts(stranger, _reencStatement(1), ITrustPoker.NotObligated.selector);
        _submitReencrypt(1);
        _reencReverts(_op(1), _reencStatement(1), ITrustPoker.AlreadyFulfilled.selector);
        _submitReencrypt(2);
        // Shuffle step.
        _reencReverts(_op(1), _reencStatement(1), ITrustPoker.WrongState.selector);
        _roundReverts(_op(0), rt, ITrustPoker.NotYourTurn.selector); // the offender: no holder
        _roundReverts(_op(2), rt, ITrustPoker.NotYourTurn.selector); // a holder out of turn
        _roundReverts(stranger, rt, ITrustPoker.NotObligated.selector);
        RoundTx memory fromFirst = rt;
        fromFirst.input = firstDeck;
        _roundReverts(_op(1), fromFirst, ITrustPoker.CommitmentMismatch.selector);
        _roundReverts(_op(1), _roundTx(0, J0), ITrustPoker.InvalidProof.selector);
        BlindProof memory none;
        vm.prank(_op(1));
        vm.expectRevert(ITrustPoker.WrongState.selector); // still shuffling
        core.submitBlinds(tid, new uint8[](1), new Point[](0), new Point[](0), none);
        _redealRounds();
        // Blind step.
        _roundReverts(_op(1), rt, ITrustPoker.WrongState.selector);
        BlindData memory b = _blindData(1, 0x1);
        _blindsReverts(_op(0), b.cands, b, ITrustPoker.NotObligated.selector);
        BlindData memory outside = _blindData(1, 1 << 5);
        _blindsReverts(_op(1), outside.cands, outside, ITrustPoker.BadCardSet.selector);
        BlindData memory two = _blindData(1, 0x3);
        uint8[] memory twice = new uint8[](2);
        _blindsReverts(_op(1), twice, two, ITrustPoker.BadCardSet.selector); // candidate 0 twice
        _blind(1, 0x1);
        _blindsReverts(_op(1), b.cands, b, ITrustPoker.BadCardSet.selector); // covered already
        _blind(1, 0x1e);
        _blindsReverts(_op(1), b.cands, b, ITrustPoker.AlreadyFulfilled.selector);
        (uint8[] memory oc, Point[] memory oe, DleqProof memory op) = _openData(1, 0x1);
        _openingsReverts(_op(1), oc, oe, op, ITrustPoker.WrongState.selector); // still blinding
        _blind(2, 0x1f);
        // Open step.
        b = _blindData(2, 0x1);
        _blindsReverts(_op(2), b.cands, b, ITrustPoker.WrongState.selector);
        (oc, oe, op) = _openData(1, 0x1);
        oc[0] = 5;
        _openingsReverts(_op(1), oc, oe, op, ITrustPoker.BadCardSet.selector);
        _open(1, 0x1);
        (oc, oe, op) = _openData(1, 0x1);
        _openingsReverts(_op(1), oc, oe, op, ITrustPoker.BadCardSet.selector); // covered already
        _exclude();
        _assertState(HandState.Reveal);
        _checkInvariants();
    }

    /// R10 (n = 4): the failure leaves one active player against all-in players: after the
    ///     exclusion the hand resumes in `Runout`, not `Reveal`.
    function test_R10_bettingClosedResumesRunout() public {
        _tableOf(4, [uint128(100), 100, 500, 500, 0, 0, 0, 0, 0]);
        _dealHand(_deal(4, "2c7d9hJs3d"));
        _act(3, Action.Call, 0);
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.Call, 0);
        _act(2, Action.Call, 0);
        _act(3, Action.Call, 0);
        _assertState(HandState.Reveal);
        _miss(3); // seat 2 is the only active player left
        _assertState(HandState.Redeal);
        _setRedealTop("Kc9c4dJh2s");
        _redeal();
        _assertState(HandState.Runout);
        assertEq(_hv().runoutStep, 1);
        _fulfilAll();
        _settle();
        // P_mid 50 to seats 1, 2, 0 (clockwise from the first seat after the button): 17, 17, 16.
        assertEq(_stack(0), 400 + 16, "a pair of kings");
        assertEq(_stack(1), 17);
        assertEq(_stack(2), 400 + 17);
        assertEq(_stack(3), 400);
        _checkInvariants();
    }

    /// R11 (n = 9): eight holders send the blinds and openings of a pass one candidate per
    ///     transaction: accepted, the open step starts after the last blinds, and every
    ///     transaction stays under 10M gas.
    function test_R11_oneCandidatePerTransactionNineSeats() public {
        _table(9);
        _dealHand(_deal(9, "2c7d9hJs3d"));
        _checkDown();
        _miss(0);
        _setRedealTop("3h3s5d5h6d");
        _reencryptAll();
        _redealRounds();
        RedealView memory v = core.redealView(tid);
        assertEq(v.targets, 16);
        assertEq(v.candC1.length, 21);
        assertEq(v.passEnd, 5);
        uint256 worst;
        for (uint256 k; k < 5; ++k) {
            for (uint8 seat = 1; seat <= 8; ++seat) {
                BlindData memory b = _blindData(seat, uint64(1 << k));
                (Point[] memory B1, Point[] memory B2, BlindProof memory p) =
                    SigmaProver.proveBlinds(b.D1, b.D2, b.a, b.u);
                vm.prank(_op(seat));
                core.submitBlinds(tid, b.cands, B1, B2, p);
                worst = _max(worst, vm.lastFrameGas().gasTotalUsed);
                _drainLogs();
                bool last = k == 4 && seat == 8;
                assertEq(
                    uint8(_hv().redealStep),
                    uint8(last ? RedealStep.Open : RedealStep.Blind),
                    "the open step starts after the last blinds"
                );
            }
        }
        for (uint256 k; k < 5; ++k) {
            for (uint8 seat = 1; seat <= 8; ++seat) {
                (uint8[] memory c, Point[] memory e, DleqProof memory p) = _openData(seat, uint64(1 << k));
                vm.prank(_op(seat));
                core.submitOpenings(tid, c, e, p);
                worst = _max(worst, vm.lastFrameGas().gasTotalUsed);
                _drainLogs();
            }
        }
        assertLt(worst, 10_000_000, "every transaction under 10M gas");
        _assertState(HandState.Reveal);
        _fulfilAll();
        assertEq(_board()[0], _c("3h"));
        _checkInvariants();
    }

    /// @notice n = 4: seat 3 folds before the flop (its fold releases the first deck's board),
    ///         the others check to the flop, and seat 0 misses its flop shares: generation 1 is held
    ///         by seats 1, 2 and the folded seat 3.
    function _foldedHolderHand() internal {
        _table(4);
        _dealHand(_deal(4, "2c7d9hJs3d"));
        _act(3, Action.Fold, 0);
        _checkDown();
        _assertState(HandState.Reveal);
        _miss(0);
        _assertState(HandState.Redeal);
    }

    /// R12 (n = 4): a player folds before the flop, an active player misses its flop shares.
    ///     The folded seat holds the new deck: it re-encrypts its hole cards with the two players
    ///     left, shuffles in its roster turn, blinds and opens; a candidate rigged to hold its hole card is
    ///     burned; it releases the new flop in phase A and owes nothing after that. The offender's
    ///     cards are not targets.
    function test_R12_foldedSeatHoldsNewDeck() public {
        _foldedHolderHand();
        HandView memory h = _hv();
        assertTrue(h.players[3].holder && h.players[3].folded, "the folded seat holds the new deck");
        assertFalse(h.players[3].penalized || h.players[3].released, "not penalized, unreleased");
        assertFalse(h.players[0].holder, "the offender does not");
        Point memory J = TestG1.add(TestG1.add(h.players[1].pk, h.players[2].pk), h.players[3].pk);
        assertTrue(_eq(h.J, J), "J of seats 1, 2 and 3");
        _assertAll(ObligationKind.Reencrypt, _seats3(1, 2, 3));
        _reencryptAll();
        // Every holder shuffles, the folded one in its roster turn (section 9.1).
        _assertOnly(1, ObligationKind.RedealShuffle);
        _resetChain();
        _roundReverts(_op(3), _roundTx(0, J), ITrustPoker.NotYourTurn.selector);
        _redealRound(0, _rotation(11));
        _assertOnly(2, ObligationKind.RedealShuffle);
        _redealRound(1, _rotation(12));
        _assertOnly(3, ObligationKind.RedealShuffle);
        _setRedealTop("8h4d7h8sKcAh"); // 8h: seat 3's hole card
        _redealRound(2, _permFor(chainOrder, _redealOrder()));
        RedealView memory v = core.redealView(tid);
        assertEq(v.targets, 6, "the three holders' hole cards, the folded seat's included");
        assertEq(v.candC1.length, 5 + 2 * 3);
        _assertExclusion(ObligationKind.Blind, 0x1f);
        _blind(1, 0x1f);
        _blind(2, 0x1f);
        _blind(3, 0x1f);
        _open(1, 0x1f);
        _open(2, 0x1f);
        (uint8[] memory cands, Point[] memory e, DleqProof memory p) = _openData(3, 0x1f);
        uint64 handId = _hv().handId;
        vm.expectEmit(address(core));
        emit ITrustPoker.PassTested(tid, handId, 0, 5, 0x1e);
        vm.prank(_op(3));
        core.submitOpenings(tid, cands, e, p);
        _drainLogs();
        assertEq(_hv().passStart, 5, "a second pass for the fifth card");
        _exclude();
        _assertState(HandState.Reveal);
        _assertHolesHidden();
        // Phase A: the folded holder releases every card of the new board at once.
        _assertOnly(3, ObligationKind.Release);
        assertEq(core.obligations(tid)[0].cardMask, _unrevealedMask(), "the new deck's five cards");
        _fulfil(3);
        assertTrue(_hv().players[3].released);
        _fulfilAll();
        assertEq(_board()[0], _c("4d"), "8h burned unopened");
        assertEq(_board()[1], _c("7h"));
        assertEq(_board()[2], _c("8s"));
        _checkDown();
        _assertState(HandState.Reveal);
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            assertTrue(obs[k].seat != 3, "released: the folded seat owes nothing more");
        }
        _fulfilAll(); // turn
        _checkDownAndReveal(); // river
        _checkDownAndReveal(); // showdown
        _fulfilAll();
        _settle();
        // Pot 30 to seat 2 (5c6c with 4d 7h 8s); P_mid 50 to seats 1, 2, 3: 17, 17, 16.
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 490 + 17);
        assertEq(_stack(2), 490 + 30 + 17);
        assertEq(_stack(3), 500 + 16);
        _checkInvariants();
    }

    /// R13 (n = 4): the folded holder misses the re-encryption step: P_mid, it stays folded;
    ///     a new generation without it starts at once, from its own re-encryption step, and its
    ///     hole cards are not targets in it.
    function test_R13_foldedHolderMissesReencryption() public {
        _foldedHolderHand();
        _reencryptAllBut(3);
        uint64 handId = _hv().handId;
        vm.expectEmit(address(core));
        emit ITrustPoker.OffenderPenalized(tid, handId, 3, 50, 1, false);
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2);
        assertTrue(h.players[3].folded && h.players[3].penalized && !h.players[3].holder);
        assertEq(uint8(h.redealStep), uint8(RedealStep.Reencrypt), "nothing was shuffled");
        assertTrue(_eq(h.J, TestG1.add(h.players[1].pk, h.players[2].pk)), "J of seats 1 and 2");
        _assertAll(ObligationKind.Reencrypt, _seats2(1, 2));
        _setRedealTop("4d7h8sKcAh");
        _redeal();
        assertEq(core.redealView(tid).targets, 0, "outside Redeal");
        _fulfilAll(); // flop
        _checkDownAndReveal(); // turn
        _checkDownAndReveal(); // river
        _checkDownAndReveal(); // showdown
        _fulfilAll();
        _settle();
        // Pot 30 to seat 2; both penalties to seats 1 and 2.
        assertEq(_stack(1), 490 + 50);
        assertEq(_stack(2), 490 + 30 + 50);
        assertEq(_stack(0), 490);
        assertEq(_stack(3), 500);
        _checkInvariants();
    }

    /// R14 (n = 4): one of three players left misses the re-encryption step: it folds and
    ///     pays P_mid; a new generation among the two left starts at once.
    function test_R14_contenderMissesReencryption() public {
        _table(4);
        _dealHand(_deal(4, "2c7d9hJs3d"));
        _checkDown();
        _miss(0);
        _reencryptAllBut(2);
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2);
        assertTrue(h.players[2].folded && h.players[2].penalized && !h.players[2].holder);
        assertEq(uint8(h.redealStep), uint8(RedealStep.Reencrypt));
        _assertAll(ObligationKind.Reencrypt, _seats2(1, 3));
        _redeal();
        _assertState(HandState.Reveal);
        _checkInvariants();
    }

    /// R15 (n = 4): the folded holder misses its release in the phase A after the exclusion:
    ///     P_mid, it stays folded; another new deck among the two players left.
    function test_R15_foldedHolderMissesRelease() public {
        _foldedHolderHand();
        _redeal();
        _assertState(HandState.Reveal);
        _assertOnly(3, ObligationKind.Release);
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2);
        assertTrue(h.players[3].folded && h.players[3].penalized && !h.players[3].holder);
        assertTrue(h.players[1].holder && h.players[2].holder && !h.players[0].holder);
        _setRedealTop("4d7h8sKcAh");
        _redeal();
        _fulfilAll(); // flop
        _checkDownAndReveal(); // turn
        _checkDownAndReveal(); // river
        _checkDownAndReveal(); // showdown
        _fulfilAll();
        _settle();
        assertEq(_stack(1), 490 + 50);
        assertEq(_stack(2), 490 + 30 + 50);
        assertEq(_stack(3), 500);
        _checkInvariants();
    }

    function _max(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a : b;
    }

    /// R16 (n = 4): a player folded before the failure. The two players left pool what they know
    ///     of the new deck: the order after their own rounds. The folded holder's round follows and
    ///     re-randomizes every position, so their pooled order says nothing about which card a
    ///     candidate holds. Another hand: the folded holder misses its round: `P_mid`, it stays
    ///     folded, and a new generation starts without it.
    function test_R16_foldedHolderRoundHidesTheOrder() public {
        _foldedHolderHand();
        _reencryptAll();
        _resetChain();
        _redealRound(0, _rotation(11)); // seat 1
        _redealRound(1, _rotation(12)); // seat 2
        uint8[52] memory pooled = chainOrder; // seats 1 and 2 together
        Point[104] memory before = _chain();
        _assertOnly(3, ObligationKind.RedealShuffle);
        _redealRound(2, _rotation(13)); // the folded holder's round
        Point[104] memory last = _chain();
        for (uint256 k; k < 52; ++k) {
            assertTrue(chainOrder[k] != pooled[k], "no position keeps the pooled card");
            for (uint256 j; j < 52; ++j) {
                assertFalse(_eq(last[k], before[j]), "no ciphertext carried over");
            }
        }
        _exclude();
        _assertState(HandState.Reveal);
        _assertHolesHidden();
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        _checkInvariants();

        prefix = "q";
        _foldedHolderHand();
        _reencryptAll();
        _resetChain();
        _redealRound(0, _rotation(11));
        _redealRound(1, _rotation(12));
        _assertOnly(3, ObligationKind.RedealShuffle);
        uint64 handId = _hv().handId;
        vm.expectEmit(address(core));
        emit ITrustPoker.OffenderPenalized(tid, handId, 3, 50, 1, false);
        _timeout(); // the folded holder misses its round
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 2, "a new generation");
        assertTrue(h.players[3].folded && h.players[3].penalized, "offender, stays folded");
        assertFalse(h.players[3].holder, "without it");
        assertEq(uint8(h.redealStep), uint8(RedealStep.Reencrypt));
        assertTrue(_eq(h.J, TestG1.add(h.players[1].pk, h.players[2].pk)), "J of the two left");
        assertEq(_seatView(3).bond, 50, "P_mid");
        _fulfilAll();
        for (uint256 guard; guard < 4 && _state() == HandState.Bet; ++guard) {
            _checkDownAndReveal();
        }
        _fulfilAll();
        _settle();
        _checkInvariants();
    }
}
