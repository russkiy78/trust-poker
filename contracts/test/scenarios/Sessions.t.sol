// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    HandState,
    Action,
    TableParams,
    SeatView,
    SessionGrant,
    BotKind
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice TEST ONLY. ERC-1271 contract wallet controlled by one EOA.
contract MockWallet {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        (bytes32 r, bytes32 s) = abi.decode(sig[:64], (bytes32, bytes32));
        uint8 v = uint8(sig[64]);
        return ecrecover(hash, v, r, s) == signer ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// @notice Private tables (protocol section 4.3) and sessions (section 4.5): scenarios S1-S3
///         and S11-S19 of section 15.6, plus the EIP-712 domain of section 1.
contract SessionScenarios is TableHarness {
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant INVITE_TYPEHASH = keccak256("Invite(uint256 tableId,address player)");
    bytes32 internal constant GRANT_TYPEHASH = keccak256(
        "SessionGrant(address owner,address session,uint256 tableId,uint128 maxLock,uint64 expiry,uint256 salt)"
    );

    function _domainSeparator() internal view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("TrustPoker"), keccak256("1"), block.chainid, address(core))
        );
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", _domainSeparator(), structHash));
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _invite(uint256 signerKey, uint256 tableId, address player)
        internal
        view
        returns (bytes memory)
    {
        return _sign(signerKey, _digest(keccak256(abi.encode(INVITE_TYPEHASH, tableId, player))));
    }

    function _grant(address owner, address session, uint256 tableId, uint128 maxLock)
        internal
        view
        returns (SessionGrant memory)
    {
        return SessionGrant(owner, session, tableId, maxLock, uint64(block.timestamp + 1 days), 1);
    }

    function _joinWithGrant(
        Player memory p,
        uint8 seat,
        uint128 buyIn,
        SessionGrant memory g,
        bytes memory sig,
        bytes memory invite
    ) internal {
        Point memory encPk = TestG1.mulG(p.encSk);
        KeyProof memory kp = _seatProof(p, seat);
        vm.prank(g.session);
        core.join(tid, seat, buyIn, BotKind.None, encPk, kp, invite, g, sig);
        p.op = g.session;
        seated[tid][seat] = p;
    }

    function _expectJoin(
        address sender,
        uint8 seat,
        SessionGrant memory g,
        bytes memory sig,
        bytes memory invite,
        bytes4 err
    ) internal {
        Point memory encPk = TestG1.mulG(7);
        KeyProof memory none; // every expected error comes before the key proof
        vm.prank(sender);
        vm.expectRevert(err);
        core.join(tid, seat, 500, BotKind.None, encPk, none, invite, g, sig);
    }

    /// The core's EIP-712 domain is name "TrustPoker", version "1", chain id, core address, no
    /// salt (protocol section 1); `grantId` is the typed-data digest of the grant.
    function test_eip712Domain() public {
        _createTable(_params());
        (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address vc,
            bytes32 salt,
        ) = core.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "TrustPoker");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(vc, address(core));
        assertEq(salt, bytes32(0));
        SessionGrant memory g = _grant(address(1), address(2), 3, 4);
        bytes32 structHash =
            keccak256(abi.encode(GRANT_TYPEHASH, g.owner, g.session, g.tableId, g.maxLock, g.expiry, g.salt));
        assertEq(core.grantId(g), _digest(structHash));
    }

    // ------------------------------------------------------------------ private tables (4.3)

    function _privateTable() internal returns (uint256 inviteKey, address host) {
        address signer;
        (signer, inviteKey) = makeAddrAndKey("inviteSigner");
        host = makeAddr("host");
        TableParams memory p = _params();
        p.inviteSigner = signer;
        vm.prank(host);
        _createTable(p);
        assertEq(_tv().host, host);
        assertEq(_tv().inviteSigner, signer);
    }

    /// S1: `join` on a private table without a valid signature is rejected.
    function test_S1_privateJoinWithoutInvite() public {
        (uint256 inviteKey,) = _privateTable();
        Player memory alice = _player("alice");
        _expectJoin(alice.op, 0, _noGrant(), "", "", ITrustPoker.BadInvite.selector);
        bytes memory garbage = new bytes(65);
        _expectJoin(alice.op, 0, _noGrant(), "", garbage, ITrustPoker.BadInvite.selector);
        bytes memory inv = _invite(inviteKey, tid, alice.owner);
        Point memory encPk = TestG1.mulG(alice.encSk);
        KeyProof memory kp = _seatProof(alice, 0);
        vm.prank(alice.op);
        core.join(tid, 0, 500, BotKind.None, encPk, kp, inv, _noGrant(), "");
        assertEq(_seatView(0).owner, alice.owner);
        _checkInvariants();
    }

    /// S2: an invite signed for another address is rejected (also for another table).
    function test_S2_inviteForAnotherAddress() public {
        (uint256 inviteKey,) = _privateTable();
        Player memory alice = _player("alice");
        Player memory bob = _player("bob");
        _expectJoin(
            alice.op, 0, _noGrant(), "", _invite(inviteKey, tid, bob.owner), ITrustPoker.BadInvite.selector
        );
        _expectJoin(
            alice.op,
            0,
            _noGrant(),
            "",
            _invite(inviteKey, tid + 1, alice.owner),
            ITrustPoker.BadInvite.selector
        );
        _checkInvariants();
    }

    /// S3: after `setInviteSigner` an old invite is rejected; only the host may rotate.
    function test_S3_rotatedInviteSigner() public {
        (uint256 inviteKey, address host) = _privateTable();
        Player memory alice = _player("alice");
        bytes memory oldInvite = _invite(inviteKey, tid, alice.owner);
        (address newSigner, uint256 newKey) = makeAddrAndKey("newSigner");
        vm.prank(alice.owner);
        vm.expectRevert(ITrustPoker.NotHost.selector);
        core.setInviteSigner(tid, newSigner);
        vm.prank(host);
        vm.expectRevert(ITrustPoker.ZeroInviteSigner.selector);
        core.setInviteSigner(tid, address(0));
        vm.prank(host);
        core.setInviteSigner(tid, newSigner);
        _expectJoin(alice.op, 0, _noGrant(), "", oldInvite, ITrustPoker.BadInvite.selector);
        bytes memory inv = _invite(newKey, tid, alice.owner);
        Point memory encPk = TestG1.mulG(alice.encSk);
        KeyProof memory kp = _seatProof(alice, 0);
        vm.prank(alice.op);
        core.join(tid, 0, 500, BotKind.None, encPk, kp, inv, _noGrant(), "");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ sessions (4.5)

    /// S11: `join` with a valid grant: funds locked from the owner; owner and operator recorded.
    function test_S11_joinWithGrant() public {
        _createTable(_params());
        (address owner, uint256 ownerKey) = makeAddrAndKey("owner");
        Player memory p = Player(owner, owner, 11);
        vm.prank(owner);
        bank.claim();
        claimers.push(owner);
        claimed += bank.CLAIM_AMOUNT();
        address session = makeAddr("session");
        SessionGrant memory g = _grant(owner, session, tid, 1000);
        bytes32 gid = core.grantId(g);
        _joinWithGrant(p, 2, 500, g, _sign(ownerKey, gid), "");
        SeatView memory s = _seatView(2);
        assertEq(s.owner, owner);
        assertEq(s.operator, session);
        assertEq(s.grantId, gid);
        assertEq(bank.balanceOf(owner), 1_000_000 - 600, "locked from the owner");
        assertEq(bank.balanceOf(session), 0);
        assertEq(core.grantSpent(gid), 600);
        _checkInvariants();
    }

    function _owner(string memory name) internal returns (Player memory p, uint256 key) {
        (p.owner, key) = makeAddrAndKey(name);
        p.op = p.owner;
        p.encSk = TestG1.scalar(abi.encode("enc", name));
        vm.prank(p.owner);
        bank.claim();
        claimers.push(p.owner);
        claimed += bank.CLAIM_AMOUNT();
    }

    /// S12: a grant that is expired, for another table, for another session, revoked, or
    ///      signed by someone else is rejected.
    function test_S12_badGrantsRejected() public {
        _createTable(_params());
        (Player memory p, uint256 key) = _owner("owner");
        (, uint256 otherKey) = makeAddrAndKey("other");
        address session = makeAddr("session");

        SessionGrant memory g = _grant(p.owner, session, tid, 1000);
        g.expiry = uint64(block.timestamp - 1);
        _expectJoin(session, 0, g, _sign(key, core.grantId(g)), "", ITrustPoker.ExpiredGrant.selector);

        g = _grant(p.owner, session, tid + 1, 1000);
        _expectJoin(session, 0, g, _sign(key, core.grantId(g)), "", ITrustPoker.InvalidGrant.selector);

        g = _grant(p.owner, session, tid, 1000);
        bytes memory sig = _sign(key, core.grantId(g));
        _expectJoin(makeAddr("thief"), 0, g, sig, "", ITrustPoker.InvalidGrant.selector);

        _expectJoin(session, 0, g, _sign(otherKey, core.grantId(g)), "", ITrustPoker.InvalidGrant.selector);

        bytes32 gid = core.grantId(g);
        vm.prank(p.owner);
        core.revokeGrant(gid);
        assertTrue(core.grantRevoked(p.owner, gid));
        _expectJoin(session, 0, g, sig, "", ITrustPoker.RevokedGrant.selector);
        _checkInvariants();
    }

    /// S13: a grant budget used up across two tables: the second join or a top-up is rejected.
    function test_S13_grantBudgetAcrossTables() public {
        uint256 t1 = _createTable(_params());
        uint256 t2 = _createTable(_params());
        (Player memory p, uint256 key) = _owner("owner");
        address session = makeAddr("session");
        SessionGrant memory g = _grant(p.owner, session, 0, 1000); // any table
        bytes memory sig = _sign(key, core.grantId(g));
        tid = t1;
        _joinWithGrant(p, 0, 500, g, sig, ""); // 600 spent
        tid = t2;
        _expectJoin(session, 0, g, sig, "", ITrustPoker.GrantBudgetExceeded.selector); // 600 more
        _joinWithGrant(p, 0, 300, g, sig, ""); // 400 -> 1000 spent
        assertEq(core.grantSpent(core.grantId(g)), 1000);
        vm.prank(session);
        vm.expectRevert(ITrustPoker.GrantBudgetExceeded.selector);
        core.topUp(t2, 1);
        // The owner itself tops up without a budget check.
        vm.prank(p.owner);
        core.topUp(t2, 100);
        assertEq(core.grantSpent(core.grantId(g)), 1000, "owner locks are not charged");
        _checkInvariants();
    }

    /// S14: an operator leaves: funds go to the owner, not the operator.
    function test_S14_operatorLeavesFundsToOwner() public {
        _createTable(_params());
        (Player memory p, uint256 key) = _owner("owner");
        address session = makeAddr("session");
        SessionGrant memory g = _grant(p.owner, session, tid, 1000);
        _joinWithGrant(p, 0, 500, g, _sign(key, core.grantId(g)), "");
        vm.prank(session);
        core.leaveTable(tid);
        assertEq(bank.balanceOf(p.owner), 1_000_000, "everything back to the owner");
        assertEq(bank.balanceOf(session), 0, "operator receives nothing");
        assertEq(_seatView(0).owner, address(0));
        _checkInvariants();
    }

    /// S15: `setOperator` mid-hand: the new operator fulfils the pending obligation; the old
    ///      operator is rejected.
    function test_S15_setOperatorMidHand() public {
        _createTable(_params());
        (Player memory p, uint256 key) = _owner("owner");
        address session = makeAddr("session");
        SessionGrant memory g = _grant(p.owner, session, tid, 1000);
        _joinWithGrant(p, 0, 500, g, _sign(key, core.grantId(g)), "");
        _join(_player("bob"), 1, 500);
        _startHand();
        _submitKey(1);
        (address fresh, uint256 freshKey) = makeAddrAndKey("fresh");
        bytes memory consent = _consent(tid, p.owner, freshKey);
        vm.prank(p.owner);
        core.setOperator(tid, fresh, consent);
        assertEq(_seatView(0).operator, fresh);
        Point memory pk = TestG1.mulG(_handSk(0));
        KeyProof memory none;
        vm.prank(session);
        vm.expectRevert(ITrustPoker.NotObligated.selector); // the replaced session is not tied to the seat
        core.submitKey(tid, _plainKeys(pk, none));
        vm.prank(p.owner);
        vm.expectRevert(ITrustPoker.NotOperator.selector); // the owner is not the operator
        core.submitKey(tid, _plainKeys(pk, none));
        seated[tid][0].op = fresh;
        _submitKey(0);
        _assertState(HandState.Shuffle);
        _shuffle(_defaultDeal());
        _fulfilCurrent();
        _act(_toActSeat(), Action.Fold, 0);
        _settle();
        _checkInvariants();
    }

    /// S16: an operator cannot call `setOperator` or revoke the owner's grant.
    function test_S16_operatorCannotActForOwner() public {
        _createTable(_params());
        (Player memory p, uint256 key) = _owner("owner");
        address session = makeAddr("session");
        SessionGrant memory g = _grant(p.owner, session, tid, 1000);
        bytes32 gid = core.grantId(g);
        _joinWithGrant(p, 0, 500, g, _sign(key, gid), "");
        vm.prank(session);
        vm.expectRevert(ITrustPoker.NotOwner.selector);
        core.setOperator(tid, makeAddr("evil"), "");
        vm.prank(session);
        vm.expectRevert(ITrustPoker.NotOwner.selector);
        core.revokeGrant(gid);
        assertFalse(core.grantRevoked(p.owner, gid));
        // The owner may revoke; the seat stays, further operator locks fail.
        vm.prank(p.owner);
        core.revokeGrant(gid);
        vm.prank(session);
        vm.expectRevert(ITrustPoker.RevokedGrant.selector);
        core.topUp(tid, 10);
        assertEq(_seatView(0).owner, p.owner, "revocation never unseats");
        _checkInvariants();
    }

    /// S17: a grant signed by an ERC-1271 contract wallet is accepted.
    function test_S17_erc1271Grant() public {
        _createTable(_params());
        (address eoa, uint256 key) = makeAddrAndKey("walletKey");
        MockWallet wallet = new MockWallet(eoa);
        vm.prank(address(wallet));
        bank.claim();
        claimers.push(address(wallet));
        claimed += bank.CLAIM_AMOUNT();
        address session = makeAddr("session");
        SessionGrant memory g = _grant(address(wallet), session, tid, 1000);
        _joinWithGrant(Player(address(wallet), session, 5), 0, 500, g, _sign(key, core.grantId(g)), "");
        assertEq(_seatView(0).owner, address(wallet));
        _expectJoin(makeAddr("s2"), 1, g, _sign(key, core.grantId(g)), "", ITrustPoker.InvalidGrant.selector);
        _checkInvariants();
    }

    /// S18: an owner already seated cannot take a second seat through another session; an
    ///      address may operate only one seat.
    function test_S18_ownerAlreadySeated() public {
        _createTable(_params());
        (Player memory p, uint256 key) = _owner("owner");
        _join(p, 0, 500); // direct seat
        address session = makeAddr("session");
        SessionGrant memory g = _grant(p.owner, session, tid, 2000);
        _expectJoin(session, 1, g, _sign(key, core.grantId(g)), "", ITrustPoker.AlreadySeated.selector);
        // A session of another owner may not operate the owner's seat address either.
        (Player memory q, uint256 qKey) = _owner("other");
        SessionGrant memory h = _grant(q.owner, p.owner, tid, 2000);
        _expectJoin(p.owner, 1, h, _sign(qKey, core.grantId(h)), "", ITrustPoker.AlreadySeated.selector);
        // setOperator to an address tied to another seat is rejected.
        _join(_player("bob"), 2, 500);
        vm.prank(p.owner);
        vm.expectRevert(ITrustPoker.AlreadySeated.selector);
        core.setOperator(tid, seated[tid][2].owner, "");
        _checkInvariants();
    }

    /// S19: a private-table invite issued to the owner, `join` sent by the session: accepted;
    ///      an invite for another owner is rejected.
    function test_S19_inviteBindsToOwner() public {
        (uint256 inviteKey,) = _privateTable();
        (Player memory p, uint256 key) = _owner("owner");
        address session = makeAddr("session");
        SessionGrant memory g = _grant(p.owner, session, tid, 1000);
        bytes memory sig = _sign(key, core.grantId(g));
        _expectJoin(session, 0, g, sig, _invite(inviteKey, tid, session), ITrustPoker.BadInvite.selector);
        _joinWithGrant(p, 0, 500, g, sig, _invite(inviteKey, tid, p.owner));
        assertEq(_seatView(0).owner, p.owner);
        assertEq(_seatView(0).operator, session);
        _checkInvariants();
    }
}
