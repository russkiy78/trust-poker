// SPDX-License-Identifier: MIT OR Apache-2.0
// Contract view types and enums: the mirror of contracts/src/interfaces/ITrustPokerTypes.sol kept
// by @trust-poker/core (client/core/src/chain/types.ts). Re-exported so the UI and the client core
// can never diverge.
import { HandState, type HandView } from '@trust-poker/core';

export {
  Action,
  HandOutcome,
  HandState,
  NONE,
  ObligationKind,
  RedealStep,
  SeatStatus,
  Street,
  TableMode,
  ZERO_ADDRESS,
  ZERO_HASH,
  ZERO_POINT,
  isZeroAddress,
  sameAddress,
} from '@trust-poker/core';
export type {
  Address,
  ChainPoint,
  HandPlayerView,
  HandView,
  Hex,
  Obligation,
  OpenTableSeat,
  Penalties,
  RedealView,
  SeatView,
  SessionGrant,
  TableInfo,
  TableParams,
  TableView,
  Timeouts,
} from '@trust-poker/core';

export const MAX_SEATS = 9;

/** Roster index of `seat` in the hand, or -1. */
export function rosterIndexOf(hand: HandView, seat: number): number {
  return hand.players.findIndex((p) => p.seat === seat);
}

/** The hand is in progress (not `Idle`). */
export const inHand = (hand: HandView): boolean => hand.state !== HandState.Idle;
