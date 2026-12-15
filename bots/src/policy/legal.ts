// SPDX-License-Identifier: MIT OR Apache-2.0
// Legal betting actions per docs/PROTOCOL.md §7 (No-Limit Hold'em), written against the core's
// HandView / HandPlayerView types. Independent of the app's betting helpers.
//
// §7.2: fold always; check if street_i = currentBet; call if street_i < currentBet (pays
// min(currentBet − street_i, stack), a short call is all-in); raiseTo(total) if raising is open,
// total > currentBet and total − street_i ≤ stack.
// §7.3: a raise is full if total − currentBet ≥ raiseIncrement; a smaller raise is legal only as an
// all-in. Raising is open if the player has not acted in this round, or currentBet − level_i ≥
// raiseIncrement. Postflop the first bet is a raiseTo from currentBet = 0 with minimum BB
// (raiseIncrement starts at BB on every street).
import { Action, type HandPlayerView, type HandView, type TableView } from '@trust-poker/core';

export interface BetState {
  currentBet: bigint;
  raiseIncrement: bigint;
  me: {
    streetAmount: bigint;
    /** Chips behind (the seat's stack during the hand). */
    stack: bigint;
    level: bigint;
    acted: boolean;
  };
}

export interface Legal {
  /** currentBet − street_i (0 when checking is possible). */
  toCall: bigint;
  canCheck: boolean;
  canCall: boolean;
  /** What a call pays: min(toCall, stack). */
  callAmount: bigint;
  /** Raising is open (§7.3) and the stack can exceed currentBet. */
  canRaise: boolean;
  /** Smallest legal total: the full minimum raise, or the all-in when the stack is short of it. */
  minRaiseTo: bigint;
  /** All-in total: street_i + stack. */
  maxRaiseTo: bigint;
  /** currentBet + raiseIncrement. */
  fullRaiseTo: bigint;
}

export type BetDecision = { action: Action; raiseTo?: bigint };

/** §7.3: raising is open. */
export function raiseOpen(s: BetState): boolean {
  return !s.me.acted || s.currentBet - s.me.level >= s.raiseIncrement;
}

export function legalActions(s: BetState): Legal {
  const toCallRaw = s.currentBet - s.me.streetAmount;
  const toCall = toCallRaw > 0n ? toCallRaw : 0n;
  const maxRaiseTo = s.me.streetAmount + s.me.stack;
  const fullRaiseTo = s.currentBet + s.raiseIncrement;
  const canRaise = raiseOpen(s) && maxRaiseTo > s.currentBet;
  return {
    toCall,
    canCheck: toCall === 0n,
    canCall: toCall > 0n,
    callAmount: toCall < s.me.stack ? toCall : s.me.stack,
    canRaise,
    minRaiseTo: canRaise ? (fullRaiseTo < maxRaiseTo ? fullRaiseTo : maxRaiseTo) : 0n,
    maxRaiseTo,
    fullRaiseTo,
  };
}

/** Independent check of a decision against §7.2/§7.3 (used by tests and before sending). */
export function isLegal(d: BetDecision, s: BetState): boolean {
  switch (d.action) {
    case Action.Fold:
      return true;
    case Action.Check:
      return s.me.streetAmount === s.currentBet;
    case Action.Call:
      return s.me.streetAmount < s.currentBet;
    case Action.RaiseTo: {
      const total = d.raiseTo;
      if (total === undefined || !raiseOpen(s)) return false;
      if (total <= s.currentBet || total - s.me.streetAmount > s.me.stack) return false;
      const full = total - s.currentBet >= s.raiseIncrement;
      const allIn = total - s.me.streetAmount === s.me.stack;
      return full || allIn;
    }
    default:
      return false;
  }
}

/** What a strategy wants; `legalize` turns it into a legal action. */
export type Intent =
  | { kind: 'fold' }
  | { kind: 'checkFold' }
  | { kind: 'checkCall' }
  /** Raise (or bet) to `to`; `allowAllIn` false never commits the whole stack by raising. */
  | { kind: 'raise'; to: bigint; allowAllIn: boolean }
  | { kind: 'allIn' };

/**
 * A legal decision for `intent`: never folds when checking is free; a raise below the minimum
 * becomes the minimum, above the stack becomes the all-in; a raise that is closed or impossible,
 * or an all-in the intent does not allow, becomes check/call.
 */
export function legalize(intent: Intent, s: BetState): BetDecision {
  const l = legalActions(s);
  const checkOrCall: BetDecision = l.canCheck ? { action: Action.Check } : { action: Action.Call };
  switch (intent.kind) {
    case 'fold':
    case 'checkFold':
      return l.canCheck ? { action: Action.Check } : { action: Action.Fold };
    case 'checkCall':
      return checkOrCall;
    case 'allIn':
      return l.canRaise ? { action: Action.RaiseTo, raiseTo: l.maxRaiseTo } : checkOrCall;
    case 'raise': {
      if (!l.canRaise) return checkOrCall;
      let to = intent.to < l.minRaiseTo ? l.minRaiseTo : intent.to;
      if (to >= l.maxRaiseTo) to = l.maxRaiseTo;
      if (to === l.maxRaiseTo && !intent.allowAllIn) return checkOrCall;
      return { action: Action.RaiseTo, raiseTo: to };
    }
  }
}

/** BetState of roster entry `me` from a snapshot (the seat's stack is its chips behind). */
export function betStateOf(hand: HandView, table: TableView, me: HandPlayerView): BetState {
  return {
    currentBet: hand.currentBet,
    raiseIncrement: hand.raiseIncrement,
    me: { streetAmount: me.streetAmount, stack: table.seats[me.seat]?.stack ?? 0n, level: me.level, acted: me.acted },
  };
}
