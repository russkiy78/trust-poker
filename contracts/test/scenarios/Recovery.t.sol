// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {Lagrange} from "../../src/core/Lagrange.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    KeyEscrow,
    HandKeys,
    HandState,
    Street,
    Action,
    HandView,
    TableParams,
    ShareBatch,
    Obligation,
    ObligationKind,
    RedealView
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.13: a resilient hand's first community failure with one offender
///         is recovered on the same deck (sections 8.10, 8.11); any other failure gives a new deck.
///         Seats are 0 .. n − 1, so a seat is also its roster index.
contract RecoveryScenarios is TableHarness {
    uint8 internal constant NONE = type(uint8).max;
    string internal constant BOARD = "2c7d9hJs3d";

    // ------------------------------------------------------------------ helpers

    function _openWith(string memory prefix, uint128[] memory stacks) internal {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        for (uint256 i; i < stacks.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            _join(_player(string.concat(prefix, vm.toString(i))), uint8(i), stacks[i]);
        }
    }

    /// @notice A resilient table with `n` players of 500 chips at seats 0 .. n − 1.
    function _open(uint256 n) internal {
        uint128[] memory s = new uint128[](n);
        for (uint256 i; i < n; ++i) {
            s[i] = 500;
        }
        _openWith("p", s);
    }

    function _three(uint128 s0, uint128 s1, uint128 s2) internal {
        uint128[] memory s = new uint128[](3);
        (s[0], s[1], s[2]) = (s0, s1, s2);
        _openWith("p", s);
    }

    /// @notice Hole cards by seat with the board `BOARD`; on it QQ (seat 1) > 88 (3) > 44 (4) >
    ///         AK (0) > 56 (2).
    function _dealN(uint256 n) internal pure returns (Deal memory d) {
        string[5] memory h = ["AsKd", "QhQc", "5c6c", "8d8h", "4s4h"];
        d.holes = new string[](n);
        for (uint256 i; i < n; ++i) {
            d.holes[i] = h[i];
        }
        d.board = BOARD;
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

    /// @notice The best hand of `_dealN` among the seats in `seats`.
    function _best(uint16 seats) internal pure returns (uint8) {
        uint8[5] memory order = [1, 3, 4, 0, 2];
        for (uint256 k; k < 5; ++k) {
            if ((seats >> order[k]) & 1 == 1) return order[k];
        }
        revert("no seat");
    }

    /// @notice A penalty pool shared among the seats without a penalty, clockwise from the first
    ///         seat after the button, odd chips first (protocol §10.4).
    function _shares(uint128 pool, uint8 button, uint256 n, uint16 offenders)
        internal
        pure
        returns (uint128[9] memory s)
    {
        uint128 r;
        for (uint256 i; i < n; ++i) {
            if ((offenders >> i) & 1 == 0) ++r;
        }
        uint128 m;
        for (uint256 k = 1; k <= n; ++k) {
            uint256 seat = (button + k) % n;
            if ((offenders >> seat) & 1 == 1) continue;
            s[seat] = pool / r + (m < pool % r ? 1 : 0);
            ++m;
        }
    }

    function _bit(uint8 seat) internal pure returns (uint16) {
        return uint16(1) << seat;
    }

    function _flopMask(uint64 n) internal pure returns (uint64) {
        return uint64(7) << (2 * n + 1);
    }

    /// @notice The five community cards: `2n+1 .. 2n+3, 2n+5, 2n+7` (protocol §6.3).
    function _boardMask(uint64 n) internal pure returns (uint64) {
        return _flopMask(n) | (uint64(1) << (2 * n + 5)) | (uint64(1) << (2 * n + 7));
    }

    /// @notice Cards `seat` still owes in its open own (`recovery` false) or recovery obligation of
    ///         the current phase; 0 without one.
    function _owes(uint8 seat, bool recovery) internal view returns (uint64) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat != seat || (obs[k].kind == ObligationKind.Recovery) != recovery) continue;
            if (!obs[k].fulfilled) return obs[k].cardMask;
        }
        return 0;
    }

    /// @notice Seats with an open recovery obligation now.
    function _recoverers() internal view returns (uint16 m) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].kind == ObligationKind.Recovery && !obs[k].fulfilled) m |= _bit(obs[k].seat);
        }
    }

    /// @notice The designated contender of the current phases, drawn (the harness moves past its
    ///         block first).
    function _designated() internal returns (uint8 d) {
        _passDesignationBlock();
        d = _hv().designatedSeat;
        assertTrue(d != NONE, "a designated contender");
    }

    /// @notice The non-folded seats other than `skip`, in seat order.
    function _contendersBut(uint8 skip) internal view returns (uint8[] memory out) {
        HandView memory h = _hv();
        uint256 m;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].folded && h.players[i].seat != skip) ++m;
        }
        out = new uint8[](m);
        m = 0;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].folded && h.players[i].seat != skip) out[m++] = h.players[i].seat;
        }
    }

    function _assertBoard(string memory cards) internal view {
        uint8[] memory c = _cards(cards);
        uint8[5] memory b = _board();
        for (uint256 k; k < c.length; ++k) {
            assertEq(b[k], c[k], "board card");
        }
    }

    /// @notice `λ_j · s_dj` of helper `seat` for the recovered seat (§8.11).
    function _recScalar(uint8 seat) internal view returns (uint256) {
        HandView memory h = _hv();
        uint256 d = _rosterIndexOf(h.recoveredSeat);
        uint256 j = _rosterIndexOf(seat);
        return mulmod(Lagrange.coefficient(h.n, d, j), _escrowShare(h.recoveredSeat, j), R);
    }

    /// @notice The recovered seat's escrow as published in its `KeySubmitted` event.
    function _recoveredEscrow() internal view returns (KeyEscrow memory) {
        return _escrowFor(_rosterIndexOf(_hv().recoveredSeat));
    }

    /// @notice Recovery shares `w · c1` for the cards of `mask` with a share proof for `w·G`, sent
    ///         by `from` with escrow `e`; must revert with `err`.
    function _recReverts(address from, uint256 w, uint64 mask, KeyEscrow memory e, bytes4 err) internal {
        ShareBatch[] memory b = _batchesFor(TestG1.mulG(w), w, mask);
        vm.prank(from);
        vm.expectRevert(err);
        core.submitRecoveryShares(tid, e, b);
    }

    /// @notice The rest of the hand: betting checked down, every share delivered, settled.
    function _finish() internal {
        for (uint256 guard; guard < 60; ++guard) {
            HandState s = _state();
            if (s == HandState.Idle) return;
            if (s == HandState.Bet) _checkDown();
            else if (s == HandState.Settle) _settle();
            else _fulfilAll();
        }
        revert("hand did not finish");
    }

    // ------------------------------------------------------------------ V1

    /// V1 (n = 3): a folded unreleased player misses its release on the flop: it is the recovered
    ///    seat; the two contenders owe their recovery shares for the five community cards in phase
    ///    B with their flop shares; the flop opens from the first deck; turn and river open with
    ///    the two others' shares alone; no new deck; the best hand wins.
    function test_V1_foldedUnreleasedMissesRelease() public {
        _open(3);
        _dealHand(_dealN(3));
        assertTrue(_hv().resilient, "three players at a resilient table");
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.RaiseTo, 40);
        _timeout(); // seat 0 times out facing the raise: an automatic fold, 10 in, unreleased
        _act(1, Action.Call, 0);
        _assertState(HandState.Reveal);
        assertEq(_hv().sharePhase, 1);
        assertEq(_owes(0, false), _boardMask(3), "phase A: the release");
        assertEq(core.obligations(tid).length, 1, "the contenders wait");
        _warpPastDeadline();
        vm.expectEmit(address(core));
        emit ITrustPoker.RecoveryStarted(tid, _hv().handId, 0, _boardMask(3));
        vm.prank(stranger);
        core.timeout(tid);
        _drainLogs();
        HandView memory h = _hv();
        _assertState(HandState.Reveal);
        assertEq(h.recoveredSeat, 0);
        assertTrue(h.players[0].penalized && h.players[0].folded);
        assertEq(h.deckGen, 0, "no new deck");
        assertFalse(h.designating, "two contenders: no designation");
        assertEq(h.sharePhase, 2, "phase A owes nothing: phase B at once");
        assertEq(_seatView(0).bond, 50, "P_mid");
        assertEq(_owes(0, false) | _owes(0, true), 0, "the recovered seat owes nothing");
        for (uint8 s = 1; s <= 2; ++s) {
            assertEq(_owes(s, false), _flopMask(3), "flop shares");
            assertEq(_owes(s, true), _boardMask(3), "recovery shares for the five community cards");
        }
        _fulfilAll();
        _assertState(HandState.Bet);
        _assertBoard("2c7d9h");
        _checkDown();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        assertEq(_recoverers(), 0, "the turn needs no recovery");
        assertEq(_owes(0, false), 0);
        assertEq(_owes(1, false), uint64(1) << 11, "the turn alone");
        _fulfilAll();
        assertEq(_board()[3], _c("Js"), "the turn from the first deck");
        _checkDownAndReveal();
        assertEq(_board()[4], _c("3d"), "the river from the first deck");
        assertEq(_hv().deckGen, 0);
        _finish();
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 460 + 90 + 25, "the queens win the pot, and half of P_mid");
        assertEq(_stack(2), 460 + 25);
        _checkInvariants();
    }

    /// Regression (V1 setting): while a recovery runs, a helper's own shares count as its own (they were
    ///    once taken as recovery shares of roster index 0), and recovery shares count for the
    ///    recovered seat only once every helper's are in.
    function test_ownSharesNotTakenAsRecoveryShares() public {
        _open(3);
        _dealHand(_dealN(3));
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.RaiseTo, 40);
        _timeout();
        _act(1, Action.Call, 0);
        _timeout(); // seat 0 misses its release: recovered
        uint8 flop = 7;
        _fulfil(1);
        (,,, uint16 mask,) = core.card(tid, flop);
        assertEq(mask, _bit(1), "seat 1's own share");
        _recover(1);
        (,,, mask,) = core.card(tid, flop);
        assertEq(mask, _bit(1), "one recovery share is not seat 0's share yet");
        _fulfil(2);
        (,,, mask,) = core.card(tid, flop);
        assertEq(mask, _bit(1) | _bit(2), "seat 2's own share");
        assertEq(_board()[0], 0, "seat 0's share missing");
        _recover(2);
        uint8 id;
        (,,, mask, id) = core.card(tid, flop);
        assertEq(mask, 7, "the recovered share completes the card");
        assertEq(id, _c("2c"));
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V2

    /// V2 (n = 3): an active player misses its flop shares in the first tier: folded, `P_mid`;
    ///    two contenders left, so the designation lapses; both owe recovery shares in phase B (the
    ///    formerly designated one also its flop shares); the flop is the first deck's; the hand
    ///    goes on heads-up.
    function test_V2_activeMissesFlopInFirstTier() public {
        _open(3);
        _dealHand(_dealN(3));
        _checkDown(); // everyone limps: three contenders
        _assertState(HandState.Reveal);
        assertTrue(_hv().designating);
        uint8 des = _designated();
        uint8 f = des == 0 ? 1 : 0;
        uint8 o = 3 - des - f;
        _fulfil(o);
        _timeout(); // f misses the first tier
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, f);
        assertTrue(h.players[f].folded && h.players[f].penalized);
        assertFalse(h.designating, "two contenders: the designation lapses");
        assertEq(h.sharePhase, 2);
        assertEq(_owes(des, false), _flopMask(3), "the formerly designated seat: its flop shares");
        assertEq(_owes(des, true), _boardMask(3));
        assertEq(_owes(o, false), 0, "flop shares already delivered");
        assertEq(_owes(o, true), _boardMask(3));
        _fulfilAll();
        _assertBoard("2c7d9h");
        assertEq(_hv().deckGen, 0);
        _finish();
        uint8 w = _best(_bit(des) | _bit(o));
        uint8 l = w == des ? o : des;
        assertEq(_stack(f), 490);
        assertEq(_stack(w), 490 + 30 + 25, "heads-up after the flop: the best hand wins");
        assertEq(_stack(l), 490 + 25);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V3

    /// V3 (n = 5): one player folds preflop; the designated contender of four misses its tier on
    ///    the flop: folded, `P_mid`; three contenders left, so a new designated seat is drawn from
    ///    the block of the timeout; phase A the folded helper's recovery shares, then the two other
    ///    contenders' in the first tier and the new designated seat's in the last; the flop opens
    ///    with the first deck's cards.
    function test_V3_designatedMissesPhaseB() public {
        _open(5);
        _dealHand(_dealN(5));
        _act(3, Action.Fold, 0); // with its release shares
        assertTrue(_hv().players[3].released);
        _checkDown();
        _assertState(HandState.Reveal);
        uint8 des = _designated();
        _fulfilAllBut(des);
        assertEq(_hv().tier, 6, "the last tier: only the designated contender owes");
        _warpPastDeadline();
        uint256 failBlock = block.number;
        vm.prank(stranger);
        core.timeout(tid);
        _drainLogs();
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, des);
        assertTrue(h.designating, "three contenders left: a new designation");
        assertEq(h.phaseBlock, failBlock, "drawn from the block of the timeout");
        assertEq(h.sharePhase, 1, "phase A: the folded helper");
        assertEq(_board()[0], 0, "the recovered seat's flop shares are missing");
        uint8 des2 = _designated();
        assertTrue(des2 != des && des2 != 3, "a contender");
        for (uint8 s; s < 5; ++s) {
            if (s == des) continue;
            assertEq(_owes(s, false), 0, "own flop shares delivered or released");
            assertEq(
                _owes(s, true), s == 3 ? _boardMask(5) : 0, "phase A: the folded helper's recovery shares"
            );
        }
        _recover(3);
        assertEq(_hv().tier, 5, "phase B, first tier");
        for (uint8 s; s < 5; ++s) {
            if (s == des || s == 3) continue;
            assertEq(
                _owes(s, true), s == des2 ? 0 : _boardMask(5), "the first tier: the two other contenders"
            );
        }
        for (uint8 s; s < 5; ++s) {
            if (s != des && s != des2 && s != 3) _recover(s);
        }
        assertEq(_hv().tier, 6);
        assertEq(_owes(des2, true), _boardMask(5), "the last tier: the new designated seat");
        _recover(des2);
        _assertState(HandState.Bet);
        _assertBoard("2c7d9h");
        assertEq(_hv().deckGen, 0);
        _finish();
        uint128[9] memory pen = _shares(50, 0, 5, _bit(des));
        uint8 w = _best(_bit(0) | _bit(1) | _bit(2) | _bit(4) & ~_bit(des));
        for (uint8 s; s < 5; ++s) {
            uint128 expected = s == 3 ? 500 + pen[3] : 490 + pen[s];
            if (s == w) expected += 40;
            assertEq(_stack(s), expected, "stack");
        }
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V4

    /// V4 (n = 4): a recovery runs; a helper misses its recovery shares: second offender, `P_mid`,
    ///    folded; no recovery; a new deck among the two players left, without the recovered seat
    ///    and the helper (their hole cards are no targets); the flop comes from it.
    function test_V4_helperMissesRecoveryShares() public {
        _open(4);
        _dealHand(_dealN(4));
        _checkDown();
        uint8 des = _designated();
        uint8[] memory u = _contendersBut(des); // f, helper, other
        _fulfil(u[1]);
        _fulfil(u[2]);
        _timeout(); // u[0] misses its flop shares in the first tier
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, u[0]);
        assertTrue(h.designating, "three contenders left");
        assertEq(h.designatedSeat, des, "the designation stays: it did not fail");
        assertEq(h.sharePhase, 2, "nobody owes in phase A");
        assertEq(h.tier, 5);
        assertEq(_recoverers(), _bit(u[1]) | _bit(u[2]), "the first tier: the two other helpers");
        _recover(u[2]);
        _timeout(); // u[1] misses its recovery shares
        _assertState(HandState.Redeal);
        h = _hv();
        assertEq(h.deckGen, 1);
        assertTrue(h.players[u[1]].folded && h.players[u[1]].penalized);
        assertFalse(h.players[u[0]].holder, "the recovered seat holds no share of the new deck");
        assertFalse(h.players[u[1]].holder, "nor the helper");
        _setRedealTop(BOARD);
        _reencryptAll();
        _redealRounds();
        RedealView memory v = core.redealView(tid);
        assertEq(v.holders, _bit(des) | _bit(u[2]), "the two players left");
        assertEq(v.targets, 4, "their hole cards; nothing on the board");
        _exclude();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Flop));
        assertEq(_recoverers(), 0, "no recovery on the new deck");
        _fulfilAll();
        _assertBoard("2c7d9h");
        _finish();
        uint8 w = _best(_bit(des) | _bit(u[2]));
        uint8 l = w == des ? u[2] : des;
        assertEq(_stack(u[0]), 490);
        assertEq(_stack(u[1]), 490);
        assertEq(_stack(w), 490 + 40 + 50, "the pot, and half of the two penalties");
        assertEq(_stack(l), 490 + 50);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V5

    /// V5 (n = 4): two players miss the same flop reveal: both offenders, `P_mid`; no recovery; a
    ///    new deck among the two others.
    function test_V5_twoMissSameReveal() public {
        _open(4);
        _dealHand(_dealN(4));
        _checkDown();
        uint8 des = _designated();
        uint8[] memory u = _contendersBut(des);
        _fulfil(u[2]);
        _timeout(); // u[0] and u[1] miss phase A
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, NONE, "two offenders: no recovery");
        assertEq(h.deckGen, 1);
        assertTrue(h.players[u[0]].penalized && h.players[u[1]].penalized);
        _setRedealTop(BOARD);
        _reencryptAll();
        _redealRounds();
        assertEq(core.redealView(tid).holders, _bit(des) | _bit(u[2]));
        _exclude();
        _fulfilAll();
        _assertBoard("2c7d9h");
        _finish();
        uint8 w = _best(_bit(des) | _bit(u[2]));
        uint8 l = w == des ? u[2] : des;
        assertEq(_stack(u[0]), 490);
        assertEq(_stack(u[1]), 490);
        assertEq(_stack(w), 490 + 40 + 50);
        assertEq(_stack(l), 490 + 50);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V6

    /// V6 (n = 3): an all-in player misses its flop shares: folded, it forfeits its claim and its
    ///    chips stay in the pot; `P_mid`; its shares are recovered and the two others go on with
    ///    the first deck.
    function test_V6_allInMissesFlopRecovered() public {
        _three(100, 500, 500);
        _dealHand(_deal3("AsAd", "KsKd", "2h3s", "AhKc9d8c4h"));
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.Call, 0);
        _act(2, Action.Call, 0);
        _assertState(HandState.Reveal);
        _fulfilAllBut(0);
        _timeout();
        HandView memory h = _hv();
        _assertState(HandState.Reveal);
        assertEq(h.recoveredSeat, 0);
        assertTrue(h.players[0].folded && h.players[0].allIn, "the all-in offender folds");
        assertEq(h.deckGen, 0);
        _fulfilAll();
        _assertBoard("AhKc9d");
        _finish();
        assertEq(_stack(0), 0, "forfeits the best hand");
        assertEq(_stack(1), 400 + 300 + 25, "the kings take the whole pot, and half of P_mid");
        assertEq(_stack(2), 400 + 25);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V7

    /// V7 (n = 4): a seat recovered on the flop; on the turn another seat misses its shares: a
    ///    second failure, no recovery; a new deck among the two left; turn and river from it.
    function test_V7_secondFailureNewDeck() public {
        _open(4);
        _dealHand(_dealN(4));
        _checkDown();
        uint8 des = _designated();
        uint8 f = _contendersBut(des)[0];
        _fulfilAllBut(f);
        _timeout(); // f recovered on the flop
        assertEq(_hv().recoveredSeat, f);
        _fulfilAll();
        _assertBoard("2c7d9h");
        _checkDown();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        assertEq(_recoverers(), 0, "the turn and river shares of f are in");
        uint8 des2 = _designated();
        uint8 g = _contendersBut(des2)[0];
        _fulfilAllBut(g);
        _timeout(); // g misses the turn
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.deckGen, 1);
        assertEq(h.recoveredSeat, f, "kept for the rest of the hand");
        _setRedealTop("Js3d");
        _reencryptAll();
        _redealRounds();
        RedealView memory v = core.redealView(tid);
        uint8 o = _contendersBut(des2)[0];
        assertEq(v.holders, _bit(des2) | _bit(o), "the two left");
        assertEq(v.targets, 4 + 3, "their hole cards and the flop");
        assertEq(v.passEnd - v.passStart, 2, "turn and river needed");
        _exclude();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        _fulfilAll();
        assertEq(_board()[3], _c("Js"), "the turn from the new deck");
        _assertBoard("2c7d9h");
        _finish();
        uint8 w = _best(_bit(des2) | _bit(o));
        uint8 l = w == des2 ? o : des2;
        assertEq(_stack(f), 490);
        assertEq(_stack(g), 490);
        assertEq(_stack(w), 490 + 40 + 50);
        assertEq(_stack(l), 490 + 50);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V8

    /// V8: a hand of two players at a resilient table, right after a hand of three was cancelled:
    ///    no escrow (a key with one is rejected, without one accepted); a failure on the flop ends
    ///    in `Settle` and the other player wins.
    function test_V8_twoPlayerHandHasNoEscrow() public {
        _open(3);
        _startHand();
        assertTrue(_hv().resilient);
        _submitKey(0);
        _submitKey(1);
        _timeout(); // seat 2 misses its key: the hand is cancelled, seat 2 sits out
        _assertState(HandState.Idle);
        uint128 stack0 = _stack(0);
        uint128 stack1 = _stack(1);
        _startHand();
        HandView memory h = _hv();
        assertEq(h.n, 2);
        assertFalse(h.resilient, "two players: no escrow");
        uint8 a = _rosterSeat(0);
        uint8 b = _rosterSeat(1);
        // A board key with its escrow, a board key alone, an escrow alone: a hand of two has none.
        HandKeys memory k = _keysAt(0, h.handId, true);
        vm.prank(seated[tid][a].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k.escrow = _noEscrow();
        vm.prank(seated[tid][a].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        k = _keysAt(0, h.handId, false);
        k.escrow = _escrowFor(0);
        vm.prank(seated[tid][a].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, k);
        _submitKeys();
        h = _hv();
        assertEq(h.players[0].escrowHash, bytes32(0));
        assertEq(h.players[1].escrowHash, bytes32(0));
        _shuffle(_deal2("AsKd", "QhQc", BOARD));
        _fulfilCurrent();
        _checkDown();
        _assertState(HandState.Reveal);
        _fulfil(a);
        _timeout(); // b misses its flop shares
        _assertState(HandState.Settle);
        assertEq(_hv().recoveredSeat, NONE);
        _settle();
        assertEq(_stack(a), (a == 0 ? stack0 : stack1) + 10 + 50, "the other wins the pot, and P_mid");
        assertEq(_stack(b), (b == 0 ? stack0 : stack1) - 10);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V9

    /// V9 (n = 4): recovery shares rejected: in a hand without a recovery; by a stranger; by the
    ///    recovered seat; by the designated contender before the last tier (outside the helper's
    ///    tier); with an escrow that does not match the stored hash; for other cards than the owed
    ///    ones; with a share proof for another `P` (without `λ_j`, another helper's `P_ij`, the
    ///    helper's own keys); a second time; outside `Reveal`.
    function test_V9_recoverySharesRejected() public {
        _open(4);
        _dealHand(_dealN(4));
        _checkDown();
        uint8 des = _designated();
        uint8[] memory u = _contendersBut(des); // f, a, b
        (uint8 f, uint8 a, uint8 b) = (u[0], u[1], u[2]);
        address opA = seated[tid][a].op;
        _recReverts(opA, 1, _flopMask(4), _escrowFor(f), ITrustPoker.NotObligated.selector);
        _fulfil(a);
        _fulfil(b);
        _timeout(); // f recovered; the designation stays
        assertEq(_hv().recoveredSeat, f);
        assertEq(_hv().tier, 5, "the first tier: the helpers a and b");
        uint64 owed = _owes(a, true);
        assertEq(owed, _boardMask(4));
        KeyEscrow memory e = _recoveredEscrow();
        uint256 w = _recScalar(a);
        _recReverts(stranger, w, owed, e, ITrustPoker.NotObligated.selector);
        _recReverts(seated[tid][f].op, 1, owed, e, ITrustPoker.NotObligated.selector);
        // The designated contender helps in the last tier only.
        _recReverts(seated[tid][des].op, _recScalar(des), owed, e, ITrustPoker.NotObligated.selector);
        // Escrows: another seat's, and one with a changed ciphertext.
        _recReverts(opA, w, owed, _escrowFor(b), ITrustPoker.InvalidEscrow.selector);
        KeyEscrow memory bad = _recoveredEscrow();
        bad.ct[0] = addmod(bad.ct[0], 1, R);
        _recReverts(opA, w, owed, bad, ITrustPoker.InvalidEscrow.selector);
        // Cards: one owed card missing, a hole card added.
        _recReverts(opA, w, owed & (owed - 1), e, ITrustPoker.BadCardSet.selector);
        _recReverts(opA, w, owed | 1, e, ITrustPoker.BadCardSet.selector);
        // Another statement: s_fa without λ_a, λ_a·s_fb (another helper's share), a's own key.
        uint256 lam = Lagrange.coefficient(4, f, a);
        _recReverts(opA, _escrowShare(f, a), owed, e, ITrustPoker.InvalidProof.selector);
        _recReverts(opA, mulmod(lam, _escrowShare(f, b), R), owed, e, ITrustPoker.InvalidProof.selector);
        _recReverts(opA, _handSk(a), owed, e, ITrustPoker.InvalidProof.selector);
        _recReverts(opA, _boardSk(a), owed, e, ITrustPoker.InvalidProof.selector);
        _recover(a);
        _recReverts(opA, w, owed, e, ITrustPoker.AlreadyFulfilled.selector);
        _fulfilAll();
        _assertState(HandState.Bet);
        _assertBoard("2c7d9h");
        _recReverts(opA, w, owed, e, ITrustPoker.WrongState.selector);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V11

    /// V11 (n = 3): `Runout` with three all-in players; one misses its board shares in step 1:
    ///     folded, `P_mid`; recovery; the board completes from the first deck; step 2 and
    ///     settlement as usual.
    function test_V11_runoutBoardSharesRecovered() public {
        _three(100, 100, 100);
        _dealHand(_deal3("AsAd", "KsKd", "QhQc", BOARD));
        _act(0, Action.RaiseTo, 100);
        _act(1, Action.Call, 0);
        _act(2, Action.Call, 0);
        _assertState(HandState.Runout);
        assertEq(_hv().runoutStep, 1);
        uint8 des = _designated();
        uint8 f = _contendersBut(des)[0];
        uint8 o = _contendersBut(des)[1];
        _fulfilAllBut(f);
        _timeout();
        HandView memory h = _hv();
        _assertState(HandState.Runout);
        assertEq(h.runoutStep, 1);
        assertEq(h.recoveredSeat, f);
        assertFalse(h.designating, "two contenders");
        assertEq(_owes(des, false), _boardMask(3), "the formerly designated seat: the board");
        assertEq(_owes(des, true), _boardMask(3));
        assertEq(_owes(o, false), 0);
        assertEq(_owes(o, true), _boardMask(3));
        _fulfilCurrent();
        assertEq(_hv().runoutStep, 2, "the board is complete: the hands");
        _assertBoard(BOARD);
        assertEq(_hv().deckGen, 0);
        _fulfilAll();
        _settle();
        uint8 w = f == 0 ? 1 : 0;
        uint8 l = 3 - f - w;
        assertEq(_stack(f), 0);
        assertEq(_stack(w), 300 + 25, "the best remaining hand takes the pot");
        assertEq(_stack(l), 25);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V12

    /// V12 (n = 3): a player misses `Showdown`; at another table an all-in player misses `Runout`
    ///     step 2: forced muck, a strike and no penalty, no recovery (as D6, D8).
    function test_V12_holeFailuresForcedMuck() public {
        _open(3);
        _dealHand(_dealN(3));
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDown();
        _assertState(HandState.Showdown);
        uint8 opener = _hv().openerSeat;
        if (opener == 1) {
            _timeout(); // the queens open and do not show
            _fulfil(0);
            _fulfil(2);
        } else {
            _fulfil(opener);
            _fulfil(2 - opener);
            _timeout(); // the queens do not show
        }
        _assertState(HandState.Settle);
        HandView memory h = _hv();
        assertTrue(h.players[1].folded, "forced muck");
        assertFalse(h.players[1].penalized);
        assertEq(h.recoveredSeat, NONE);
        assertEq(_seatView(1).strikes, 1, "a strike");
        assertEq(_seatView(1).bond, 100, "no penalty");
        _settle();
        assertEq(_stack(0), 490 + 30, "AK beats 56 among the shown hands");
        _checkInvariants();

        uint128[] memory s = new uint128[](3);
        (s[0], s[1], s[2]) = (200, 500, 500);
        _openWith("q", s);
        _dealHand(_deal3("AsAd", "KsKd", "2h3s", "AhKc9d8c4h"));
        _act(0, Action.Call, 0);
        _act(1, Action.Fold, 0);
        _act(2, Action.Check, 0);
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _act(2, Action.Check, 0);
        _act(0, Action.RaiseTo, 190); // all-in on the river
        _act(2, Action.Call, 0);
        _assertState(HandState.Runout);
        _fulfil(2);
        _timeout(); // seat 0 (the best hand) does not show
        h = _hv();
        assertTrue(h.players[0].folded, "forced muck");
        assertEq(h.recoveredSeat, NONE);
        assertEq(_seatView(0).strikes, 1, "a strike");
        assertEq(_seatView(0).bond, 100, "no penalty");
        _settle();
        assertEq(_stack(0), 0);
        assertEq(_stack(2), 500 + 200 + 5);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V13

    /// V13 (n = 4): a folded holder misses its release with two contenders left: phase A the other
    ///     folded seat's recovery shares; phase B both contenders' flop and recovery shares; the
    ///     last share of every card comes from a contender.
    function test_V13_foldedHolderMissesRelease() public {
        _open(4);
        _dealHand(_dealN(4));
        _act(3, Action.Fold, 0); // released
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.RaiseTo, 40);
        _timeout(); // seat 0 folds unreleased
        _act(1, Action.Call, 0);
        _assertState(HandState.Reveal);
        assertFalse(_hv().designating, "two contenders");
        assertEq(_owes(0, false), _boardMask(4), "phase A: seat 0's release");
        _timeout(); // seat 0 misses it
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, 0);
        assertEq(h.sharePhase, 1);
        assertEq(_recoverers(), _bit(3), "phase A: the released folded seat");
        assertEq(_owes(3, true), _boardMask(4));
        KeyEscrow memory e = _recoveredEscrow();
        _recReverts(seated[tid][1].op, _recScalar(1), _boardMask(4), e, ITrustPoker.NotObligated.selector);
        _recover(3);
        h = _hv();
        assertEq(h.sharePhase, 2);
        for (uint256 k; k < 5; ++k) {
            assertEq(h.board[k], 0, "no card opens in phase A");
        }
        for (uint8 s = 1; s <= 2; ++s) {
            assertEq(_owes(s, false), _flopMask(4));
            assertEq(_owes(s, true), _boardMask(4));
        }
        _fulfilAll();
        _assertBoard("2c7d9h");
        _finish();
        uint128[9] memory pen = _shares(50, 0, 4, _bit(0));
        assertEq(_stack(0), 490);
        assertEq(_stack(1), 460 + 90 + pen[1], "the queens win");
        assertEq(_stack(2), 460 + pen[2]);
        assertEq(_stack(3), 500 + pen[3]);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ V14 .. V16: late shares

    /// @notice Four players limp; on the flop a contender of the first tier misses its shares and
    ///         is recovered. Returns the designated seat, the recovered one and the two helpers of
    ///         the first tier.
    function _firstTierRecovery(string memory prefix) internal returns (uint8 d, uint8 x, uint8 a, uint8 b) {
        uint128[] memory st = new uint128[](4);
        (st[0], st[1], st[2], st[3]) = (500, 500, 500, 500);
        _openWith(prefix, st);
        _dealHand(_dealN(4));
        _checkDown();
        d = _designated();
        uint8[] memory u = _contendersBut(d);
        (x, a, b) = (u[0], u[1], u[2]);
        _fulfil(a);
        _fulfil(b);
        _timeout(); // x misses the first tier
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, x);
        assertEq(h.designatedSeat, d, "the designated seat did not fail");
        assertEq(_recoverers(), _bit(a) | _bit(b), "the first tier: the two helpers");
    }

    /// @notice Shares of `seat` with its board key for the cards of `mask`; must revert with `err`.
    function _lateReverts(uint8 seat, uint64 mask, bytes4 err) internal {
        uint256 bk = _boardSk(seat);
        ShareBatch[] memory batch = _batchesFor(TestG1.mulG(bk), bk, mask);
        vm.prank(seated[tid][seat].op);
        vm.expectRevert(err);
        core.submitShares(tid, batch);
    }

    /// V14 (R, 4): a contender misses its flop shares in the first tier; while the recovery runs it
    ///     delivers its own shares of flop, turn and river. The recovery ends: the recovery shares
    ///     collected are dropped and no helper owes one; the flop opens from the first deck once
    ///     the others' own shares are in; the seat stays folded with its `P_mid`; turn and river
    ///     need nothing more from it.
    function test_V14_recoveredSeatDeliversLate() public {
        (uint8 d, uint8 x, uint8 a, uint8 b) = _firstTierRecovery("p");
        _fulfilOb(Obligation(a, ObligationKind.Recovery, _owes(a, true), false));
        assertEq(_recoverers(), _bit(b));
        uint64 late = _lateMask();
        assertEq(late, _boardMask(4), "flop, turn and river");
        _lateShares();
        assertEq(_recoverers(), 0, "no helper owes a recovery share");
        for (uint256 idx = 9; idx <= 15; ++idx) {
            if ((late >> idx) & 1 == 0) continue;
            (,,, uint16 m,) = core.card(tid, uint8(idx));
            if (idx <= 11) assertEq(m, 0xf & ~_bit(d), "the flop: x's late share and the helpers' own");
            else assertEq(m, _bit(x), "turn and river: x's late share");
        }
        _assertState(HandState.Reveal);
        assertEq(_owes(d, false), _flopMask(4), "the designated seat's own shares");
        HandView memory h = _hv();
        assertTrue(h.players[x].folded && h.players[x].penalized, "folded with its P_mid");
        assertEq(_seatView(x).bond, _tv().params.bond - _tv().params.penalties.mid);
        _fulfil(d);
        _assertState(HandState.Bet);
        _assertBoard("2c7d9h");
        assertEq(_hv().deckGen, 0, "the first deck");
        _checkDown();
        _assertState(HandState.Reveal);
        assertEq(_owes(x, false), 0, "the turn needs nothing more from it");
        _fulfilAll();
        _assertBoard("2c7d9hJs");
        _checkDown();
        assertEq(_owes(x, false), 0, "nor the river");
        _finish();
        _checkInvariants();
    }

    /// V15 (R, 4): late shares by a seat other than the recovered one; for some of the cards only;
    ///     a second time; after a helper's timeout started a new deck; in a hand without a
    ///     recovery: rejected.
    function test_V15_lateSharesRejected() public {
        (, uint8 x, uint8 a,) = _firstTierRecovery("p");
        uint64 late = _lateMask();
        _lateReverts(a, late, ITrustPoker.NotObligated.selector);
        _lateReverts(x, _flopMask(4), ITrustPoker.BadCardSet.selector);
        _lateShares();
        _lateReverts(x, late, ITrustPoker.NotObligated.selector);
        _finish();
        _checkInvariants();

        (, x, a,) = _firstTierRecovery("q");
        late = _lateMask();
        _fulfilOb(Obligation(a, ObligationKind.Recovery, _owes(a, true), false));
        _timeout(); // the other helper misses its recovery shares: a new deck
        _assertState(HandState.Redeal);
        _lateReverts(x, late, ITrustPoker.WrongState.selector);
        _finish();
        _checkInvariants();

        uint128[] memory st = new uint128[](4);
        (st[0], st[1], st[2], st[3]) = (500, 500, 500, 500);
        _openWith("r", st);
        _dealHand(_dealN(4));
        _act(3, Action.Fold, 0); // released
        _checkDown();
        _assertState(HandState.Reveal);
        assertEq(_hv().recoveredSeat, NONE);
        _lateReverts(3, _boardMask(4), ITrustPoker.NotObligated.selector);
        _finish();
        _checkInvariants();
    }

    /// V16 (R, 4): a contender of the first tier is the recovered seat; the designated contender
    ///     has not submitted; a helper of the first tier still owes its recovery shares when the
    ///     recovered seat delivers its late shares just before the tier's deadline. The helper owes
    ///     nothing; the last tier opens with a full deadline of its own; the designated contender's
    ///     shares are accepted until it, and the flop opens from the first deck.
    function test_V16_lateSharesOpenTheLastTier() public {
        (uint8 d,, uint8 a, uint8 b) = _firstTierRecovery("p");
        _fulfilOb(Obligation(a, ObligationKind.Recovery, _owes(a, true), false));
        assertEq(_recoverers(), _bit(b));
        vm.warp(_hv().deadline);
        vm.roll(vm.getBlockNumber() + 1);
        _lateShares();
        HandView memory h = _hv();
        assertEq(_recoverers(), 0, "the helper owes nothing");
        assertEq(h.tier, 6, "the last tier");
        assertEq(h.deadline, block.timestamp + _tv().params.timeouts.reveal, "a full deadline of its own");
        vm.warp(h.deadline);
        _fulfil(d);
        _assertState(HandState.Bet);
        _assertBoard("2c7d9h");
        assertEq(_hv().deckGen, 0);
        _finish();
        _checkInvariants();
    }
}
