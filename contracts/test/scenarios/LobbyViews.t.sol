// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {LobbyRecords} from "../utils/LobbyRecords.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    TableParams,
    TableInfo,
    TableView,
    HandState,
    Street,
    Action,
    BotKind
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Lobby views (protocol §4.6): scenarios S28–S31 of section 15.6. Every test ends
///         with `_checkInvariants`, which checks invariant 19 for every table.
contract LobbyViewsScenarios is TableHarness {
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant INVITE_TYPEHASH = keccak256("Invite(uint256 tableId,address player)");
    uint256 internal constant SIGNER_KEY = 0x5161;

    // ------------------------------------------------------------------ helpers

    function _invite(uint256 tableId, address player) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("TrustPoker"), keccak256("1"), block.chainid, address(core))
        );
        bytes32 digest = keccak256(
            abi.encodePacked(hex"1901", domain, keccak256(abi.encode(INVITE_TYPEHASH, tableId, player)))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, digest);
        return abi.encodePacked(r, s, v);
    }

    function _records() internal view returns (LobbyRecords.Record[] memory) {
        (,, bytes memory entries) = core.openTables(0, type(uint256).max);
        return LobbyRecords.decode(entries);
    }

    /// @notice How often table `id` is listed by `openTables`.
    function _listed(uint256 id) internal view returns (uint256 n) {
        LobbyRecords.Record[] memory recs = _records();
        for (uint256 r; r < recs.length; ++r) {
            if (recs[r].tableId == id) ++n;
        }
    }

    function _leave(uint8 seat) internal {
        vm.prank(seated[tid][seat].owner);
        core.leaveTable(tid);
    }

    // ------------------------------------------------------------------ S28

    /// S28: a table enters the set with its first seat and leaves it with its last, once each time.
    function test_S28_firstJoinOpensLastLeaveCloses() public {
        _createTable(_params());
        (, uint256 total,) = core.openTables(0, 10);
        assertEq(total, 0, "a new table is not open");
        _join(_player("alice"), 0, 500);
        assertEq(_listed(tid), 1, "first join");
        _join(_player("bob"), 1, 500);
        assertEq(_listed(tid), 1, "second join: still once");
        _leave(0);
        assertEq(_listed(tid), 1, "one player left");
        _leave(1);
        assertEq(_listed(tid), 0, "the last leave closes it");
        _join(_player("carol"), 4, 500);
        assertEq(_listed(tid), 1, "a new join opens it again");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ S29

    /// S29: three open tables lose their last seats in three ways: B by `evict` (A and C stay, each
    ///      once: the last entry moved into B's place), C by removal at the strike limit (both
    ///      players miss their keys at a table with a limit of 1), A by the leaves its two players
    ///      asked for during a hand, executed when the hand ends. Each leaves the set in that
    ///      transaction.
    function test_S29_lastSeatVacatedEveryWay() public {
        uint256 a = _createTable(_params());
        _join(_player("alice"), 0, 500);
        _join(_player("bob"), 1, 500);
        uint256 b = _createTable(_params());
        _join(_player("bea"), 2, 500);
        TableParams memory p = _params();
        p.strikeLimit = 1;
        uint256 c = _createTable(p);
        _join(_player("carl"), 0, 500);
        _join(_player("cora"), 1, 500);
        assertEq(_records().length, 3, "three open tables");

        // B: the only seat sits out past maxSitOutTime and is evicted.
        tid = b;
        vm.prank(seated[b][2].owner);
        core.sitOut(tid);
        vm.warp(block.timestamp + _tv().params.maxSitOutTime + 1);
        assertEq(_listed(b), 1, "a seat sitting out is still taken");
        vm.prank(stranger);
        core.evict(tid, 2);
        assertEq(_listed(b), 0, "B closed by the eviction");
        assertEq(_listed(a), 1, "A stays once");
        assertEq(_listed(c), 1, "C stays once");

        // C: both players miss KeyGen; the timeout removes both at the strike limit.
        tid = c;
        _startHand();
        _timeout();
        assertEq(_tv().seats[0].owner, address(0), "removed at the limit");
        assertEq(_tv().seats[1].owner, address(0), "removed at the limit");
        assertEq(_listed(c), 0, "C closed by the timeout");
        assertEq(_listed(a), 1, "A stays once");

        // A: both players ask to leave during a hand; the settlement vacates both seats.
        tid = a;
        _dealHand(_defaultDeal());
        _leave(0);
        _leave(1);
        _act(0, Action.Call, 0);
        _act(1, Action.Check, 0);
        _fulfilAll();
        _act(1, Action.RaiseTo, 50);
        _act(0, Action.Fold, 0);
        assertEq(_listed(a), 1, "open until the hand ends");
        _settle();
        assertEq(_tv().seats[0].owner, address(0), "vacated");
        assertEq(_tv().seats[1].owner, address(0), "vacated");
        assertEq(_records().length, 0, "A closed by the settlement; none left");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ S30

    /// S30: the record of a private table with changed rules, mid-hand on the flop, with owners in
    ///      seats 0, 3 and 8 and seat 3 sitting out; then pages of the set with two more tables
    ///      (together every open table once) and starts past the end (no entries).
    function test_S30_recordsAndPages() public {
        TableParams memory p = _params();
        p.maxSeats = 9;
        p.inviteSigner = vm.addr(SIGNER_KEY);
        _createTable(p);
        core.setTableRules(tid, 2, 1, true);
        Player memory alice = _player("alice");
        Player memory carol = _player("carol");
        Player memory bob = _player("bob");
        _joinAs(alice, 0, 500, BotKind.None, _invite(tid, alice.owner));
        _joinAs(carol, 3, 500, BotKind.None, _invite(tid, carol.owner));
        _joinAs(bob, 8, 500, BotKind.None, _invite(tid, bob.owner));
        vm.prank(carol.owner);
        core.sitOut(tid);
        _dealHand(_defaultDeal());
        _act(_toActSeat(), Action.Call, 0);
        _act(_toActSeat(), Action.Check, 0);
        _fulfilAll();
        assertEq(uint8(_state()), uint8(HandState.Bet), "on the flop");

        (uint256 blockNumber, uint256 total, bytes memory entries) = core.openTables(0, 10);
        assertEq(blockNumber, block.number, "block number");
        assertEq(total, 1, "one open table");
        assertEq(entries.length, 25 + 3 * 20, "one record with three owners");
        LobbyRecords.Record memory r = LobbyRecords.decode(entries)[0];
        assertEq(r.tableId, tid);
        assertEq(r.handId, 1, "one hand started");
        assertEq(r.state, uint8(HandState.Bet));
        assertEq(r.street, uint8(Street.Flop));
        assertEq(r.maxMediumBots, 2, "changed rules");
        assertEq(r.maxStrongBots, 1, "changed rules");
        assertEq(r.flags, 3, "chat and private");
        assertEq(r.occupied, (1 << 0) | (1 << 3) | (1 << 8));
        assertEq(r.sittingOut, 1 << 3);
        assertEq(r.owners[0], alice.owner, "seat 0");
        assertEq(r.owners[1], carol.owner, "seat 3");
        assertEq(r.owners[2], bob.owner, "seat 8");

        // Pages: three open tables in pages of two.
        uint256[3] memory ids;
        ids[0] = tid;
        ids[1] = _createTable(_params());
        _join(_player("ann"), 0, 500);
        ids[2] = _createTable(_params());
        _join(_player("ben"), 5, 500);
        (, uint256 total1, bytes memory first) = core.openTables(0, 2);
        (, uint256 total2, bytes memory second) = core.openTables(2, 2);
        assertEq(total1, 3);
        assertEq(total2, 3);
        LobbyRecords.Record[] memory pa = LobbyRecords.decode(first);
        LobbyRecords.Record[] memory pb = LobbyRecords.decode(second);
        assertEq(pa.length, 2, "first page");
        assertEq(pb.length, 1, "second page: the rest");
        for (uint256 i; i < 3; ++i) {
            uint256 seen;
            for (uint256 j; j < pa.length; ++j) {
                if (pa[j].tableId == ids[i]) ++seen;
            }
            for (uint256 j; j < pb.length; ++j) {
                if (pb[j].tableId == ids[i]) ++seen;
            }
            assertEq(seen, 1, "every open table once");
        }
        (, uint256 total3, bytes memory none) = core.openTables(3, 5);
        assertEq(none.length, 0, "past the end");
        assertEq(total3, 3, "total still right");
        (,, none) = core.openTables(type(uint256).max, type(uint256).max);
        assertEq(none.length, 0, "far past the end");
        (,, none) = core.openTables(1, 0);
        assertEq(none.length, 0, "count 0");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ S31

    /// S31: summaries of a public and a private table; an id of no table is rejected.
    function test_S31_tableInfos() public {
        vm.roll(1234);
        TableParams memory p = _params();
        p.name = unicode"Ночной стол";
        p.chat = true;
        p.maxMediumBots = 1;
        uint256 pub = _createTable(p);
        vm.roll(1300);
        TableParams memory q = _params();
        q.maxSeats = 9;
        q.inviteSigner = vm.addr(SIGNER_KEY);
        uint256 priv = _createTable(q);
        core.setTableRules(priv, 2, 0, true);

        uint256[] memory ids = new uint256[](2);
        ids[0] = pub;
        ids[1] = priv;
        TableInfo[] memory infos = core.tableInfos(ids);
        assertEq(infos.length, 2);
        TableView memory tv = core.tableView(pub);
        TableInfo memory x = infos[0];
        assertEq(x.createdBlock, 1234, "created block");
        assertEq(x.maxSeats, 6);
        assertFalse(x.isPrivate);
        assertEq(x.actionTimeout, tv.params.timeouts.action, "resolved action timeout");
        assertGt(x.actionTimeout, 0);
        assertEq(x.smallBlind, 5);
        assertEq(x.bigBlind, 10);
        assertEq(x.minBuyIn, 100);
        assertEq(x.maxBuyIn, 2000);
        assertEq(x.bond, 100, "resolved bond");
        assertEq(x.host, address(this));
        assertEq(x.hostOperator, address(this));
        assertEq(x.maxMediumBots, 1);
        assertEq(x.maxStrongBots, 0);
        assertTrue(x.chat);
        assertEq(x.name, unicode"Ночной стол");

        TableInfo memory y = infos[1];
        assertEq(y.createdBlock, 1300, "created block");
        assertEq(y.maxSeats, 9);
        assertTrue(y.isPrivate);
        assertEq(y.maxMediumBots, 2, "current rules");
        assertEq(y.maxStrongBots, 0, "current rules");
        assertTrue(y.chat, "current rules");
        assertEq(y.name, "");

        assertEq(core.tableInfos(new uint256[](0)).length, 0, "no ids");
        ids[1] = 0;
        vm.expectRevert(ITrustPoker.TableNotFound.selector);
        core.tableInfos(ids);
        ids[1] = core.nextTableId();
        vm.expectRevert(ITrustPoker.TableNotFound.selector);
        core.tableInfos(ids);
        _checkInvariants();
    }
}
