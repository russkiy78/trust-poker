// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    TableParams,
    TableView,
    SessionGrant,
    BotKind
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Table profile and bot declaration (protocol §4.1–§4.3): scenarios S21–S27 of
///         section 15.6.
contract TableProfileScenarios is TableHarness {
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant INVITE_TYPEHASH = keccak256("Invite(uint256 tableId,address player)");
    bytes32 internal constant GRANT_TYPEHASH = keccak256(
        "SessionGrant(address owner,address session,uint256 tableId,uint128 maxLock,uint64 expiry,uint256 salt)"
    );

    uint256 internal constant OWNER_KEY = 0xA11CE;
    uint256 internal constant SIGNER_KEY = 0x5161;

    // ------------------------------------------------------------------ helpers

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("TrustPoker"), keccak256("1"), block.chainid, address(core))
        );
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _grant(address owner, address session, uint256 tableId)
        internal
        view
        returns (SessionGrant memory)
    {
        return SessionGrant(owner, session, tableId, 0, uint64(block.timestamp + 1 days), 7);
    }

    function _grantSig(uint256 key, SessionGrant memory g) internal view returns (bytes memory) {
        return _sign(key, _digest(keccak256(abi.encode(GRANT_TYPEHASH, g))));
    }

    function _invite(uint256 tableId, address player) internal view returns (bytes memory) {
        return _sign(SIGNER_KEY, _digest(keccak256(abi.encode(INVITE_TYPEHASH, tableId, player))));
    }

    /// @notice A 6-seat table with the given bot limits; private (invites by SIGNER_KEY) if asked.
    function _profileParams(uint8 medium, uint8 strong, bool priv)
        internal
        pure
        returns (TableParams memory p)
    {
        p = _params();
        p.maxMediumBots = medium;
        p.maxStrongBots = strong;
        if (priv) p.inviteSigner = vm.addr(SIGNER_KEY);
    }

    function _bot(string memory name, uint8 seat, BotKind kind) internal {
        Player memory p = _player(name);
        bytes memory invite = _tv().inviteSigner == address(0) ? bytes("") : _invite(tid, p.owner);
        _joinAs(p, seat, 500, kind, invite);
    }

    function _expectBotJoin(string memory name, uint8 seat, BotKind kind, bytes4 err) internal {
        Player memory p = _player(name);
        bytes memory invite = _tv().inviteSigner == address(0) ? bytes("") : _invite(tid, p.owner);
        Point memory encPk = TestG1.mulG(p.encSk);
        KeyProof memory kp = _seatProof(p, seat);
        vm.prank(p.op);
        vm.expectRevert(err);
        core.join(tid, seat, 500, kind, encPk, kp, invite, _noGrant(), "");
    }

    function _repeat(string memory unit, uint256 n) internal pure returns (string memory out) {
        for (uint256 i; i < n; ++i) {
            out = string.concat(out, unit);
        }
    }

    // ------------------------------------------------------------------ S21 creator

    /// S21: the host of a direct `createTable` and of one through a grant; bad grants rejected.
    function test_S21_creatorIsHostAndBadGrantsRejected() public {
        _s21Direct();
        _s21Grant();
        _s21BadGrants();
    }

    /// A direct `createTable` records its caller as host and host operator.
    function _s21Direct() internal {
        address alice = makeAddr("alice");
        vm.prank(alice);
        uint256 id = core.createTable(_params(), _noGrant(), "");
        TableView memory t = core.tableView(id);
        assertEq(t.host, alice, "host");
        assertEq(t.hostOperator, alice, "host operator");
    }

    /// Through a session grant the owner is the host and the session the host operator; nothing
    /// is locked and the grant's budget is untouched.
    function _s21Grant() internal {
        address owner = vm.addr(OWNER_KEY);
        address session = makeAddr("session");
        SessionGrant memory g = _grant(owner, session, 0);
        bytes memory sig = _grantSig(OWNER_KEY, g);
        uint256 lockedBefore = bank.totalLocked();
        vm.expectEmit(true, true, false, false, address(core));
        emit ITrustPoker.TableCreated(core.nextTableId(), owner, _params());
        vm.prank(session);
        uint256 id = core.createTable(_params(), g, sig);
        TableView memory t = core.tableView(id);
        assertEq(t.host, owner, "host = grant owner");
        assertEq(t.hostOperator, session, "host operator = session");
        assertEq(bank.totalLocked(), lockedBefore, "nothing locked");
        assertEq(core.grantSpent(core.grantId(g)), 0, "budget untouched");

        // A grant for exactly the new table's id is accepted too.
        SessionGrant memory exact = _grant(owner, session, core.nextTableId());
        bytes memory exactSig = _grantSig(OWNER_KEY, exact);
        vm.prank(session);
        id = core.createTable(_params(), exact, exactSig);
        assertEq(core.tableView(id).host, owner, "grant for the new id");
    }

    /// An expired, revoked, misdirected, foreign-signed or other-table grant is rejected.
    function _s21BadGrants() internal {
        address owner = vm.addr(OWNER_KEY);
        address session = makeAddr("session");
        TableParams memory p = _params();

        SessionGrant memory g = _grant(owner, session, 0);
        bytes memory sig = _grantSig(OWNER_KEY, g);
        vm.prank(makeAddr("other session"));
        vm.expectRevert(ITrustPoker.InvalidGrant.selector);
        core.createTable(p, g, sig);

        bytes memory foreign = _grantSig(0xB0B, g);
        vm.prank(session);
        vm.expectRevert(ITrustPoker.InvalidGrant.selector);
        core.createTable(p, g, foreign);

        SessionGrant memory other = _grant(owner, session, core.nextTableId() + 1);
        bytes memory otherSig = _grantSig(OWNER_KEY, other);
        vm.prank(session);
        vm.expectRevert(ITrustPoker.InvalidGrant.selector);
        core.createTable(p, other, otherSig);

        SessionGrant memory expired = _grant(owner, session, 0);
        expired.expiry = uint64(block.timestamp - 1);
        bytes memory expiredSig = _grantSig(OWNER_KEY, expired);
        vm.prank(session);
        vm.expectRevert(ITrustPoker.ExpiredGrant.selector);
        core.createTable(p, expired, expiredSig);

        bytes32 id = core.grantId(g);
        vm.prank(owner);
        core.revokeGrant(id);
        vm.prank(session);
        vm.expectRevert(ITrustPoker.RevokedGrant.selector);
        core.createTable(p, g, sig);
    }

    // ------------------------------------------------------------------ S22 name

    /// S22: 20 characters of 4 bytes (80 bytes) and 20 Cyrillic characters are accepted and shown;
    /// 21 characters and 81 bytes are rejected.
    function test_S22_nameLimits() public {
        TableParams memory p = _params();
        p.name = _repeat(unicode"🂡", 20);
        assertEq(bytes(p.name).length, 80);
        uint256 id = core.createTable(p, _noGrant(), "");
        assertEq(core.tableView(id).params.name, p.name, "4-byte name shown");

        p.name = _repeat(unicode"ж", 20);
        id = core.createTable(p, _noGrant(), "");
        assertEq(core.tableView(id).params.name, p.name, "Cyrillic name shown");

        p.name = _repeat("a", 21);
        vm.expectRevert(ITrustPoker.NameTooLong.selector);
        core.createTable(p, _noGrant(), "");

        // 81 continuation bytes: no character at all, but above the byte limit.
        bytes memory raw = new bytes(81);
        for (uint256 i; i < raw.length; ++i) {
            raw[i] = 0x80;
        }
        p.name = string(raw);
        vm.expectRevert(ITrustPoker.NameTooLong.selector);
        core.createTable(p, _noGrant(), "");
    }

    // ------------------------------------------------------------------ S23 limits

    /// S23: the bot limits leave at least one seat for a person, at creation and in setTableRules.
    function test_S23_botLimitsLeaveASeat() public {
        vm.expectRevert(ITrustPoker.InvalidParams.selector);
        core.createTable(_profileParams(3, 3, false), _noGrant(), "");
        _createTable(_profileParams(3, 2, true));
        TableView memory t = _tv();
        assertEq(t.params.maxMediumBots, 3);
        assertEq(t.params.maxStrongBots, 2);

        vm.expectRevert(ITrustPoker.InvalidParams.selector);
        core.setTableRules(tid, 6, 0, false);
        core.setTableRules(tid, 5, 0, true);
        (uint8 medium, uint8 strong, bool chat) = core.tableRules(tid);
        assertEq(medium, 5);
        assertEq(strong, 0);
        assertTrue(chat);
    }

    // ------------------------------------------------------------------ S24, S25 quota

    /// S24: declared bots up to the limit of their kind; a zero limit rejects every bot of that
    /// kind; `None` is never limited. The seat keeps its declaration.
    function test_S24_botQuotaPerKind() public {
        _createTable(_profileParams(2, 0, false));
        _bot("m1", 0, BotKind.Medium);
        _bot("m2", 1, BotKind.Medium);
        _expectBotJoin("m3", 2, BotKind.Medium, ITrustPoker.BotLimitReached.selector);
        _expectBotJoin("s1", 2, BotKind.Strong, ITrustPoker.BotLimitReached.selector);
        _bot("person", 2, BotKind.None);
        TableView memory t = _tv();
        assertEq(uint8(t.seats[0].botKind), uint8(BotKind.Medium));
        assertEq(uint8(t.seats[1].botKind), uint8(BotKind.Medium));
        assertEq(uint8(t.seats[2].botKind), uint8(BotKind.None));
    }

    /// §4.1 defaults: a table created with zero limits admits no declared bot at all.
    function test_defaultsAdmitNoBots() public {
        _createTable(_params());
        _expectBotJoin("m", 0, BotKind.Medium, ITrustPoker.BotLimitReached.selector);
        _expectBotJoin("s", 0, BotKind.Strong, ITrustPoker.BotLimitReached.selector);
    }

    /// §4.2: the declaration travels in `SeatJoined`.
    function test_joinEventCarriesBotKind() public {
        _createTable(_profileParams(0, 1, false));
        Player memory p = _player("strong");
        Point memory encPk = TestG1.mulG(p.encSk);
        KeyProof memory kp = _seatProof(p, 3);
        vm.expectEmit(true, true, true, true, address(core));
        emit ITrustPoker.SeatJoined(tid, 3, p.owner, p.op, bytes32(0), 500, BotKind.Strong, encPk);
        vm.prank(p.op);
        core.join(tid, 3, 500, BotKind.Strong, encPk, kp, "", _noGrant(), "");
    }

    /// S25: a vacated bot seat stops counting toward the limit.
    function test_S25_leavingBotFreesItsPlace() public {
        _createTable(_profileParams(1, 0, false));
        _bot("m1", 0, BotKind.Medium);
        _expectBotJoin("m2", 1, BotKind.Medium, ITrustPoker.BotLimitReached.selector);
        vm.prank(seated[tid][0].op);
        core.leaveTable(tid);
        _bot("m3", 1, BotKind.Medium);
        assertEq(uint8(_tv().seats[0].botKind), uint8(BotKind.None), "vacated seat cleared");
    }

    // ------------------------------------------------------------------ S26, S27 host rights

    /// S26: on a private table the host and the host operator change the rules; anyone else is
    /// rejected; lowered limits keep seated bots and bind the next join.
    function test_S26_privateHostChangesRules() public {
        address owner = vm.addr(OWNER_KEY);
        address session = makeAddr("session");
        SessionGrant memory g = _grant(owner, session, 0);
        bytes memory sig = _grantSig(OWNER_KEY, g);
        vm.prank(session);
        tid = core.createTable(_profileParams(2, 0, true), g, sig);
        _bot("m1", 0, BotKind.Medium);
        _bot("m2", 1, BotKind.Medium);

        vm.expectEmit(true, false, false, true, address(core));
        emit ITrustPoker.TableRulesChanged(tid, 1, 1, true);
        vm.prank(owner);
        core.setTableRules(tid, 1, 1, true);
        TableView memory t = _tv();
        assertEq(t.params.maxMediumBots, 1);
        assertEq(t.params.maxStrongBots, 1);
        assertTrue(t.params.chat);
        assertEq(uint8(t.seats[1].botKind), uint8(BotKind.Medium), "seated bots stay");
        _expectBotJoin("m3", 2, BotKind.Medium, ITrustPoker.BotLimitReached.selector);
        _bot("s1", 2, BotKind.Strong);

        vm.prank(session);
        core.setTableRules(tid, 0, 2, false);
        (,, bool chat) = core.tableRules(tid);
        assertFalse(chat, "host operator switched the chat off");

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(ITrustPoker.NotHost.selector);
        core.setTableRules(tid, 0, 0, false);
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.NotHost.selector);
        core.setTableRules(tid, 0, 0, false);

        vm.prank(session);
        core.setInviteSigner(tid, makeAddr("new signer"));
        assertEq(_tv().inviteSigner, makeAddr("new signer"), "host operator replaces the invite signer");
    }

    /// S27: a public table never changes: its host has no right at all.
    function test_S27_publicTableNeverChanges() public {
        _createTable(_profileParams(1, 1, false));
        assertEq(_tv().host, address(this));
        vm.expectRevert(ITrustPoker.NotHost.selector);
        core.setTableRules(tid, 0, 0, true);
        vm.expectRevert(ITrustPoker.NotHost.selector);
        core.setInviteSigner(tid, makeAddr("signer"));
    }

    // ------------------------------------------------------------------ views

    /// `seatOf` finds a seat (the operator case: test/chat/TableChat.t.sol); `tableRules` reads
    /// the switches.
    function test_seatOfAndTableRules() public {
        TableParams memory p = _profileParams(1, 0, false);
        p.chat = true;
        _createTable(p);
        Player memory a = _player("alice");
        _joinAs(a, 4, 500, BotKind.None, "");
        (bool seatedNow, uint8 seat, address owner) = core.seatOf(tid, a.owner);
        assertTrue(seatedNow);
        assertEq(seat, 4);
        assertEq(owner, a.owner);
        (seatedNow,,) = core.seatOf(tid, makeAddr("nobody"));
        assertFalse(seatedNow);
        (uint8 medium, uint8 strong, bool chat) = core.tableRules(tid);
        assertEq(medium, 1);
        assertEq(strong, 0);
        assertTrue(chat);
        vm.expectRevert(ITrustPoker.TableNotFound.selector);
        core.tableRules(tid + 1);
    }
}
