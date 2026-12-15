// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {TableChat} from "../../src/TableChat.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {Point, KeyProof, TableParams, SessionGrant, BotKind} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice TableChat (docs/CLIENT.md §4.4; protocol §4.1 `chat`): only seated players write,
///         only while the table's chat is on; length limits; reactions.
contract TableChatTest is TableHarness {
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant GRANT_TYPEHASH = keccak256(
        "SessionGrant(address owner,address session,uint256 tableId,uint128 maxLock,uint64 expiry,uint256 salt)"
    );
    bytes32 internal constant INVITE_TYPEHASH = keccak256("Invite(uint256 tableId,address player)");
    uint256 internal constant SIGNER_KEY = 0x5161;

    TableChat internal chat;
    Player internal alice;

    function setUp() public override {
        super.setUp();
        chat = new TableChat(core);
    }

    function _table(bool chatOn, bool priv) internal {
        TableParams memory p = _params();
        p.chat = chatOn;
        if (priv) p.inviteSigner = vm.addr(SIGNER_KEY);
        _createTable(p);
    }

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

    function _seatAlice(uint8 seat) internal {
        alice = _player("alice");
        _join(alice, seat, 500);
    }

    function _repeat(string memory unit, uint256 n) internal pure returns (string memory out) {
        for (uint256 i; i < n; ++i) {
            out = string.concat(out, unit);
        }
    }

    function test_constructorNeedsACore() public {
        vm.expectRevert(TableChat.InvalidDependency.selector);
        new TableChat(ITrustPoker(makeAddr("not a contract")));
        assertEq(address(chat.core()), address(core));
    }

    /// A seated owner writes; the event names the owner and the seat.
    function test_seatedPlayerWrites() public {
        _table(true, false);
        _seatAlice(2);
        vm.expectEmit(true, true, false, true, address(chat));
        emit TableChat.Message(tid, alice.owner, 2, unicode"привет 🙂");
        vm.prank(alice.owner);
        chat.say(tid, unicode"привет 🙂");
        vm.expectEmit(true, true, false, true, address(chat));
        emit TableChat.Reaction(tid, alice.owner, 2, 15);
        vm.prank(alice.owner);
        chat.react(tid, 15);
    }

    /// The operator (session key) of a grant seat writes in the owner's name.
    function test_sessionWritesForItsOwner() public {
        _table(true, false);
        uint256 ownerKey = 0xA11CE;
        address owner = vm.addr(ownerKey);
        address session = makeAddr("session");
        SessionGrant memory g = SessionGrant(owner, session, 0, 1e9, uint64(block.timestamp + 1 days), 1);
        bytes memory sig = _sign(ownerKey, _digest(keccak256(abi.encode(GRANT_TYPEHASH, g))));
        _fund(owner);
        Player memory p = Player(owner, session, 99);
        Point memory encPk = TestG1.mulG(p.encSk);
        KeyProof memory kp = _seatProof(p, 1);
        vm.prank(session);
        core.join(tid, 1, 500, BotKind.None, encPk, kp, "", g, sig);
        vm.expectEmit(true, true, false, true, address(chat));
        emit TableChat.Message(tid, owner, 1, "gl");
        vm.prank(session);
        chat.say(tid, "gl");
    }

    function test_chatOffRejects() public {
        _table(false, false);
        _seatAlice(0);
        vm.prank(alice.owner);
        vm.expectRevert(TableChat.ChatOff.selector);
        chat.say(tid, "hi");
        vm.prank(alice.owner);
        vm.expectRevert(TableChat.ChatOff.selector);
        chat.react(tid, 0);
    }

    function test_onlookerRejected() public {
        _table(true, false);
        _seatAlice(0);
        vm.prank(makeAddr("onlooker"));
        vm.expectRevert(TableChat.NotSeated.selector);
        chat.say(tid, "hi");
        // After leaving the player is an onlooker too.
        vm.prank(alice.owner);
        core.leaveTable(tid);
        vm.prank(alice.owner);
        vm.expectRevert(TableChat.NotSeated.selector);
        chat.react(tid, 1);
    }

    function test_unknownTableRejected() public {
        vm.expectRevert(ITrustPoker.TableNotFound.selector);
        chat.say(42, "hi");
    }

    /// 128 characters of 4 bytes (512 bytes) pass; empty, 129 characters or 513 bytes do not.
    function test_textLimits() public {
        _table(true, false);
        _seatAlice(0);
        vm.startPrank(alice.owner);
        chat.say(tid, _repeat(unicode"🂡", 128));
        vm.expectRevert(TableChat.BadText.selector);
        chat.say(tid, "");
        vm.expectRevert(TableChat.BadText.selector);
        chat.say(tid, _repeat("a", 129));
        bytes memory raw = new bytes(513);
        for (uint256 i; i < raw.length; ++i) {
            raw[i] = 0x80;
        }
        vm.expectRevert(TableChat.BadText.selector);
        chat.say(tid, string(raw));
        vm.expectRevert(TableChat.BadReaction.selector);
        chat.react(tid, 16);
        vm.stopPrank();
    }

    /// The host of a private table switches the chat; the next message follows.
    function test_privateHostSwitchesChat() public {
        _table(false, true);
        alice = _player("alice");
        bytes memory invite =
            _sign(SIGNER_KEY, _digest(keccak256(abi.encode(INVITE_TYPEHASH, tid, alice.owner))));
        _joinAs(alice, 0, 500, BotKind.None, invite);
        vm.prank(alice.owner);
        vm.expectRevert(TableChat.ChatOff.selector);
        chat.say(tid, "hi");
        core.setTableRules(tid, 0, 0, true);
        vm.prank(alice.owner);
        chat.say(tid, "hi");
        core.setTableRules(tid, 0, 0, false);
        vm.prank(alice.owner);
        vm.expectRevert(TableChat.ChatOff.selector);
        chat.say(tid, "hi");
    }
}
