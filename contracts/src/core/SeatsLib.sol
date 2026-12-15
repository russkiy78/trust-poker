// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {SignatureCheckerLib} from "solady/utils/SignatureCheckerLib.sol";
import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {IBank} from "../interfaces/IBank.sol";
import {
    Point,
    TableParams,
    SeatStatus,
    SessionGrant,
    Timeouts,
    Penalties,
    BotKind,
    TableMode
} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Seat, Deps, Sessions, GrantState, JoinArgs, MAX_SEATS} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {OpenTables} from "./OpenTables.sol";
import {G1} from "./G1.sol";
import {Typed} from "./Typed.sol";
import {Ctx} from "./Ctx.sol";
import {KeyOps} from "./KeyOps.sol";

/// @title Tables and seats (docs/PROTOCOL.md sections 4.1 to 4.5).
/// @notice Linked library; runs in the core's storage context.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - block-timestamp: protocol time is block.timestamp (PROTOCOL section 4.4); validators can shift
///           it by seconds only.
///         - reentrancy-events: every external call is a STATICCALL (verifiers, CardTable), a DELEGATECALL
///           into the core's own linked libraries, or a call to the bank bound to this core, which does not
///           call back.
///         - unsafe-typecast: roster and deck indices (< 32), seat counts (<= 9), masks of those, timestamps
///           and block numbers (fit uint32/uint64), amounts bounded by the uint96 caps of section 4.1.
library SeatsLib {
    /// @dev Upper bound for buy-ins and bonds, so that per-table sums never overflow uint128.
    uint128 internal constant MAX_AMOUNT = type(uint96).max;

    // ------------------------------------------------------------------ tables (section 4.1)

    /// @dev Table names (section 4.1): characters (bytes that are not UTF-8 continuation
    ///      bytes) and bytes at most.
    uint256 internal constant NAME_MAX_CHARS = 20;
    uint256 internal constant NAME_MAX_BYTES = 80;

    /// @notice The EIP-712 digest of `grant` under the core's domain: its `grantId` (section 4.2).
    function grantDigest(bytes32 domainSeparator, SessionGrant calldata grant)
        external
        pure
        returns (bytes32)
    {
        return Typed.digest(domainSeparator, Typed.grantStructHash(grant));
    }

    /// @notice Validates `params`, resolves defaults (zero = default), stores the table. The host
    ///         (section 4.1) is the grant owner in grant mode, else the caller; the caller is
    ///         the host operator in both modes.
    function createTable(
        Table storage t,
        Sessions storage ss,
        Deps memory deps,
        uint256 tableId,
        TableParams calldata params,
        SessionGrant calldata grant,
        bytes calldata grantSig
    ) external {
        TableParams memory p = params;
        _resolveDefaults(p);
        _validate(p);
        address host = msg.sender;
        if (grant.session != address(0) || grantSig.length != 0) {
            (host,) = _verifyGrant(ss, deps, tableId, grant, grantSig);
        }
        t.params = p;
        // J is meaningful from `Shuffle` on. A non-zero placeholder (the generator) lets the last
        // key of the table's first hand overwrite warm non-zero slots instead of fresh ones.
        G1.store(t.hand.J, G1.generator());
        t.host = host;
        // forge-lint: disable-next-line(unsafe-typecast)
        t.createdBlock = uint64(block.number);
        t.hostOperator = msg.sender;
        if (p.inviteSigner != address(0)) t.inviteSigner = p.inviteSigner;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.TableCreated(tableId, host, p);
    }

    function _resolveDefaults(TableParams memory p) private pure {
        uint128 bb = p.bigBlind;
        if (p.bond == 0) {
            // Section 4.1: 10·BB, at a table with dynamic penalties at least a quarter of maxBuyIn.
            uint128 bond = 10 * bb;
            uint128 quarter = _quarter(p.maxBuyIn);
            if (p.dynamicPenalty != 0 && quarter > bond) bond = quarter;
            p.bond = bond;
        }
        Timeouts memory to = p.timeouts;
        if (to.keyGen == 0) to.keyGen = 60;
        if (to.shuffleRound == 0) to.shuffleRound = 120;
        if (to.dealHole == 0) to.dealHole = 60;
        if (to.action == 0) to.action = 45;
        if (to.reveal == 0) to.reveal = 60;
        Penalties memory pe = p.penalties;
        if (pe.pre == 0) pe.pre = bb;
        if (pe.deal == 0) pe.deal = 2 * bb;
        if (pe.mid == 0) pe.mid = 5 * bb;
        if (p.strikeLimit == 0) p.strikeLimit = 3;
        if (p.strikeDecayHands == 0) p.strikeDecayHands = 20;
        if (p.maxSitOutTime == 0) p.maxSitOutTime = 900;
    }

    function _validate(TableParams memory p) private pure {
        bool ok = p.maxSeats >= 2 && p.maxSeats <= MAX_SEATS && p.smallBlind > 0 && p.smallBlind <= p.bigBlind
            && p.bigBlind <= p.minBuyIn && p.minBuyIn <= p.maxBuyIn && p.maxBuyIn <= MAX_AMOUNT
            && p.bond <= MAX_AMOUNT;
        // Penalties (sections 4.1, 8): BB <= P_pre <= P_deal <= P_mid <= bond. Every offender loses
        // at least P_pre (inv. 4), and a full bond covers any single penalty.
        Penalties memory pe = p.penalties;
        ok = ok && p.bigBlind <= pe.pre && pe.pre <= pe.deal && pe.deal <= pe.mid && pe.mid <= p.bond;
        // Bot limits (section 4.1): at least one seat is left for a person.
        ok = ok && uint256(p.maxMediumBots) + p.maxStrongBots < p.maxSeats;
        // Dynamic penalties (sections 4.1, 8.12): off, 50, 75 or 100; resilient tables only, with a
        // bond of at least a quarter of the largest buy-in.
        uint8 dyn = p.dynamicPenalty;
        if (dyn != 0) {
            ok = ok && (dyn == 50 || dyn == 75 || dyn == 100) && p.mode == TableMode.Resilient
                && p.bond >= _quarter(p.maxBuyIn);
        }
        Timeouts memory to = p.timeouts;
        ok = ok && _inRange(to.keyGen, 30, 300) && _inRange(to.shuffleRound, 60, 600)
            && _inRange(to.dealHole, 30, 300) && _inRange(to.action, 15, 300) && _inRange(to.reveal, 30, 300);
        if (!ok) revert ITrustPoker.InvalidParams();
        if (!_nameFits(p.name)) revert ITrustPoker.NameTooLong();
    }

    /// @notice Section 4.1: at most `NAME_MAX_CHARS` characters and `NAME_MAX_BYTES` bytes.
    ///         The encoding is not checked; continuation bytes simply do not count as characters.
    function _nameFits(string memory name) private pure returns (bool) {
        bytes memory b = bytes(name);
        if (b.length > NAME_MAX_BYTES) return false;
        uint256 chars = 0;
        for (uint256 i; i < b.length; ++i) {
            if (uint8(b[i]) & 0xC0 != 0x80) ++chars;
        }
        return chars <= NAME_MAX_CHARS;
    }

    /// @notice `⌈x / 4⌉`.
    function _quarter(uint128 x) private pure returns (uint128) {
        return x / 4 + (x % 4 == 0 ? 0 : 1);
    }

    function _inRange(uint32 v, uint32 lo, uint32 hi) private pure returns (bool) {
        return v >= lo && v <= hi;
    }

    /// @notice Host or host operator of a private table (section 4.3). Revokes all earlier invites.
    function setInviteSigner(Table storage t, uint256 tableId, address newSigner) external {
        _checkHost(t);
        if (newSigner == address(0)) revert ITrustPoker.ZeroInviteSigner();
        t.inviteSigner = newSigner;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.InviteSignerChanged(tableId, newSigner);
    }

    /// @notice Host or host operator of a private table (section 4.3): new bot limits and
    ///         chat switch. The limits bind later joins only; seated bots stay.
    function setTableRules(
        Table storage t,
        uint256 tableId,
        uint8 maxMediumBots,
        uint8 maxStrongBots,
        bool chat
    ) external {
        _checkHost(t);
        TableParams storage p = t.params;
        if (uint256(maxMediumBots) + maxStrongBots >= p.maxSeats) revert ITrustPoker.InvalidParams();
        p.maxMediumBots = maxMediumBots;
        p.maxStrongBots = maxStrongBots;
        p.chat = chat;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.TableRulesChanged(tableId, maxMediumBots, maxStrongBots, chat);
    }

    /// @notice The host's rights exist only on a private table (section 4.3): a public table never
    ///         changes after creation.
    function _checkHost(Table storage t) private view {
        if (t.inviteSigner == address(0) || (msg.sender != t.host && msg.sender != t.hostOperator)) {
            revert ITrustPoker.NotHost();
        }
    }

    // ------------------------------------------------------------------ join (sections 4.2, 4.3, 4.5)

    function join(
        Table storage t,
        Sessions storage ss,
        Deps memory deps,
        uint256 tableId,
        JoinArgs calldata a
    ) external {
        _checkSeatAndBuyIn(t, a.seat, a.buyIn);
        if (a.botKind != BotKind.None) _checkBotLimit(t, a.botKind);
        (address owner, bytes32 grantId) = _resolveOwner(t, ss, deps, tableId, a.buyIn, a.grant, a.grantSig);
        if (t.inviteSigner != address(0)) _checkInvite(t, deps.domainSeparator, tableId, owner, a.inviteSig);
        // Section 4.2: the seat key, not O, with a `seat`-domain key proof (its `G1MSM` validates it).
        KeyOps.verifyPlainKey(
            deps, Ctx.compute(Ctx.DOMAIN_SEAT, tableId, 0, a.seat, owner), a.encPk, a.keyProof, new Point[](0)
        );
        _seat(t, deps.bank, tableId, a.seat, owner, grantId, a);
    }

    /// @notice Section 4.2: a declared bot is rejected once the occupied seats that declared
    ///         its kind reach the table's limit for that kind.
    function _checkBotLimit(Table storage t, BotKind kind) private view {
        TableParams storage p = t.params;
        uint256 limit = kind == BotKind.Medium ? p.maxMediumBots : p.maxStrongBots;
        uint256 n = 0;
        uint256 seats = p.maxSeats;
        for (uint256 i; i < seats; ++i) {
            Seat storage s = t.seats[i];
            if (s.owner != address(0) && s.botKind == kind) ++n;
        }
        if (n >= limit) revert ITrustPoker.BotLimitReached();
    }

    /// @notice Private table (section 4.3): `Invite(tableId, owner)` signed by `inviteSigner`.
    function _checkInvite(
        Table storage t,
        bytes32 domainSeparator,
        uint256 tableId,
        address owner,
        bytes calldata inviteSig
    ) private view {
        bytes32 digest = Typed.digest(domainSeparator, Typed.inviteStructHash(tableId, owner));
        if (!SignatureCheckerLib.isValidSignatureNowCalldata(t.inviteSigner, digest, inviteSig)) {
            revert ITrustPoker.BadInvite();
        }
    }

    /// @notice Writes the new seat (the caller is its operator) and locks the owner's funds.
    function _seat(
        Table storage t,
        address bank,
        uint256 tableId,
        uint8 seat,
        address owner,
        bytes32 grantId,
        JoinArgs calldata a
    ) private {
        Seat storage s = t.seats[seat];
        uint128 buyIn = a.buyIn;
        BotKind botKind = a.botKind;
        s.owner = owner;
        s.status = SeatStatus.Ready;
        s.operator = msg.sender;
        s.botKind = botKind;
        s.stack = buyIn;
        uint128 bond = t.params.bond;
        s.bond = bond;
        s.grantId = grantId;
        G1.storeCd(s.encPk, a.encPk);
        // Strikes from an earlier seat of the same owner at this table (section 8.9).
        uint8 strikes = t.strikesOf[owner];
        if (strikes != 0) s.strikes = strikes;
        t.seatOf[owner] = seat + 1;
        t.seatOf[msg.sender] = seat + 1;
        // Section 4.6: the first seat taken opens the table.
        if (++t.seated == 1) OpenTables.add(tableId);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.SeatJoined(tableId, seat, owner, msg.sender, grantId, buyIn, botKind, a.encPk);
        IBank(bank).lock(owner, uint256(buyIn) + bond);
    }

    function _checkSeatAndBuyIn(Table storage t, uint8 seat, uint128 buyIn) private view {
        TableParams storage p = t.params;
        if (seat >= p.maxSeats) revert ITrustPoker.SeatOutOfRange();
        if (t.seats[seat].owner != address(0)) revert ITrustPoker.SeatTaken();
        if (t.seatOf[msg.sender] != 0) revert ITrustPoker.AlreadySeated();
        if (buyIn < p.minBuyIn || buyIn > p.maxBuyIn) revert ITrustPoker.BuyInOutOfRange();
    }

    /// @notice Direct mode: owner = operator = caller. Grant mode (section 4.5): checks the
    ///         grant and charges `buyIn + bond` to its budget.
    function _resolveOwner(
        Table storage t,
        Sessions storage ss,
        Deps memory deps,
        uint256 tableId,
        uint128 buyIn,
        SessionGrant calldata grant,
        bytes calldata grantSig
    ) private returns (address owner, bytes32 grantId) {
        if (grant.session == address(0) && grantSig.length == 0) {
            return (msg.sender, bytes32(0));
        }
        (owner, grantId) = _verifyGrant(ss, deps, tableId, grant, grantSig);
        if (t.seatOf[owner] != 0) revert ITrustPoker.AlreadySeated();
        GrantState storage g = ss.grants[grantId];
        if (g.owner == address(0)) {
            g.owner = owner;
            g.expiry = grant.expiry;
            g.maxLock = grant.maxLock;
        }
        _charge(g, uint256(buyIn) + t.params.bond);
    }

    /// @notice Section 4.5: the caller is the grant's session, the grant is for `tableId` or any
    ///         table, not expired, not revoked, and signed by its owner.
    function _verifyGrant(
        Sessions storage ss,
        Deps memory deps,
        uint256 tableId,
        SessionGrant calldata grant,
        bytes calldata grantSig
    ) private view returns (address owner, bytes32 grantId) {
        owner = grant.owner;
        if (msg.sender != grant.session || owner == address(0)) revert ITrustPoker.InvalidGrant();
        if (grant.tableId != 0 && grant.tableId != tableId) revert ITrustPoker.InvalidGrant();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > grant.expiry) revert ITrustPoker.ExpiredGrant();
        grantId = Typed.digest(deps.domainSeparator, Typed.grantStructHash(grant));
        if (ss.revoked[owner][grantId]) revert ITrustPoker.RevokedGrant();
        if (!SignatureCheckerLib.isValidSignatureNowCalldata(owner, grantId, grantSig)) {
            revert ITrustPoker.InvalidGrant();
        }
    }

    function _charge(GrantState storage g, uint256 amount) private {
        uint256 spent = g.spent + amount;
        if (spent > g.maxLock) revert ITrustPoker.GrantBudgetExceeded();
        // forge-lint: disable-next-line(unsafe-typecast)
        g.spent = uint128(spent);
    }

    // ------------------------------------------------------------------ seat management (section 4.2)

    function topUp(Table storage t, Sessions storage ss, Deps memory deps, uint256 tableId, uint128 amount)
        external
    {
        uint8 seatIdx = HandOps.managedSeat(t, msg.sender);
        if (HandOps.inHand(t, seatIdx)) revert ITrustPoker.InHand();
        Seat storage s = t.seats[seatIdx];
        uint128 stack = s.stack + amount;
        if (amount == 0 || stack > t.params.maxBuyIn) revert ITrustPoker.BuyInOutOfRange();
        _chargeOperatorLock(ss, s, amount);
        s.stack = stack;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.ToppedUp(tableId, seatIdx, amount, 0);
        IBank(deps.bank).lock(s.owner, amount);
    }

    function topUpBond(Table storage t, Sessions storage ss, Deps memory deps, uint256 tableId) external {
        uint8 seatIdx = HandOps.managedSeat(t, msg.sender);
        if (HandOps.inHand(t, seatIdx)) revert ITrustPoker.InHand();
        Seat storage s = t.seats[seatIdx];
        uint128 full = t.params.bond;
        uint128 missing = full - s.bond;
        if (missing == 0) return;
        _chargeOperatorLock(ss, s, missing);
        s.bond = full;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.ToppedUp(tableId, seatIdx, 0, missing);
        IBank(deps.bank).lock(s.owner, missing);
    }

    /// @notice Locks by the owner are free of grant checks. Locks by an operator need the
    ///         seat's grant: not expired, not revoked, within budget (section 4.5). An operator
    ///         without a grant (set by `setOperator` on a direct seat) may not lock funds.
    function _chargeOperatorLock(Sessions storage ss, Seat storage s, uint256 amount) private {
        address owner = s.owner;
        if (msg.sender == owner) return;
        bytes32 grantId = s.grantId;
        if (grantId == bytes32(0)) revert ITrustPoker.NotOwner();
        GrantState storage g = ss.grants[grantId];
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > g.expiry) revert ITrustPoker.ExpiredGrant();
        if (ss.revoked[owner][grantId]) revert ITrustPoker.RevokedGrant();
        _charge(g, amount);
    }

    function sitOut(Table storage t, uint256 tableId) external {
        uint8 seatIdx = HandOps.managedSeat(t, msg.sender);
        Seat storage s = t.seats[seatIdx];
        if (HandOps.inHand(t, seatIdx)) {
            s.sitOutNext = true;
        } else if (s.status == SeatStatus.Ready) {
            HandOps.sitOut(t, tableId, seatIdx);
        }
        // Already sitting out: nothing changes (the eviction clock keeps running).
    }

    function sitIn(Table storage t, uint256 tableId) external {
        uint8 seatIdx = HandOps.managedSeat(t, msg.sender);
        Seat storage s = t.seats[seatIdx];
        if (s.status != SeatStatus.SittingOut) revert ITrustPoker.NotSittingOut();
        if (s.stack == 0 || s.bond < t.params.bond) revert ITrustPoker.SitInNotAllowed();
        s.status = SeatStatus.Ready;
        s.established = false;
        // `sitOutSince` stays: the eviction clock is cleared only when the seat is dealt into a
        // hand (section 4.2), so sitting in and out again cannot restart it.
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.SeatStatusChanged(tableId, seatIdx, uint8(SeatStatus.Ready));
    }

    /// @notice Section 4.2: sets or clears the seat's `postToEnter` flag (section 5 rule 5a).
    ///         A seat with strikes waits for the big blind (THREAT_MODEL, serial griefing). The flag
    ///         is cleared when the seat is dealt in (`HandLib`) or sits out (`HandOps.sitOut`). Strikes come
    ///         only with a penalty in a hand, which makes the seat sit out at that hand's end, so at
    ///         `startHand` a set flag comes with `strikes = 0` (`HandLib` checks it anyway).
    function postToEnter(Table storage t, bool on) external {
        Seat storage s = t.seats[HandOps.managedSeat(t, msg.sender)];
        if (on && s.strikes != 0) revert ITrustPoker.PostNotAllowed();
        s.postToEnter = on;
    }

    function leaveTable(Table storage t, Deps memory deps, uint256 tableId) external {
        uint8 seatIdx = HandOps.managedSeat(t, msg.sender);
        if (HandOps.inHand(t, seatIdx)) {
            t.seats[seatIdx].leaveRequested = true;
        } else {
            HandOps.vacate(t, deps.bank, tableId, seatIdx);
        }
    }

    function evict(Table storage t, Deps memory deps, uint256 tableId, uint8 seatIdx) external {
        if (seatIdx >= t.params.maxSeats) revert ITrustPoker.SeatOutOfRange();
        Seat storage s = t.seats[seatIdx];
        if (s.owner == address(0)) revert ITrustPoker.NotSeated();
        if (s.status != SeatStatus.SittingOut) revert ITrustPoker.NotSittingOut();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= uint256(s.sitOutSince) + t.params.maxSitOutTime) {
            revert ITrustPoker.EvictTooEarly();
        }
        HandOps.vacate(t, deps.bank, tableId, seatIdx);
    }

    // ------------------------------------------------------------------ sessions (section 4.5)

    /// @notice Owner only. `newOperator` must not be tied to another seat of the table and, unless
    ///         it is the owner, must consent: an EIP-712 `OperatorConsent(tableId, owner, operator)`
    ///         signature (ECDSA or ERC-1271). Without consent an owner could bind any address and
    ///         lock it out of the table (second independent review, L-2).
    function setOperator(
        Table storage t,
        bytes32 domainSeparator,
        uint256 tableId,
        address newOperator,
        bytes calldata consentSig
    ) external {
        uint8 seatIdx = HandOps.managedSeat(t, msg.sender);
        Seat storage s = t.seats[seatIdx];
        address owner = s.owner;
        if (msg.sender != owner) revert ITrustPoker.NotOwner();
        if (newOperator == address(0)) revert ITrustPoker.NotOperator();
        uint8 other = t.seatOf[newOperator];
        if (other != 0 && other != seatIdx + 1) revert ITrustPoker.AlreadySeated();
        address old = s.operator;
        if (old == newOperator) return;
        if (newOperator != owner) {
            bytes32 digest =
                Typed.digest(domainSeparator, Typed.operatorConsentStructHash(tableId, owner, newOperator));
            if (!SignatureCheckerLib.isValidSignatureNowCalldata(newOperator, digest, consentSig)) {
                revert ITrustPoker.InvalidConsent();
            }
        }
        if (old != owner) delete t.seatOf[old];
        t.seatOf[newOperator] = seatIdx + 1;
        s.operator = newOperator;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.OperatorChanged(tableId, seatIdx, old, newOperator);
    }

    /// @notice The caller revokes its own grant. A grant already used by another owner cannot
    ///         be revoked by the caller.
    function revokeGrant(Sessions storage ss, bytes32 grantId) external {
        address recorded = ss.grants[grantId].owner;
        if (recorded != address(0) && recorded != msg.sender) revert ITrustPoker.NotOwner();
        ss.revoked[msg.sender][grantId] = true;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.GrantRevoked(msg.sender, grantId);
    }
}
