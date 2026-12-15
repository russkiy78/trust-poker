// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {TrustPoker} from "../../src/TrustPoker.sol";
import {PlayChipsBank} from "../../src/PlayChipsBank.sol";
import {CardTable} from "../../src/CardTable.sol";
import {D0} from "../../src/core/Types.sol";
import {
    Point,
    TableParams,
    TableMode,
    SessionGrant,
    HandState,
    RedealStep,
    SeatStatus,
    TableView,
    HandView,
    Obligation
} from "../../src/interfaces/ITrustPokerTypes.sol";
import {LobbyRecords} from "../utils/LobbyRecords.sol";
import {AcceptAllSigma, AcceptAllShuffle} from "../utils/AcceptAllVerifier.sol";
import {TestG1} from "../utils/TestG1.sol";
import {Handler} from "./Handler.sol";

/// @notice Protocol section 13 invariants under random sequences of table and hand actions.
///         One 9-seat table, 12 players with session keys.
///         Default profile: a quick run; `FOUNDRY_PROFILE=ci` runs deeper.
///
///         Checked here on the state after every call: 1 (chip conservation, also of the bank),
///         2 (no deadlock: `timeout`/`settle` alone reach `Idle`), 8 (keys distinct, J = Σ pk of
///         the holders ≠ O), 9 (chain starts at D0), 12 (sessions never hold funds), 13 (grant
///         budgets), 16 (designation only with three or more contenders, of a contender), 18 (no
///         penalty pool in `Idle`), 19 (the set of open tables: the table is listed while a seat
///         is taken, once). Checked by the handler during the calls and asserted here through its
///         ghost counters: 3, 4, 5, 6, 7, 9, 10 (on every revealed card of a new deck), 12
///         (releases go to the owner), 13 (locks by operators), 15 (preparation calls leave the
///         current hand alone), 16 (the drawn contender), 18 (penalty recipients), 20 (recovery
///         obligations). Invariant 11 is covered by test/regression/. `failOne` drives hands into
///         community failures on purpose: on the resilient table (`InvariantsTest`) a single
///         offender's seat is recovered and a failure during the recovery starts a new deck; on the
///         strict table (`InvariantsStrictTest`) every community failure starts a new deck.
contract InvariantsTest is Test {
    /// @notice The table's mode (protocol §4.1); `InvariantsStrictTest` overrides it.
    function _mode() internal pure virtual returns (TableMode) {
        return TableMode.Resilient;
    }

    /// @notice The table's `dynamicPenalty` (protocol §4.1); `InvariantsDynamicTest` overrides it.
    function _dynamicPenalty() internal pure virtual returns (uint8) {
        return 0;
    }

    TrustPoker internal core;
    PlayChipsBank internal bank;
    Handler internal handler;
    uint256 internal tid;
    address internal treasury = makeAddr("treasury");

    function setUp() public {
        // Accepting verifiers: the fuzzer's decks carry any plaintext (also a non-card point); the
        // verifiers themselves are tested in test/verifiers/ and by every scenario.
        address sig = address(new AcceptAllSigma());
        address shf = address(new AcceptAllShuffle());
        CardTable cardTable = new CardTable();
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        bank = new PlayChipsBank(predicted, treasury);
        core = new TrustPoker(address(bank), address(cardTable), sig, shf);
        TableParams memory p;
        p.maxSeats = 9;
        p.smallBlind = 5;
        p.bigBlind = 10;
        p.minBuyIn = 20; // short stacks: all-ins, busts and side pots happen often
        p.maxBuyIn = 600;
        p.bond = 50; // = P_mid, the smallest bond protocol section 4.1 allows
        p.mode = _mode();
        p.dynamicPenalty = _dynamicPenalty();
        // With dynamic penalties the bond is at least a quarter of the largest buy-in (§4.1).
        if (p.dynamicPenalty != 0) p.bond = 150;
        SessionGrant memory noGrant;
        tid = core.createTable(p, noGrant, "");
        handler = new Handler(core, bank, tid);
        // Start every run from a full table (some seats through session grants), so the first
        // hand of a run has nine players; later hands shrink and grow with the random actions.
        for (uint256 i; i < 9; ++i) {
            handler.join(i, i, 100 + 50 * i, i % 3 == 0, 7 + i);
        }

        // Weights: joins, top-ups and sit-ins keep the table full (hands of up to 9 players);
        // `progress` drives the hands.
        bytes4[] memory selectors = new bytes4[](29);
        selectors[0] = Handler.join.selector;
        selectors[1] = Handler.join.selector;
        selectors[2] = Handler.join.selector;
        selectors[3] = Handler.join.selector;
        selectors[4] = Handler.leaveSeat.selector;
        selectors[5] = Handler.topUp.selector;
        selectors[6] = Handler.topUp.selector;
        selectors[7] = Handler.topUpBond.selector;
        selectors[8] = Handler.sitOut.selector;
        selectors[9] = Handler.sitIn.selector;
        selectors[10] = Handler.sitIn.selector;
        selectors[11] = Handler.evict.selector;
        selectors[12] = Handler.setOperator.selector;
        selectors[13] = Handler.revokeGrant.selector;
        selectors[14] = Handler.startHand.selector;
        selectors[15] = Handler.progress.selector;
        selectors[16] = Handler.progress.selector;
        selectors[17] = Handler.progress.selector;
        selectors[18] = Handler.progress.selector;
        selectors[19] = Handler.timeoutNow.selector;
        selectors[20] = Handler.badShares.selector;
        selectors[21] = Handler.warp.selector;
        selectors[22] = Handler.failOne.selector;
        selectors[23] = Handler.failOne.selector;
        selectors[24] = Handler.prepare.selector;
        selectors[25] = Handler.prepare.selector;
        selectors[26] = Handler.prepare.selector;
        selectors[27] = Handler.postToEnter.selector;
        selectors[28] = Handler.postToEnter.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// Inv. 1: every chip at the table is in the bank's custody; nothing is minted or burned
    /// (forfeited chips are in the treasury's free balance).
    function invariant_chipConservation() public view {
        TableView memory t = core.tableView(tid);
        HandView memory h = core.handView(tid);
        uint256 total = uint256(h.pot) + h.penaltyPool;
        if (h.state == HandState.Idle) assertEq(h.penaltyPool, 0, "inv 18: penalty pool in Idle");
        for (uint256 i; i < h.n; ++i) {
            total += h.players[i].frozen;
            if (h.state == HandState.Idle) assertEq(h.players[i].frozen, 0, "inv 23: frozen in Idle");
        }
        for (uint256 s; s < 9; ++s) {
            total += uint256(t.seats[s].stack) + t.seats[s].bond;
        }
        assertEq(total, bank.totalLocked(), "inv 1: table chips == bank custody");
        uint256 free;
        for (uint256 i; i < 12; ++i) {
            free += bank.balanceOf(handler.owners(i)) + bank.balanceOf(handler.sessions(i));
        }
        assertEq(
            free + bank.balanceOf(treasury) + bank.totalLocked(),
            handler.claimedTotal(),
            "inv 1: balances (treasury included) + custody == claimed"
        );
        assertEq(bank.balanceOf(treasury), bank.totalForfeited(), "10.4: forfeits are in the treasury");
    }

    /// Inv. 2: from any reachable state, `timeout()` and `settle()` alone reach `Idle`.
    function invariant_noDeadlock() public {
        uint256 ts = block.timestamp;
        uint256 bn = block.number;
        uint256 snap = vm.snapshotState();
        for (uint256 guard; guard < 40; ++guard) {
            HandView memory h = core.handView(tid);
            if (h.state == HandState.Idle) break;
            if (h.state == HandState.Settle) {
                core.settle(tid);
            } else {
                if (block.timestamp <= h.deadline) vm.warp(uint256(h.deadline) + 1);
                vm.roll(block.number + 1); // a later block than the one that opened the phase
                core.timeout(tid);
            }
        }
        assertEq(uint8(core.handView(tid).state), uint8(HandState.Idle), "inv 2: deadlock");
        invariant_chipConservation();
        vm.getRecordedLogs();
        vm.revertToState(snap);
        vm.warp(ts);
        vm.roll(bn);
    }

    /// Inv. 8 and 9 for the hand in progress; `J` is the key of the current deck's holders.
    function invariant_keysAndChain() public view {
        HandView memory h = core.handView(tid);
        if (h.state == HandState.Idle || h.state == HandState.KeyGen) return;
        if (h.state == HandState.Shuffle && h.shuffleRound == 0) assertEq(h.deckChain, D0, "inv 9");
        if (h.state == HandState.Redeal && h.redealStep == RedealStep.Shuffle && h.redealRound == 0) {
            assertEq(h.deckChain, D0, "inv 9: a new deck starts at D0");
        }
        Point memory sum = TestG1.O();
        for (uint256 i; i < h.n; ++i) {
            Point memory pk = h.players[i].pk;
            Point memory bpk = h.players[i].bpk;
            if (h.resilient) assertFalse(TestG1.eq(pk, bpk), "inv 8: hand key == board key");
            else assertTrue(TestG1.eq(bpk, TestG1.O()), "inv 8: a board key in a strict hand");
            for (uint256 j; j < i; ++j) {
                assertFalse(TestG1.eq(pk, h.players[j].pk), "inv 8: duplicate key");
                if (!h.resilient) continue;
                assertFalse(TestG1.eq(pk, h.players[j].bpk), "inv 8: a hand key equals a board key");
                assertFalse(TestG1.eq(bpk, h.players[j].pk), "inv 8: a board key equals a hand key");
                assertFalse(TestG1.eq(bpk, h.players[j].bpk), "inv 8: duplicate board key");
            }
            if (h.players[i].holder) sum = TestG1.add(TestG1.add(sum, pk), bpk);
            if (h.deckGen == 0) assertTrue(h.players[i].holder, "9.1: everyone holds the first deck");
            // A new deck is held by every participant that has not failed, folded or not.
            if (h.deckGen != 0 && h.state != HandState.Settle) {
                assertEq(
                    h.players[i].holder,
                    !h.players[i].penalized,
                    "9.1: new deck held by all that did not fail"
                );
            }
        }
        assertTrue(TestG1.eq(sum, h.J), "inv 8: J == sum of the holders' full keys");
        assertFalse(TestG1.eq(h.J, TestG1.O()), "inv 8: J != O");
    }

    /// Inv. 16 on the state: a designation exists exactly for the community cards of `Reveal` and
    /// `Runout` step 1 with three or more contenders; the designated seat is a contender; no tier
    /// before the last holds an obligation of it, the last tier only its own.
    function invariant_designation() public view {
        HandView memory h = core.handView(tid);
        uint256 c;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].folded) ++c;
        }
        bool community = h.state == HandState.Reveal || (h.state == HandState.Runout && h.runoutStep == 1);
        assertEq(
            h.designating, community && c >= 3, "6.11: designation exactly with three or more contenders"
        );
        if (!h.designating || h.designatedSeat == type(uint8).max) return;
        bool found;
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].seat == h.designatedSeat) {
                found = true;
                assertFalse(h.players[i].folded, "inv 16: the designated seat folded");
            }
        }
        assertTrue(found, "inv 16: the designated seat is in the hand");
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].fulfilled) continue;
            bool own = obs[k].seat == h.designatedSeat;
            if (h.tier != 6) assertFalse(own, "inv 16: the designated contender owes before the last tier");
            else assertTrue(own, "inv 16: the last tier holds another obligation");
        }
    }

    /// Inv. 12: sessions (operators) never hold funds. Inv. 13: no grant ever locked more than
    /// its budget, and the core's record matches the locks observed by the handler.
    function invariant_sessionsAndGrants() public view {
        for (uint256 i; i < 12; ++i) {
            assertEq(bank.balanceOf(handler.sessions(i)), 0, "inv 12: an operator holds funds");
        }
        uint256 n = handler.grantCount();
        for (uint256 k; k < n; ++k) {
            bytes32 gid = handler.grantIds(k);
            assertLe(core.grantSpent(gid), handler.maxLockOf(gid), "inv 13: grant budget exceeded");
            assertEq(core.grantSpent(gid), handler.operatorLocked(gid), "inv 13: spent != operator locks");
        }
    }

    /// Inv. 19 (§4.6): the table is in the set of open tables exactly while a seat is taken
    /// (joins, leaves at once and at the end of a hand, evictions, removals at the strike limit),
    /// and its record is its state.
    function invariant_openTables() public view {
        (, uint256 total, bytes memory entries) = core.openTables(0, 10);
        LobbyRecords.Record[] memory recs = LobbyRecords.decode(entries);
        TableView memory t = core.tableView(tid);
        HandView memory h = core.handView(tid);
        uint256 k;
        uint16 occupied;
        for (uint256 s; s < 9; ++s) {
            if (t.seats[s].status != SeatStatus.Empty) occupied |= uint16(1 << s);
        }
        if (occupied == 0) {
            assertEq(total, 0, "inv 19: a table nobody sits at is listed");
            assertEq(uint8(h.state), uint8(HandState.Idle), "4.6: a table nobody sits at is Idle");
            return;
        }
        assertEq(total, 1, "inv 19: the open table is listed once");
        assertEq(recs.length, 1, "4.6: one record");
        LobbyRecords.Record memory r = recs[0];
        assertEq(r.tableId, tid, "4.6: tableId");
        assertEq(r.handId, t.handId, "4.6: handId");
        assertEq(r.state, uint8(h.state), "4.6: state");
        assertEq(r.street, uint8(h.street), "4.6: street");
        assertEq(r.occupied, occupied, "4.6: occupied seats");
        for (uint256 s; s < 9; ++s) {
            if (occupied & (1 << s) == 0) continue;
            assertEq(
                (r.sittingOut >> s) & 1 == 1, t.seats[s].status == SeatStatus.SittingOut, "4.6: sitting out"
            );
            assertEq(r.owners[k++], t.seats[s].owner, "4.6: owners in seat order");
        }
    }

    /// Ghost checks made by the handler during the calls (inv. 3-7, 9, 10, 12, 13, 15, 16, 18, 20;
    /// legal calls succeed).
    function invariant_handlerGhosts() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
        assertEq(handler.unexpected(), 0, handler.lastUnexpected());
    }

    /// Statistics of the last run (shown with -vv).
    function afterInvariant() external {
        emit log_named_uint("hands settled", handler.outcomes(0));
        emit log_named_uint(
            "hands split (every remaining player failed at its hole cards)", handler.outcomes(1)
        );
        emit log_named_uint("hands cancelled", handler.outcomes(2));
        emit log_named_uint("hands voided by a protocol fault", handler.outcomes(3));
        emit log_named_uint("hands voided (every player left failed)", handler.outcomes(4));
        emit log_named_uint("showdowns and runouts", handler.showdowns());
        emit log_named_uint("grants", handler.grantCount());
        emit log_named_uint("largest hand (players)", handler.maxN());
        emit log_named_uint("recoveries started", handler.recoveriesStarted());
        emit log_named_uint("recovery submissions", handler.recoverySubmissions());
        emit log_named_uint("new decks started", handler.redealsStarted());
        emit log_named_uint("exclusion passes", handler.passesTested());
        emit log_named_uint("designations checked", handler.designationChecks());
        emit log_named_uint("prepared hands adopted", handler.adoptions());
        emit log_named_uint("players dealt in by posting", handler.posters());
        emit log_named_uint("penalty pools shared", handler.penaltyShares());
        emit log_named_uint("penalty pools forfeited", handler.penaltyForfeits());
        emit log_named_uint("amounts frozen", handler.freezes());
        emit log_named_uint("frozen amounts forfeited", handler.frozenForfeits());
    }
}

/// @notice The same invariants on a strict table (protocol §4.1): no escrow, and every community
///         failure starts a new deck.
contract InvariantsStrictTest is InvariantsTest {
    function _mode() internal pure override returns (TableMode) {
        return TableMode.Strict;
    }
}

/// @notice The same invariants on a resilient table with dynamic penalties (protocol §4.1, §8.12):
///         tiers by cover, frozen amounts returned or forfeited.
contract InvariantsDynamicTest is InvariantsTest {
    function _dynamicPenalty() internal pure override returns (uint8) {
        return 100;
    }
}
