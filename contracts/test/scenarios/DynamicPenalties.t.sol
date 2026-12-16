// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {Vm} from "forge-std/Test.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {IBank} from "../../src/interfaces/IBank.sol";
import {
    Point,
    HandState,
    Street,
    Action,
    HandView,
    TableParams,
    TableMode,
    TableInfo,
    Obligation,
    SeatStatus,
    ShareBatch
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Protocol section 15.15: dynamic penalties (sections 4.1, 6.11, 8.12). Tables: SB 5,
///         BB 10, buy-in 10 .. 1000, so the bond resolves to `⌈maxBuyIn / 4⌉ = 250`; P_mid 50.
///         Seats are 0 .. n − 1, so a seat is also its roster index; in a table's first hand the
///         button is at seat 0 and the first to act preflop is seat 3 (seat 0 with three players).
contract DynamicPenaltyScenarios is TableHarness {
    uint8 internal constant NONE = type(uint8).max;
    string internal constant BOARD = "2c7d9hJs3d";
    uint128 internal constant BOND = 250;
    uint128 internal constant P_MID = 50;
    uint8 internal constant TIER_ALL = 5;
    uint8 internal constant TIER_LAST = 6;

    // ------------------------------------------------------------------ helpers

    function _dynParams(uint8 alpha) internal pure returns (TableParams memory p) {
        p = _params();
        p.minBuyIn = 10;
        p.maxBuyIn = 1000;
        p.dynamicPenalty = alpha;
    }

    /// @notice A table with dynamic penalties `alpha` and players `<prefix>0 ..` at seats 0 .. with
    ///         `stacks`.
    function _table(string memory prefix, uint8 alpha, uint128[] memory stacks) internal {
        _createTable(_dynParams(alpha));
        for (uint256 i; i < stacks.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            _join(_player(string.concat(prefix, vm.toString(i))), uint8(i), stacks[i]);
        }
    }

    function _even(uint256 n, uint128 s) internal pure returns (uint128[] memory out) {
        out = new uint128[](n);
        for (uint256 i; i < n; ++i) {
            out[i] = s;
        }
    }

    function _four(uint128 a, uint128 b, uint128 c, uint128 d) internal pure returns (uint128[] memory out) {
        out = new uint128[](4);
        (out[0], out[1], out[2], out[3]) = (a, b, c, d);
    }

    /// @notice Hole cards by seat with the board `BOARD`; on it QQ (1) > 99 (5) > 88 (3) > 44 (4) >
    ///         AK (0) > 56 (2).
    function _deal(uint256 n) internal pure returns (Deal memory d) {
        string[6] memory h = ["AsKd", "QhQc", "5c6c", "8d8h", "4s4h", "Th9s"];
        d.holes = new string[](n);
        for (uint256 i; i < n; ++i) {
            d.holes[i] = h[i];
        }
        d.board = BOARD;
    }

    function _bit(uint8 seat) internal pure returns (uint16) {
        return uint16(1) << seat;
    }

    function _flop(uint256 n) internal pure returns (uint64) {
        return uint64(7) << (2 * n + 1);
    }

    /// @notice Preflop: the first to act raises to `to`, everyone else calls (all-in if short).
    function _raiseAndCall(uint128 to) internal {
        _act(_toActSeat(), Action.RaiseTo, to);
        while (_state() == HandState.Bet && _hv().street == Street.Preflop) {
            _call();
        }
    }

    /// @notice The designated contender, drawn (the harness moves past the opening block first).
    function _designated() internal returns (uint8 d) {
        _passDesignationBlock();
        d = _hv().designatedSeat;
        assertTrue(d != NONE, "a designated contender");
    }

    /// @notice The draw of section 6.11 with block hash `bh` among the candidates `cand`.
    function _drawAmong(bytes32 bh, uint16 cand) internal view returns (uint8) {
        HandView memory h = _hv();
        uint256 seed = uint256(keccak256(abi.encode(bh, tid, h.handId, h.deckGen, h.state, h.street)));
        uint256 c;
        for (uint256 i; i < h.n; ++i) {
            if ((cand >> i) & 1 == 1) ++c;
        }
        uint256 k = seed % c;
        for (uint256 i; i < h.n; ++i) {
            if ((cand >> i) & 1 == 0) continue;
            if (k == 0) return h.players[i].seat;
            --k;
        }
        revert("no candidate");
    }

    /// @notice Fixes the opening block's hash to `bh` and moves past it; returns the draw.
    function _drawWith(bytes32 bh, uint16 cand) internal returns (uint8 d) {
        uint64 b = _hv().phaseBlock;
        vm.roll(vm.getBlockNumber() + 1);
        vm.setBlockhash(b, bh);
        d = _drawAmong(bh, cand);
        assertEq(_hv().designatedSeat, d, "the draw among the candidates");
    }

    /// @notice Seats with an open obligation of the current phase or tier.
    function _openSeats() internal view returns (uint16 m) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (!obs[k].fulfilled) m |= _bit(obs[k].seat);
        }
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

    function _frozen(uint8 seat) internal view returns (uint128) {
        return _hv().players[seat].frozen;
    }

    /// @notice The rest of the hand: betting checked down, every obligation delivered, settled.
    function _finish() internal {
        for (uint256 guard; guard < 80; ++guard) {
            HandState s = _state();
            if (s == HandState.Idle) return;
            if (s == HandState.Bet) _checkDown();
            else if (s == HandState.Settle) _settle();
            else _fulfilAll();
        }
        revert("hand did not finish");
    }

    /// @notice The rest of the hand up to `Settle`.
    function _untilSettle() internal {
        for (uint256 guard; guard < 80; ++guard) {
            HandState s = _state();
            if (s == HandState.Settle) return;
            if (s == HandState.Bet) _checkDown();
            else _fulfilAll();
        }
        revert("no settlement");
    }

    function _expectInvalidParams(TableParams memory p) internal {
        vm.expectRevert(ITrustPoker.InvalidParams.selector);
        core.createTable(p, _noGrant(), "");
    }

    // ------------------------------------------------------------------ M1, M19: parameters

    /// M1: `dynamicPenalty` 0, 50, 75 and 100 at a resilient table are accepted and reported by
    ///     `tableInfos`; 50 at a strict table, 25 and 101 are rejected; the host's rules of a private
    ///     table leave `dynamicPenalty` unchanged.
    function test_M1_dynamicPenaltyParameter() public {
        uint8[4] memory ok = [0, 50, 75, 100];
        uint256[] memory ids = new uint256[](4);
        for (uint256 k; k < 4; ++k) {
            ids[k] = _createTable(_dynParams(ok[k]));
        }
        TableInfo[] memory infos = core.tableInfos(ids);
        for (uint256 k; k < 4; ++k) {
            assertEq(infos[k].dynamicPenalty, ok[k], "reported by tableInfos");
            assertEq(core.tableView(ids[k]).params.dynamicPenalty, ok[k]);
        }
        TableParams memory p = _dynParams(50);
        p.mode = TableMode.Strict;
        _expectInvalidParams(p);
        _expectInvalidParams(_dynParams(25));
        _expectInvalidParams(_dynParams(101));
        // A private table: the host's rules change bots and chat, never the dynamic penalty.
        p = _dynParams(75);
        p.inviteSigner = makeAddr("signer");
        uint256 priv = _createTable(p);
        core.setTableRules(priv, 2, 1, true);
        assertEq(core.tableView(priv).params.dynamicPenalty, 75, "unchanged by the host's rules");
        assertEq(core.tableView(priv).params.maxMediumBots, 2);
        _checkInvariants();
    }

    /// M19: the bond of a table with dynamic penalties (`maxBuyIn = 100·BB`): 0 resolves to
    ///      `25·BB`; `25·BB` and `60·BB` are accepted, `24·BB` rejected; with `maxBuyIn = 30·BB` 0
    ///      resolves to `10·BB`. Without dynamic penalties 0 resolves to `10·BB`, and every bond
    ///      from `P_mid` up is accepted.
    function test_M19_bondOfDynamicTables() public {
        TableParams memory p = _dynParams(100);
        assertEq(core.tableView(_createTable(p)).params.bond, 250, "0 resolves to 25 BB");
        p.bond = 250;
        assertEq(core.tableView(_createTable(p)).params.bond, 250, "25 BB accepted");
        p.bond = 600;
        assertEq(core.tableView(_createTable(p)).params.bond, 600, "60 BB accepted");
        p.bond = 240;
        _expectInvalidParams(p);
        p.bond = 0;
        p.maxBuyIn = 300;
        assertEq(core.tableView(_createTable(p)).params.bond, 100, "a small maxBuyIn: 10 BB");
        p = _dynParams(0);
        assertEq(core.tableView(_createTable(p)).params.bond, 100, "no dynamic penalties: 10 BB");
        p.bond = 50;
        assertEq(core.tableView(_createTable(p)).params.bond, 50, "P_mid accepted");
        p.bond = 240;
        assertEq(core.tableView(_createTable(p)).params.bond, 240);
        _checkInvariants();
    }

    // ------------------------------------------------------------------ M2 .. M4, M15: candidates and tiers

    /// M2 (R, 4): `α = 100`, a flop reveal where every contender covers `L`: the draw is among all
    ///     four, as at a table without dynamic penalties.
    function test_M2_everyoneCoversDrawAmongAll() public {
        _table("p", 100, _even(4, 500));
        _dealHand(_deal(4));
        _checkDown(); // limped: pot 40
        _assertState(HandState.Reveal);
        assertEq(_hv().liability, P_MID, "L = max(P_mid, pot)");
        uint8 d = _drawWith(keccak256("M2"), 0xf);
        HandView memory h = _hv();
        for (uint8 s; s < 4; ++s) {
            assertEq(h.players[s].cover, 4, "every contender covers L");
        }
        assertEq(h.tier, TIER_ALL, "one tier before the designated contender");
        assertEq(_openSeats(), 0xf & ~_bit(d));
        _fulfilAllBut(d);
        assertEq(_hv().tier, TIER_LAST);
        _finish();
        _checkInvariants();
    }

    /// M3 (R, 4): `α = 100`; one contender all-in for less, its `bond + stack < L`; the three
    ///     others cover `L`: the draw is among the three; the short contender submits in the first
    ///     tier, the two covering contenders not drawn in the second, the designated one last.
    function test_M3_shortContenderFirst() public {
        _table("p", 100, _four(100, 500, 500, 500));
        _dealHand(_deal(4));
        _raiseAndCall(100); // seat 0 calls all-in: pot 400
        _assertState(HandState.Reveal);
        assertEq(_hv().liability, 400);
        uint8 d = _drawWith(keccak256("M3"), 0xe);
        HandView memory h = _hv();
        assertEq(h.players[0].cover, 2, "bond 250 of L 400: two quarters");
        assertEq(h.tier, 1 + 2, "the first tier: cover 2");
        assertEq(_openSeats(), _bit(0), "the short contender alone");
        _sharesOutside(d == 1 ? 2 : 1);
        _fulfil(0);
        assertEq(_hv().tier, 1 + 4, "the second tier: cover 4");
        assertEq(_openSeats(), 0xe & ~_bit(d), "the covering contenders not drawn");
        _fulfilAllBut(d);
        assertEq(_hv().tier, TIER_LAST);
        assertEq(_openSeats(), _bit(d));
        _finish();
        _checkInvariants();
    }

    /// @notice A share of `seat` outside its tier is rejected.
    function _sharesOutside(uint8 seat) internal {
        uint64 mask = _flop(_hv().n);
        address op = seated[tid][seat].op;
        uint256 snap = vm.snapshotState();
        _passDesignationBlock();
        ShareBatch[] memory b = _batches(seat, mask); // before the prank: precompile calls consume it
        vm.prank(op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitShares(tid, b);
        vm.revertToState(snap);
    }

    /// M4 (R, 4): `α = 100`; no contender covers a quarter of `L`, one of them a chip above the
    ///     others: the draw is among all four. Another hand: one contender covers two quarters, two
    ///     cover one and one none: the one with two quarters is designated.
    function test_M4_drawWhenNobodyCovers() public {
        _table("p", 100, _four(300, 300, 300, 301));
        _dealHand(_deal(4));
        _raiseAndCall(300); // seat 3 keeps one chip: betting is closed
        _assertState(HandState.Runout);
        assertEq(_hv().liability, 1200);
        uint8 d = _drawWith(keccak256("M4"), 0xf);
        for (uint8 s; s < 4; ++s) {
            assertEq(_hv().players[s].cover, 0, "250 or 251 of 1200: no quarter");
        }
        assertEq(_openSeats(), 0xf & ~_bit(d), "one tier for the three others");
        _finish();
        _checkInvariants();

        _table("q", 100, _four(300, 360, 360, 650));
        _dealHand(_deal(4));
        _raiseAndCall(300); // seats 1, 2 and 3 keep 60, 60 and 350
        _assertState(HandState.Reveal);
        assertEq(_hv().liability, 1200);
        _passDesignationBlock();
        HandView memory h = _hv();
        (uint8 c0, uint8 c1, uint8 c2, uint8 c3) =
            (h.players[0].cover, h.players[1].cover, h.players[2].cover, h.players[3].cover);
        assertEq(c0, 0);
        assertEq(c1, 1);
        assertEq(c2, 1);
        assertEq(c3, 2);
        assertEq(h.designatedSeat, 3, "the only candidate: two quarters");
        assertEq(h.tier, 1, "the first tier: cover 0");
        assertEq(_openSeats(), _bit(0));
        _fulfil(0);
        assertEq(_hv().tier, 2, "then cover 1");
        assertEq(_openSeats(), _bit(1) | _bit(2));
        _fulfil(1);
        _fulfil(2);
        assertEq(_hv().tier, TIER_LAST, "no cover-2 tier left: the designated seat");
        _finish();
        _checkInvariants();
    }

    /// M15 (R, 6): `α = 100`, a flop reveal: a timeout-folded holder and five contenders covering
    ///      0, 2, 2, 4 and 4 quarters of `L`. Phase A: the release. Phase B in four tiers, each with
    ///      its own deadline: cover 0; the two with cover 2; the covering contender not drawn; the
    ///      designated one. A share outside its tier is rejected.
    function test_M15_tiersByCover() public {
        uint128[] memory s = new uint128[](6);
        (s[0], s[1], s[2], s[3], s[4], s[5]) = (600, 600, 1000, 500, 1000, 202);
        _table("p", 100, s);
        _dealHand(_deal(6));
        assertEq(_toActSeat(), 3);
        _timeout(); // seat 3 times out facing the big blind: folded, its release owed
        _act(4, Action.RaiseTo, 202);
        _act(5, Action.Call, 0); // all-in
        _act(0, Action.Call, 0);
        _act(1, Action.Call, 0);
        _act(2, Action.Call, 0);
        _assertState(HandState.Reveal);
        assertEq(_hv().liability, 1010);
        uint8 d = _drawWith(keccak256("M15"), _bit(2) | _bit(4));
        uint8 other = d == 2 ? 4 : 2;
        HandView memory h = _hv();
        assertEq(h.players[5].cover, 0, "250 of 1010");
        assertEq(h.players[0].cover, 2, "648 of 1010");
        assertEq(h.players[1].cover, 2);
        assertEq(h.players[2].cover, 4, "1048 of 1010");
        assertEq(h.players[4].cover, 4);
        uint32 reveal = _tv().params.timeouts.reveal;
        // Phase A: the folded holder's release.
        assertEq(h.sharePhase, 1);
        assertEq(_openSeats(), _bit(3));
        _sharesOutside(5);
        vm.warp(block.timestamp + 7);
        _fulfil(3);
        // Tier: cover 0.
        assertEq(_hv().tier, 1);
        assertEq(_openSeats(), _bit(5));
        assertEq(_hv().deadline, block.timestamp + reveal, "its own deadline");
        _sharesOutside(0);
        vm.warp(block.timestamp + 7);
        _fulfil(5);
        // Tier: cover 2, in any order.
        assertEq(_hv().tier, 3);
        assertEq(_openSeats(), _bit(0) | _bit(1));
        assertEq(_hv().deadline, block.timestamp + reveal, "its own deadline");
        _sharesOutside(other);
        _fulfil(1);
        vm.warp(block.timestamp + 7);
        _fulfil(0);
        // Tier: cover 4 without the designated seat.
        assertEq(_hv().tier, 5);
        assertEq(_openSeats(), _bit(other));
        assertEq(_hv().deadline, block.timestamp + reveal, "its own deadline");
        _sharesOutside(d);
        vm.warp(block.timestamp + 7);
        _fulfil(other);
        // The last tier.
        assertEq(_hv().tier, TIER_LAST);
        assertEq(_openSeats(), _bit(d));
        assertEq(_hv().deadline, block.timestamp + reveal, "its own deadline");
        _fulfil(d);
        _assertState(HandState.Bet);
        assertEq(_board()[0], _c("2c"));
        _finish();
        _checkInvariants();
    }

    // ------------------------------------------------------------------ M5 .. M11, M14, M16 .. M18: freeze

    /// M5 (R, 4): the designated contender misses its tier on the flop, the hand's first failure:
    ///     `P_mid` into the pool and `L − P_mid` frozen, bond first, then stack; recovery; the flop
    ///     opens from the first deck; at the end of the hand the frozen amount returns to bond and
    ///     stack as taken, and the pool is shared as in C1.
    function test_M5_designatedFrozenAndReturned() public {
        _table("p", 100, _even(4, 500));
        _dealHand(_deal(4));
        _raiseAndCall(100); // pot 400
        uint8 d = _designated();
        _fulfilAllBut(d);
        assertEq(_hv().tier, TIER_LAST);
        uint64 handId = _hv().handId;
        _warpPastDeadline();
        vm.expectEmit(address(core));
        emit ITrustPoker.Frozen(tid, handId, d, 200, 150, uint32(_flop(4)));
        vm.prank(stranger);
        core.timeout(tid);
        _drainLogs();
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, d, "recovered");
        assertEq(h.players[d].frozen, 350, "L - P_mid");
        assertFalse(h.players[d].frozenBurned);
        assertEq(_seatView(d).bond, 0, "P_mid, then 200 from the bond");
        assertEq(_seatView(d).stack, 250, "the other 150 from the stack");
        assertEq(h.penaltyPool, P_MID, "the frozen amount is no part of the pool");
        _fulfilAll();
        _assertState(HandState.Bet);
        assertEq(_board()[0], _c("2c"), "the flop of the first deck");
        assertEq(_hv().deckGen, 0);
        _untilSettle();
        vm.expectEmit(address(core));
        emit ITrustPoker.FrozenSettled(tid, handId, d, 350, false);
        _settle();
        assertEq(_seatView(d).bond, 200, "returned to the bond as taken");
        assertEq(_seatView(d).stack, 400, "and to the stack");
        assertEq(bank.totalBurned(), 0);
        uint256 others;
        for (uint8 s; s < 4; ++s) {
            if (s != d) others += _stack(s);
        }
        assertEq(others, 3 * 400 + 400 + P_MID, "the pot and the pool go to the three others");
        _checkInvariants();
    }

    /// M6 (R, 5): a folded seat recovered on the flop; on the turn the designated contender misses
    ///     its tier: no recovery, a new deck; at the end of the hand its frozen amount is burned
    ///     (`totalBurned` grows by it, no balance does); with its bond short it sits out.
    function test_M6_secondFailureBurns() public {
        _table("p", 100, _even(5, 500));
        _dealHand(_deal(5));
        _act(3, Action.RaiseTo, 100);
        _timeout(); // seat 4 folds unreleased
        _call();
        _call();
        _call();
        _assertState(HandState.Reveal);
        _timeout(); // seat 4 misses its release in phase A: recovered
        assertEq(_hv().recoveredSeat, 4);
        assertEq(_frozen(4), 0, "a folded holder: nothing frozen");
        _fulfilAll();
        _assertState(HandState.Bet);
        _checkDown();
        _assertState(HandState.Reveal);
        assertEq(uint8(_hv().street), uint8(Street.Turn));
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout(); // the second failure of the hand
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertEq(h.players[d].frozen, 350);
        assertTrue(h.players[d].frozenBurned, "the new deck replaces the turn");
        uint256 before = bank.totalBurned();
        _untilSettle();
        core.settle(tid);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _checkLogs(logs);
        // The burn is the bank's only call of the settlement and comes after every state change,
        // `Idle` included; it credits no balance.
        uint256 idleAt = type(uint256).max;
        uint256 burnAt = type(uint256).max;
        for (uint256 k; k < logs.length; ++k) {
            bytes32 sig = logs[k].topics[0];
            if (logs[k].emitter == address(core) && sig == ITrustPoker.StateChanged.selector) {
                (HandState s,,) = abi.decode(logs[k].data, (HandState, Street, uint64));
                if (s == HandState.Idle) idleAt = k;
            } else if (logs[k].emitter == address(bank)) {
                assertEq(sig, IBank.Burned.selector, "the bank only burns");
                assertEq(abi.decode(logs[k].data, (uint256)), 350);
                burnAt = k;
            }
        }
        assertLt(idleAt, burnAt, "the burn follows Idle");
        assertTrue(burnAt != type(uint256).max, "burned");
        assertEq(bank.totalBurned() - before, 350, "burned");
        assertEq(_seatView(d).bond, 0);
        assertEq(uint8(_seatView(d).status), uint8(SeatStatus.SittingOut), "bond short: sits out");
        _checkInvariants();
    }

    /// M7 (R, 5): one player folded; the designated contender misses its tier on the flop; during
    ///     the recovery the folded helper misses its recovery shares: a new deck replaces the flop,
    ///     the designated contender's frozen amount is burned, the folded helper pays `P_mid`
    ///     only. Another hand: a contender misses its recovery shares instead: it has its own
    ///     amount frozen and burned as well.
    function test_M7_brokenRecoveryBurns() public {
        _m7Hand("p", true);
        _m7Hand("q", false);
    }

    function _m7Hand(string memory prefix, bool foldedFails) internal {
        _table(prefix, 100, _even(5, 500));
        _dealHand(_deal(5));
        _act(3, Action.RaiseTo, 100);
        _act(4, Action.Fold, 0); // released
        _call();
        _call();
        _call();
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout(); // recovered, 350 frozen
        assertEq(_frozen(d), 350);
        uint256 before = bank.totalBurned();
        uint8 x;
        if (foldedFails) {
            x = 4;
            assertEq(_hv().sharePhase, 1, "phase A: the folded helper's recovery shares");
            _timeout();
            assertEq(_frozen(4), 0, "the folded helper pays P_mid only");
            assertEq(_seatView(4).bond, BOND - P_MID);
        } else {
            _recover(4); // phase A
            uint8 d2 = _designated();
            x = _contendersBut(d2)[0];
            _fulfilAllBut(x);
            _timeout(); // a contender misses its recovery shares
            assertEq(_frozen(x), 350, "three contenders, the failing one counted");
            assertTrue(_hv().players[x].frozenBurned);
        }
        _assertState(HandState.Redeal);
        assertTrue(_hv().players[d].frozenBurned, "the new deck replaces the flop");
        _finish();
        assertEq(bank.totalBurned() - before, foldedFails ? 350 : 700, "burned");
        _checkInvariants();
    }

    /// M8 (R, 5): the designated contender misses its tier on the flop and is recovered, the flop
    ///     opens; on the turn another contender fails: a new deck for turn and river; the flop's
    ///     frozen amount is returned; the turn's offender has its own amount frozen and burned.
    function test_M8_revealedWithheldCardsReturn() public {
        _table("p", 100, _even(5, 500));
        _dealHand(_deal(5));
        _raiseAndCall(100); // pot 500
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout();
        assertEq(_frozen(d), 450, "L - P_mid");
        _fulfilAll();
        _assertState(HandState.Bet);
        _checkDown();
        uint8 d2 = _designated();
        _fulfilAllBut(d2);
        _timeout();
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertFalse(h.players[d].frozenBurned, "the flop was revealed");
        assertTrue(h.players[d2].frozenBurned, "the turn is replaced");
        assertEq(h.players[d2].frozen, 450);
        uint256 before = bank.totalBurned();
        _finish();
        assertEq(bank.totalBurned() - before, 450, "the turn's amount only");
        assertEq(_seatView(d).bond, 200, "returned");
        assertEq(_seatView(d).stack, 400);
        _checkInvariants();
    }

    /// M9 (R, 4): `L − P_mid` above what a failing contender's bond holds after `P_mid`, and above
    ///     its bond and stack together: the rest from its stack, never more than it holds; the
    ///     return goes back to bond and stack as taken.
    function test_M9_freezeNeverExceedsHoldings() public {
        _table("p", 100, _four(300, 1000, 1000, 1000));
        _dealHand(_deal(4));
        _raiseAndCall(300); // pot 1200: L - P_mid = 1150
        _assertState(HandState.Reveal);
        uint8 d = _designated();
        assertTrue(d != 0, "seat 0 (all-in, cover 0) is no candidate");
        _fulfilAllBut(d);
        _timeout();
        assertEq(_frozen(d), 200 + 700, "everything it holds");
        assertEq(_seatView(d).bond, 0);
        assertEq(_seatView(d).stack, 0);
        _finish();
        assertEq(_seatView(d).bond, 200, "returned to the bond");
        assertEq(_seatView(d).stack, 700, "and to the stack");
        _checkInvariants();
    }

    /// M10 (R, 3): `Runout` with three all-in players, none covering `L`; the designated contender
    ///      misses its board shares: what its bond holds after `P_mid` is frozen; recovery; the
    ///      board completes from the first deck; returned at settlement.
    function test_M10_allInRunoutFreezesTheBond() public {
        _table("p", 100, _even(3, 300));
        _dealHand(_deal(3));
        _raiseAndCall(300);
        _assertState(HandState.Runout);
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout();
        assertEq(_hv().recoveredSeat, d);
        assertEq(_frozen(d), 200, "the bond after P_mid");
        _fulfilAll();
        _assertState(HandState.Settle);
        assertEq(_board()[4], _c("3d"), "the board of the first deck");
        _settle();
        assertEq(_seatView(d).bond, 200, "returned");
        assertEq(_frozen(d), 0);
        _checkInvariants();
    }

    /// M11 (R, 4): a frozen amount, then a protocol fault in the same reveal: returned. A frozen
    ///      amount lost by a new deck, then a protocol fault in it: still burned.
    function test_M11_protocolFaultAfterFreeze() public {
        _useAcceptingShuffle();
        _table("p", 100, _even(4, 500));
        _startHand();
        _submitKeys();
        Point[] memory holes = new Point[](8);
        for (uint256 k; k < 8; ++k) {
            holes[k] = TestG1.mulG(k + 1);
        }
        Point[5] memory board =
            [TestG1.mulG(20), TestG1.mulG(53), TestG1.mulG(22), TestG1.mulG(23), TestG1.mulG(24)];
        _shufflePoints(holes, board); // the second flop card is not a card
        _fulfilAll();
        _raiseAndCall(100);
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout();
        assertEq(_frozen(d), 350);
        uint256 before = bank.totalBurned();
        _fulfilAll(); // the recovered flop opens: 53·G is no card
        _assertState(HandState.Idle);
        assertEq(bank.totalBurned(), before, "returned, nothing burned");
        assertEq(_seatView(d).bond, 200);
        assertEq(_seatView(d).stack, 500, "the contribution back, the frozen amount back");
        _checkInvariants();

        _table("q", 100, _even(4, 500));
        _startHand();
        _submitKeys();
        _shufflePoints(
            holes, [TestG1.mulG(20), TestG1.mulG(21), TestG1.mulG(22), TestG1.mulG(23), TestG1.mulG(24)]
        );
        _fulfilAll();
        _raiseAndCall(100);
        d = _designated();
        uint8[] memory u = _contendersBut(d);
        _fulfil(u[0]);
        _timeout(); // two contenders of the first tier fail: a new deck
        _assertState(HandState.Redeal);
        assertTrue(_hv().players[u[1]].frozenBurned && _hv().players[u[2]].frozenBurned);
        Point[] memory tops = new Point[](9);
        for (uint256 k; k < 9; ++k) {
            tops[k] = TestG1.mulG(k == 0 ? 53 : 30 + k);
        }
        _redealRigged(tops);
        before = bank.totalBurned();
        _exclude();
        _fulfilAll(); // the new flop: 53·G is no card
        _assertState(HandState.Idle);
        assertEq(bank.totalBurned() - before, 700, "both amounts still burned");
        _checkInvariants();
    }

    /// M12 (R): `α = 100`: a folded holder's missed release, a folded helper's missed recovery
    ///      shares, a contender's failure with two contenders, a hand of two players; and a
    ///      contender's failure at a table without dynamic penalties: `P_mid` only, nothing frozen.
    function test_M12_noFreezeOutsideTheRule() public {
        // Folded holder (release), then folded helper (recovery shares); three contenders.
        _table("p", 100, _even(5, 500));
        _dealHand(_deal(5));
        _timeout(); // seat 3 folds unreleased
        _act(4, Action.Fold, 0); // released
        _act(0, Action.RaiseTo, 100);
        _call();
        _call();
        _assertState(HandState.Reveal);
        assertTrue(_hv().designating, "three contenders");
        _timeout(); // seat 3 misses its release: recovered
        assertEq(_frozen(3), 0);
        assertEq(_hv().sharePhase, 1, "phase A: seat 4's recovery shares");
        _timeout(); // seat 4 misses them: a new deck
        assertEq(_frozen(4), 0);
        _assertState(HandState.Redeal);
        _finish();
        _checkInvariants();

        // A contender's failure with two contenders in the hand.
        _table("q", 100, _even(3, 500));
        _dealHand(_deal(3));
        _act(0, Action.Fold, 0);
        _act(1, Action.RaiseTo, 100);
        _call();
        _assertState(HandState.Reveal);
        assertFalse(_hv().designating);
        _fulfil(1);
        _timeout(); // seat 2 fails
        assertEq(_frozen(2), 0, "two contenders: nothing frozen");
        _finish();
        _checkInvariants();

        // A hand of two players.
        _table("r", 100, _even(2, 500));
        _dealHand(_deal(2));
        _raiseAndCall(100);
        _fulfil(0);
        _timeout();
        assertEq(_frozen(1), 0, "two players: nothing frozen");
        _finish();
        _checkInvariants();

        // No dynamic penalties.
        _table("s", 0, _even(4, 500));
        _dealHand(_deal(4));
        _raiseAndCall(100);
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout();
        assertEq(_frozen(d), 0, "no dynamic penalties: nothing frozen");
        assertEq(_hv().liability, 0);
        _finish();
        _checkInvariants();
    }

    /// M14 (R, 5): the designated contender misses its tier on the flop and delivers its shares
    ///      late while the recovery runs; a helper sends no recovery shares: the recovery ends and
    ///      the helper owes nothing; the flop opens from the first deck; the frozen amount is
    ///      returned at the end of the hand.
    function test_M14_lateSharesReturnTheAmount() public {
        _table("p", 100, _even(5, 500));
        _dealHand(_deal(5));
        _raiseAndCall(100);
        uint8 d = _designated();
        _fulfilAllBut(d);
        _timeout();
        assertEq(_frozen(d), 450);
        uint8 helper = _contendersBut(NONE)[0];
        assertTrue(_openSeats() & _bit(helper) != 0, "the helper owes recovery shares");
        _lateShares();
        _assertState(HandState.Bet);
        assertEq(_board()[0], _c("2c"), "the flop of the first deck");
        assertEq(_hv().recoveredSeat, d, "still the recovered seat");
        _finish();
        assertEq(_seatView(d).bond, 200, "returned");
        assertEq(_seatView(d).stack, 400);
        assertEq(bank.totalBurned(), 0);
        _checkInvariants();
    }

    /// M16 (R, 4): a contender of an earlier tier misses its flop shares, the hand's first failure:
    ///      `P_mid` and `min(L − P_mid, what it holds)` frozen; recovery with the tiers opened again
    ///      among the three left; the flop opens from the first deck; returned at the end.
    function test_M16_earlierTierFrozen() public {
        _table("p", 100, _even(4, 500));
        _dealHand(_deal(4));
        _raiseAndCall(100);
        uint8 d = _designated();
        uint8[] memory u = _contendersBut(d);
        _fulfil(u[1]);
        _fulfil(u[2]);
        _timeout(); // u[0] misses the first tier
        HandView memory h = _hv();
        assertEq(h.recoveredSeat, u[0]);
        assertEq(h.players[u[0]].frozen, 350);
        assertEq(h.designatedSeat, d, "the designation stays");
        assertEq(h.tier, TIER_ALL, "phase B again from its first tier");
        assertEq(_openSeats(), _bit(u[1]) | _bit(u[2]), "the two other helpers");
        _fulfilAllBut(d);
        assertEq(_hv().tier, TIER_LAST);
        _fulfilAll();
        _assertState(HandState.Bet);
        assertEq(_board()[0], _c("2c"));
        _finish();
        assertEq(_seatView(u[0]).bond, 200);
        assertEq(_seatView(u[0]).stack, 400);
        _checkInvariants();
    }

    /// M17 (R, 5): one player folded. The designated contender and a contender of the tier before
    ///      it wait until the others of that tier have delivered; that contender misses its shares;
    ///      the folded helper then misses its recovery shares: a new deck replaces the flop; the
    ///      contender's frozen amount is burned; the folded helper pays `P_mid` only; the
    ///      designated contender, which missed nothing, pays nothing.
    function test_M17_waitingPartnerBurns() public {
        _table("p", 100, _even(5, 500));
        _dealHand(_deal(5));
        _act(3, Action.RaiseTo, 100);
        _act(4, Action.Fold, 0); // released
        _call();
        _call();
        _call();
        uint8 d = _designated();
        uint8[] memory u = _contendersBut(d);
        _fulfil(u[1]);
        _fulfil(u[2]);
        _timeout(); // u[0] waited and fails
        assertEq(_frozen(u[0]), 350);
        uint256 before = bank.totalBurned();
        _timeout(); // the folded helper misses its recovery shares in phase A
        _assertState(HandState.Redeal);
        assertTrue(_hv().players[u[0]].frozenBurned);
        assertEq(_frozen(4), 0);
        _finish();
        assertEq(bank.totalBurned() - before, 350);
        assertEq(_seatView(4).bond, BOND - P_MID, "the folded helper: P_mid only");
        assertEq(_seatView(d).bond, BOND, "the designated contender pays nothing");
        assertEq(_seatView(d).strikes, 0);
        _checkInvariants();
    }

    /// M18 (R, 4): two contenders of one tier miss the same flop reveal. With four contenders: no
    ///      recovery, a new deck among the two left, both amounts burned. With three: one player
    ///      left, `Settle`, both amounts returned.
    function test_M18_twoFailAtOnce() public {
        _table("p", 100, _even(4, 500));
        _dealHand(_deal(4));
        _raiseAndCall(100);
        uint8 d = _designated();
        uint8[] memory u = _contendersBut(d);
        _fulfil(u[0]);
        _timeout();
        _assertState(HandState.Redeal);
        assertEq(_frozen(u[1]), 350);
        assertEq(_frozen(u[2]), 350);
        assertTrue(_hv().players[u[1]].frozenBurned && _hv().players[u[2]].frozenBurned);
        uint256 before = bank.totalBurned();
        _finish();
        assertEq(bank.totalBurned() - before, 700, "both burned");
        _checkInvariants();

        _table("q", 100, _even(3, 500));
        _dealHand(_deal(3));
        _raiseAndCall(100); // pot 300: L - P_mid = 250
        d = _designated();
        u = _contendersBut(d);
        _timeout(); // both contenders of the first tier fail
        _assertState(HandState.Settle);
        for (uint256 k; k < 2; ++k) {
            assertEq(_frozen(u[k]), 250, "200 from the bond, 50 from the stack");
            assertEq(_seatView(u[k]).bond, 0);
            assertEq(_seatView(u[k]).stack, 350);
        }
        before = bank.totalBurned();
        _settle();
        assertEq(bank.totalBurned(), before, "both returned");
        for (uint256 k; k < 2; ++k) {
            assertEq(_seatView(u[k]).bond, 200);
            assertEq(_seatView(u[k]).stack, 400);
        }
        assertEq(_stack(d), 400 + 300 + 2 * P_MID, "the pot and both penalties");
        _checkInvariants();
    }
}
