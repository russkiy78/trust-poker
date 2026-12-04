// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {EIP712} from "solady/utils/EIP712.sol";
import {ITrustPoker} from "./interfaces/ITrustPoker.sol";
import {IBank} from "./interfaces/IBank.sol";
import {
    Point,
    KeyProof,
    DleqProof,
    TableParams,
    Action,
    Street,
    ShareBatch,
    ReencProof,
    BlindProof,
    SessionGrant,
    Obligation,
    TableView,
    HandView,
    NextHandView,
    RedealView,
    BotKind,
    TableInfo
} from "./interfaces/ITrustPokerTypes.sol";
import {Table, Deps, Sessions, JoinArgs} from "./core/Types.sol";
import {Typed} from "./core/Typed.sol";
import {SeatsLib} from "./core/SeatsLib.sol";
import {HandLib} from "./core/HandLib.sol";
import {BettingLib} from "./core/BettingLib.sol";
import {CryptoLib} from "./core/CryptoLib.sol";
import {RedealLib} from "./core/RedealLib.sol";
import {SettlementLib} from "./core/SettlementLib.sol";
import {PrepLib} from "./core/PrepLib.sol";
import {ViewLib} from "./core/ViewLib.sol";

/// @title Trust Poker core: every table, keyed by `tableId` (docs/ARCHITECTURE.md A1).
/// @notice No owner, no admin, no setters, no proxy. Every dependency is a constructor
///         immutable; the logic lives in linked libraries that run on this contract's storage.
///         Rules: docs/PROTOCOL.md. API: ITrustPoker.
contract TrustPoker is ITrustPoker, EIP712 {
    /// @notice The bank's `core()` is not this contract.
    error BankNotBound();
    /// @notice A dependency has no code.
    error InvalidDependency();

    address public immutable override bank;
    address public immutable override cardTable;
    address public immutable override sigmaVerifier;
    address public immutable override shuffleVerifier;

    mapping(uint256 tableId => Table) private _tables;
    Sessions private _sessions;
    uint256 public override nextTableId = 1;

    /// @dev Every address goes through `_dependency` (must hold code, so it is not zero).
    // forge-lint: disable-next-item(missing-zero-check)
    constructor(address bank_, address cardTable_, address sigmaVerifier_, address shuffleVerifier_) {
        if (IBank(_dependency(bank_)).core() != address(this)) {
            revert BankNotBound();
        }
        bank = bank_;
        cardTable = _dependency(cardTable_);
        sigmaVerifier = _dependency(sigmaVerifier_);
        shuffleVerifier = _dependency(shuffleVerifier_);
    }

    // ------------------------------------------------------------------ internals

    /// @notice A constructor dependency must be a contract (this also rules out address zero).
    function _dependency(address a) private view returns (address) {
        if (a.code.length == 0) revert InvalidDependency();
        return a;
    }

    function _domainNameAndVersion() internal pure override returns (string memory, string memory) {
        return ("TrustPoker", "1");
    }

    function _table(uint256 tableId) private view returns (Table storage) {
        if (tableId == 0 || tableId >= nextTableId) revert TableNotFound();
        return _tables[tableId];
    }

    function _deps() private view returns (Deps memory d) {
        d.domainSeparator = _domainSeparator();
        d.bank = bank;
        d.cardTable = cardTable;
        d.sigma = sigmaVerifier;
        d.shuffle = shuffleVerifier;
    }

    // ------------------------------------------------------------------ tables

    function createTable(TableParams calldata params, SessionGrant calldata grant, bytes calldata grantSig)
        external
        returns (uint256 tableId)
    {
        tableId = nextTableId++;
        SeatsLib.createTable(_tables[tableId], _sessions, _deps(), tableId, params, grant, grantSig);
    }

    function setInviteSigner(uint256 tableId, address newSigner) external {
        SeatsLib.setInviteSigner(_table(tableId), tableId, newSigner);
    }

    function setTableRules(uint256 tableId, uint8 maxMediumBots, uint8 maxStrongBots, bool chat) external {
        SeatsLib.setTableRules(_table(tableId), tableId, maxMediumBots, maxStrongBots, chat);
    }

    // ------------------------------------------------------------------ seats

    function join(
        uint256 tableId,
        uint8 seat,
        uint128 buyIn,
        BotKind botKind,
        bytes calldata inviteSig,
        SessionGrant calldata grant,
        bytes calldata grantSig
    ) external {
        // Field by field: the struct constructor would need every argument on the stack at once.
        JoinArgs memory a;
        a.seat = seat;
        a.buyIn = buyIn;
        a.botKind = botKind;
        a.inviteSig = inviteSig;
        a.grant = grant;
        a.grantSig = grantSig;
        _join(tableId, a);
    }

    function _join(uint256 tableId, JoinArgs memory a) private {
        SeatsLib.join(_table(tableId), _sessions, _deps(), tableId, a);
    }

    function topUp(uint256 tableId, uint128 amount) external {
        SeatsLib.topUp(_table(tableId), _sessions, _deps(), tableId, amount);
    }

    function topUpBond(uint256 tableId) external {
        SeatsLib.topUpBond(_table(tableId), _sessions, _deps(), tableId);
    }

    function sitOut(uint256 tableId) external {
        SeatsLib.sitOut(_table(tableId), tableId);
    }

    function sitIn(uint256 tableId) external {
        SeatsLib.sitIn(_table(tableId), tableId);
    }

    function postToEnter(uint256 tableId, bool on) external {
        SeatsLib.postToEnter(_table(tableId), on);
    }

    function leaveTable(uint256 tableId) external {
        SeatsLib.leaveTable(_table(tableId), _deps(), tableId);
    }

    function evict(uint256 tableId, uint8 seat) external {
        SeatsLib.evict(_table(tableId), _deps(), tableId, seat);
    }

    function setOperator(uint256 tableId, address newOperator, bytes calldata consentSig) external {
        SeatsLib.setOperator(_table(tableId), _domainSeparator(), tableId, newOperator, consentSig);
    }

    function revokeGrant(bytes32 grantId_) external {
        SeatsLib.revokeGrant(_sessions, grantId_);
    }

    // ------------------------------------------------------------------ hand

    function startHand(uint256 tableId) external {
        HandLib.startHand(_table(tableId), tableId);
    }

    function submitKey(uint256 tableId, Point calldata pk, KeyProof calldata proof) external {
        CryptoLib.submitKey(_table(tableId), _deps(), tableId, pk, proof);
    }

    function submitShuffle(
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        CryptoLib.submitShuffle(_table(tableId), _deps(), tableId, deckIn, deckOut, proof);
    }

    function submitShuffleLast(
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        CryptoLib.submitShuffleLast(_table(tableId), _deps(), tableId, deckIn, deckOut, proof);
    }

    // ------------------------------------------------------------------ new deck (§9)

    function submitReencrypt(
        uint256 tableId,
        Point[2] calldata holeH1,
        Point[2] calldata holeH2,
        ReencProof calldata holeProof
    ) external {
        RedealLib.submitReencrypt(_table(tableId), _deps(), tableId, holeH1, holeH2, holeProof);
    }

    function submitRedeal(
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        RedealLib.submitRedeal(_table(tableId), _deps(), tableId, deckIn, deckOut, proof);
    }

    function submitBlinds(
        uint256 tableId,
        uint8[] calldata candidates,
        Point[] calldata b1,
        Point[] calldata b2,
        BlindProof calldata proof
    ) external {
        RedealLib.submitBlinds(_table(tableId), _deps(), tableId, candidates, b1, b2, proof);
    }

    function submitOpenings(
        uint256 tableId,
        uint8[] calldata candidates,
        Point[] calldata e,
        DleqProof calldata proof
    ) external {
        RedealLib.submitOpenings(_table(tableId), _deps(), tableId, candidates, e, proof);
    }

    // ------------------------------------------------------------------ next hand (§6.10)

    function submitNextKey(
        uint256 tableId,
        uint64 handId,
        bytes32 participants,
        Point calldata pk,
        KeyProof calldata proof
    ) external {
        PrepLib.submitNextKey(_table(tableId), _deps(), tableId, handId, participants, pk, proof);
    }

    function submitNextShuffle(
        uint256 tableId,
        uint64 handId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        PrepLib.submitNextShuffle(_table(tableId), _deps(), tableId, handId, deckIn, deckOut, proof);
    }

    function submitNextShuffleLast(
        uint256 tableId,
        uint64 handId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        PrepLib.submitNextShuffleLast(_table(tableId), _deps(), tableId, handId, deckIn, deckOut, proof);
    }

    function submitShares(uint256 tableId, ShareBatch[] calldata batches) external {
        CryptoLib.submitShares(_table(tableId), _deps(), tableId, batches);
    }

    function act(
        uint256 tableId,
        uint64 handId,
        Street street,
        uint128 currentBet,
        Action action,
        uint128 raiseTo,
        ShareBatch[] calldata release
    ) external {
        Table storage t = _table(tableId);
        BettingLib.checkTurn(t, handId, street, currentBet);
        if (action == Action.Fold) {
            // A fold releases every unrevealed community card (section 6.5); with none left the
            // release is empty.
            BettingLib.foldWithRelease(t, _deps(), tableId, release);
        } else {
            if (release.length != 0) revert IllegalAction();
            BettingLib.act(t, tableId, action, raiseTo);
        }
    }

    function muck(uint256 tableId, uint64 handId) external {
        HandLib.muck(_table(tableId), tableId, handId);
    }

    function timeout(uint256 tableId) external {
        HandLib.timeout(_table(tableId), _deps(), tableId);
    }

    function settle(uint256 tableId) external {
        SettlementLib.settle(_table(tableId), _deps(), tableId);
    }

    // ------------------------------------------------------------------ views

    function tableView(uint256 tableId) external view returns (TableView memory) {
        return ViewLib.tableView(_table(tableId));
    }

    function seatOf(uint256 tableId, address account)
        external
        view
        returns (bool seated, uint8 seat, address owner)
    {
        Table storage t = _table(tableId);
        uint8 s = t.seatOf[account];
        if (s == 0) return (false, 0, address(0));
        seat = s - 1;
        return (true, seat, t.seats[seat].owner);
    }

    function tableRules(uint256 tableId)
        external
        view
        returns (uint8 maxMediumBots, uint8 maxStrongBots, bool chat)
    {
        TableParams storage p = _table(tableId).params;
        return (p.maxMediumBots, p.maxStrongBots, p.chat);
    }

    function handView(uint256 tableId) external view returns (HandView memory) {
        return ViewLib.handView(_table(tableId), tableId);
    }

    function obligations(uint256 tableId) external view returns (Obligation[] memory) {
        return ViewLib.obligations(_table(tableId), tableId);
    }

    function redealView(uint256 tableId) external view returns (RedealView memory) {
        return RedealLib.redealView(_table(tableId));
    }

    function nextHand(uint256 tableId) external view returns (NextHandView memory) {
        return PrepLib.nextHandView(_table(tableId));
    }

    function card(uint256 tableId, uint8 deckIndex)
        external
        view
        returns (Point memory c1, Point memory c2, Point memory acc, uint16 mask, uint8 cardId)
    {
        return ViewLib.card(_table(tableId), deckIndex);
    }

    function grantSpent(bytes32 grantId_) external view returns (uint128) {
        return _sessions.grants[grantId_].spent;
    }

    function grantRevoked(address owner, bytes32 grantId_) external view returns (bool) {
        return _sessions.revoked[owner][grantId_];
    }

    function grantId(SessionGrant calldata grant) external view returns (bytes32) {
        return Typed.digest(_domainSeparator(), Typed.grantStructHash(grant));
    }

    // ------------------------------------------------------------------ lobby views (§4.6)

    function openTables(uint256 start, uint256 count)
        external
        view
        returns (uint256 blockNumber, uint256 total, bytes memory entries)
    {
        (total, entries) = ViewLib.openTables(_tables, start, count);
        return (block.number, total, entries);
    }

    function tableInfos(uint256[] calldata ids) external view returns (TableInfo[] memory) {
        return ViewLib.tableInfos(_tables, nextTableId, ids);
    }
}
