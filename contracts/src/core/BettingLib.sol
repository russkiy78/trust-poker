// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {HandState, Street, Action, ShareBatch} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, Deps} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {CryptoLib} from "./CryptoLib.sol";

/// @title Betting actions (docs/PROTOCOL.md sections 6.5 and 7).
/// @notice Linked library; runs in the core's storage context. The rules themselves live in
///         `HandOps.applyAction` and `HandOps.advance` (shared with the timeout handler).
library BettingLib {
    /// @notice Action other than a fold of the player to act (sections 7.2, 7.3), then the checks
    ///         of section 6.5.
    function act(Table storage t, uint256 tableId, Action action, uint128 raiseTo) external {
        uint8 i = _toAct(t);
        HandOps.applyAction(t, tableId, i, action, raiseTo, false);
        HandOps.advance(t, tableId);
    }

    /// @notice Every voluntary fold: it carries release shares for exactly the unrevealed
    ///         community cards (none on the river), so the player is released at once (section
    ///         6.5). Only a timeout fold leaves a player unreleased.
    function foldWithRelease(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        ShareBatch[] calldata release
    ) external {
        uint8 i = _toAct(t);
        HandOps.applyAction(t, tableId, i, Action.Fold, 0, false);
        CryptoLib.acceptRelease(t, deps, tableId, i, release);
        HandOps.advance(t, tableId);
    }

    /// @notice The action names the turn it answers (section 7.2): the hand, the street and the
    ///         current bet. A player acts at most once per (street, current bet) of a hand: after
    ///         acting it is asked again only after a raise, which changes the current bet. So a
    ///         delayed transaction can never act in a later turn.
    function checkTurn(Table storage t, uint64 handId, Street street, uint128 currentBet) external view {
        Hand storage h = t.hand;
        if (h.state != HandState.Bet) revert ITrustPoker.WrongState();
        if (handId != t.handId || street != h.street || currentBet != h.currentBet) {
            revert ITrustPoker.StaleAction();
        }
    }

    /// @notice Roster index of the caller, who must be the player to act.
    function _toAct(Table storage t) private view returns (uint8 i) {
        Hand storage h = t.hand;
        if (h.state != HandState.Bet) revert ITrustPoker.WrongState();
        i = HandOps.rosterIndex(t, msg.sender);
        if (i != h.toAct) revert ITrustPoker.NotYourTurn();
    }
}
