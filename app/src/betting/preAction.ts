// SPDX-License-Identifier: MIT OR Apache-2.0
// Pre-actions (CLIENT.md §4 "Pre-actions"): while another player is to act, the waiting player
// ticks what to do when the turn comes, as at every online poker table. Pure functions; the action
// bar keeps the one ticked box and sends it through the same `act` as a click.
//
// A tick is bound to the betting round it was made in (table, hand, street) and is never carried into the
// next one. "Check" and "Call X" answer the bet as it stood: a bet or raise (a new `currentBet`)
// cancels them. "Check/Fold" and "Call any" hold whatever happens before the turn.
import { Action, Street } from '../model/types';
import { toAct, type ActCall, type LegalActions } from './betting';

/**
 * The betting round as the player sees it: the table (one screen can switch tables) and the triple
 * from `handView` that also binds `act` (PROTOCOL §7.2).
 */
export interface Turn {
  tableId: bigint;
  handId: bigint;
  street: Street;
  currentBet: bigint;
}

/** A player waiting for their turn in a betting round, with the price of a call right now. */
export interface Waiting extends Turn {
  /** Chips a call would cost now: min(currentBet − streetAmount, stack); 0 = checking is free. */
  toCall: bigint;
  /** The call would put the player all-in. */
  callAllIn: boolean;
}

/**
 * One box of each slot is shown at a time: `checkFold` reads "Check/Fold" while checking is free and
 * "Fold" facing a bet; `checkCall` reads "Check" or "Call X"; `callAny` checks or calls anything.
 */
export type PreKind = 'checkFold' | 'checkCall' | 'callAny';

export interface PreAction extends Turn {
  kind: PreKind;
}

export type PreLabel = 'checkFold' | 'fold' | 'check' | 'call' | 'callAllIn' | 'callAny';

export interface PreOption {
  kind: PreKind;
  label: PreLabel;
  /** Call amount (labels `call`, `callAllIn`). */
  amount?: bigint;
}

/** The three boxes for the situation, left to right under Fold, Check/Call and Raise. */
export function preOptions(w: Waiting): PreOption[] {
  const free = w.toCall === 0n;
  return [
    { kind: 'checkFold', label: free ? 'checkFold' : 'fold' },
    free ? { kind: 'checkCall', label: 'check' } : { kind: 'checkCall', label: w.callAllIn ? 'callAllIn' : 'call', amount: w.toCall },
    { kind: 'callAny', label: 'callAny' },
  ];
}

/** The tick still applies in this round: same table, hand and street; "Check"/"Call X" also the same bet. */
export function preHolds(pre: PreAction, now: Turn): boolean {
  if (pre.tableId !== now.tableId || pre.handId !== now.handId || pre.street !== now.street) return false;
  return pre.kind !== 'checkCall' || pre.currentBet === now.currentBet;
}

/** Clicking a box ticks it (unticking any other); clicking the ticked one unticks it. */
export function togglePre(cur: PreAction | null, kind: PreKind, now: Turn): PreAction | null {
  if (cur && cur.kind === kind && preHolds(cur, now)) return null;
  return { kind, tableId: now.tableId, handId: now.handId, street: now.street, currentBet: now.currentBet };
}

/**
 * The action a tick plays when the player's turn comes (`now` and `legal` of that turn), or null if
 * the tick no longer holds. Never folds when checking is free.
 */
export function preFire(pre: PreAction, now: Turn, legal: LegalActions): ActCall | null {
  if (!preHolds(pre, now)) return null;
  switch (pre.kind) {
    case 'checkFold':
      return legal.check ? { action: Action.Check, raiseTo: 0n } : { action: Action.Fold, raiseTo: 0n };
    case 'checkCall':
    case 'callAny':
      return toAct('checkCall', legal, 0n);
  }
}
