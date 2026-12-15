// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {Point, HandState, KeyEscrow, DleqProof} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Prep, Deps, MAX_SEATS} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {Escrow} from "./Escrow.sol";
import {G1} from "./G1.sol";
import {Ctx} from "./Ctx.sol";
import {SettlementLib} from "./SettlementLib.sol";
import {PrepLib} from "./PrepLib.sol";

/// @title Escrow complaints in a hand or a preparation (docs/PROTOCOL.md sections 6.10, 6.13).
/// @notice Linked library; runs in the core's storage context.
///
///         Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///         - reentrancy-events: every external call is a STATICCALL (verifiers, CardTable) or a
///           DELEGATECALL into the core's own linked libraries.
library ComplaintLib {
    // ------------------------------------------------------------------ complaints (section 6.13)

    /// @notice A recipient's complaint about the escrow share of `dealerSeat` encrypted to it, in
    ///         hand `handId`: the current hand, or the open preparation's (section 6.10).
    function complainEscrow(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        uint8 dealerSeat,
        KeyEscrow calldata escrow,
        Point calldata K,
        DleqProof calldata proof
    ) external {
        if (handId == t.handId) {
            _complainHand(t, deps, tableId, dealerSeat, escrow, K, proof);
        } else {
            _complainPrepared(t, deps, tableId, handId, dealerSeat, escrow, K, proof);
        }
    }

    /// @notice A complaint in the current hand: `KeyGen`, `Shuffle`, or `DealHole` before the
    ///         complainer's own `DealHole` transaction while another participant's is still
    ///         missing. A proven fault cancels the hand with the dealer as the offender (`P_pre`,
    ///         or `P_deal` in `DealHole`).
    function _complainHand(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 dealerSeat,
        KeyEscrow calldata escrow,
        Point calldata K,
        DleqProof calldata proof
    ) private {
        Hand storage h = t.hand;
        Escrow.Complaint memory c = _handComplaint(t, deps, tableId, dealerSeat);
        Escrow.checkHash(c.pk, escrow, h.escrowHash[c.dealer]);
        Escrow.convict(c, escrow, K, proof);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.EscrowComplaint(tableId, t.handId, dealerSeat, h.roster[c.recipient], false);
        uint128 penalty = h.state == HandState.DealHole ? t.params.penalties.deal : t.params.penalties.pre;
        SettlementLib.cancel(t, deps, tableId, HandOps.bit(c.dealer), penalty);
    }

    /// @notice The window (section 6.13), the complainer (the caller's seat) and the dealer
    ///         (`dealerSeat`, with a submitted key).
    function _handComplaint(Table storage t, Deps memory deps, uint256 tableId, uint8 dealerSeat)
        private
        view
        returns (Escrow.Complaint memory c)
    {
        Hand storage h = t.hand;
        HandState s = h.state;
        if (!h.resilient || (s != HandState.KeyGen && s != HandState.Shuffle && s != HandState.DealHole)) {
            revert ITrustPoker.WrongState();
        }
        uint8 j = HandOps.rosterIndex(t, msg.sender);
        // In DealHole only before the complainer's own shares and while another participant's
        // shares are still missing: once all others delivered, the complainer has seen its hole
        // cards and a complaint would be a cancel-at-will.
        if (s == HandState.DealHole) {
            uint16 own = HandOps.bit(j);
            if (h.pendingMask & own == 0 || h.pendingMask & ~own == 0) revert ITrustPoker.WrongState();
        }
        if (dealerSeat >= MAX_SEATS || h.rosterPos[dealerSeat] == 0) revert ITrustPoker.NotSeated();
        uint8 i = h.rosterPos[dealerSeat] - 1;
        if (i == j || h.keyMask & HandOps.bit(i) == 0) revert ITrustPoker.InvalidEscrow();
        c.sigma = deps.sigma;
        c.ctxDealer = Ctx.compute(Ctx.DOMAIN_ESCROW, tableId, t.handId, dealerSeat, t.seats[dealerSeat].owner);
        c.pk = G1.load(h.bpk[i]);
        c.encPk = G1.load(t.seats[h.roster[j]].encPk);
        c.dealer = i;
        c.recipient = j;
    }

    /// @notice A recipient's complaint about a prepared escrow (sections 6.10, 6.13): a proven
    ///         fault discards the preparation; nobody is penalized (inv. 15).
    function _complainPrepared(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        uint8 dealerSeat,
        KeyEscrow calldata escrow,
        Point calldata K,
        DleqProof calldata proof
    ) private {
        Prep storage p = t.prep;
        Escrow.Complaint memory c = _prepComplaint(t, deps, tableId, handId, dealerSeat);
        Escrow.checkHash(c.pk, escrow, p.escrowHash[c.dealer]);
        Escrow.convict(c, escrow, K, proof);
        p.handId = 0;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.EscrowComplaint(tableId, handId, dealerSeat, p.roster[c.recipient], true);
    }

    /// @notice The window (an open, current resilient preparation of `handId`), the complainer
    ///         (the caller's seat in it) and the dealer (`dealerSeat`, with a prepared key).
    function _prepComplaint(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint64 handId,
        uint8 dealerSeat
    ) private view returns (Escrow.Complaint memory c) {
        Prep storage p = t.prep;
        if (t.handId == 0 || handId != t.handId + 1 || p.handId != handId || !p.resilient) {
            revert ITrustPoker.WrongState();
        }
        if (p.fingerprint != PrepLib.fingerprint(t, p.roster, p.n)) revert ITrustPoker.WrongState();
        uint8 j = PrepLib.index(t);
        if (dealerSeat >= MAX_SEATS || p.players & HandOps.bit(dealerSeat) == 0) {
            revert ITrustPoker.NotSeated();
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 i = uint8(HandOps.count(p.players & (HandOps.bit(dealerSeat) - 1)));
        if (i == j || p.keyMask & HandOps.bit(i) == 0) revert ITrustPoker.InvalidEscrow();
        c.sigma = deps.sigma;
        c.ctxDealer = Ctx.compute(Ctx.DOMAIN_ESCROW, tableId, handId, dealerSeat, t.seats[dealerSeat].owner);
        c.pk = G1.load(p.bpk[i]);
        c.encPk = G1.load(t.seats[p.roster[j]].encPk);
        c.dealer = i;
        c.recipient = j;
    }
}
