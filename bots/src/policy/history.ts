// SPDX-License-Identifier: MIT OR Apache-2.0
// A hand as the table shows it — participants, blinds, every betting action, the hole cards shown
// at the showdown — and its replay: the table state just before each action (pot, currentBet,
// raises so far, bet size). Used by the strong strategy (./strong.ts) to track opponents' ranges
// within a hand and their habits across hands (./model.ts). The simulator fills it as it deals; on
// chain it comes from the core's events (HandStarted, StateChanged, ActionTaken, CardRevealed).
// Never holds hidden information: only what every player at the table sees.
import { Action } from '@trust-poker/core';

export interface TablePlayer {
  seat: number;
  /** Stable identity: the owner address on chain, the player's id in the simulator. */
  id: string;
  /** Chips at the start of the hand (before the blinds). */
  startStack: bigint;
}

export interface ActionRecord {
  seat: number;
  street: number;
  action: Action;
  /** The seat's street total after the action (ActionTaken.streetTotal). */
  total: bigint;
  /** A check or fold the core forced at the deadline (§7.6): not a choice. */
  timedOut?: boolean;
}

export interface HandRecord {
  /** Unique per table and hand. */
  key: string;
  players: readonly TablePlayer[];
  buttonSeat: number;
  /** −1 when no small blind was posted. */
  sbSeat: number;
  bbSeat: number;
  smallBlind: bigint;
  bigBlind: bigint;
  actions: readonly ActionRecord[];
  /** Board cards revealed so far. */
  board?: readonly number[];
  /** Hole cards shown at the showdown, by seat. */
  shown?: Readonly<Record<number, readonly [number, number]>>;
}

export type ActionKind = 'fold' | 'check' | 'call' | 'bet' | 'raise';

/** One action with the table as it was just before it. */
export interface ActionContext {
  rec: ActionRecord;
  kind: ActionKind;
  /** currentBet before the action. */
  currentBet: bigint;
  /** The seat's street amount before the action. */
  streetBefore: bigint;
  /** All chips in the pot before the action. */
  potBefore: bigint;
  /** Bets and raises on this street before the action (preflop: raises above the big blind). */
  raisesBefore: number;
  /** Chips the action added. */
  added: bigint;
  /** For a bet or raise: chips added beyond a call, relative to the pot after calling (0..∞). */
  sizeFrac: number;
  /** Participants still in (not folded) before the action. */
  liveBefore: number;
}

/** Replays a hand record: the context of every action, in order. */
export function replay(r: HandRecord): ActionContext[] {
  const contribution = new Map<number, bigint>();
  const street = new Map<number, bigint>();
  const folded = new Set<number>();
  const stackOf = new Map(r.players.map((p) => [p.seat, p.startStack]));
  const pay = (seat: number, x: bigint) => {
    const left = (stackOf.get(seat) ?? 0n) - (contribution.get(seat) ?? 0n);
    const y = x < left ? x : left > 0n ? left : 0n;
    contribution.set(seat, (contribution.get(seat) ?? 0n) + y);
    street.set(seat, (street.get(seat) ?? 0n) + y);
  };
  if (r.sbSeat >= 0 && stackOf.has(r.sbSeat)) pay(r.sbSeat, r.smallBlind);
  if (stackOf.has(r.bbSeat)) pay(r.bbSeat, r.bigBlind);
  let cur = 0;
  let currentBet = r.bigBlind;
  let raises = 0;
  const out: ActionContext[] = [];
  for (const rec of r.actions) {
    if (rec.street !== cur) {
      cur = rec.street;
      street.clear();
      currentBet = 0n;
      raises = 0;
    }
    const before = street.get(rec.seat) ?? 0n;
    const potBefore = [...contribution.values()].reduce((a, b) => a + b, 0n);
    let kind: ActionKind;
    let added = 0n;
    let sizeFrac = 0;
    switch (rec.action) {
      case Action.Fold:
        kind = 'fold';
        break;
      case Action.Check:
        kind = 'check';
        break;
      case Action.Call:
        kind = 'call';
        added = rec.total - before;
        break;
      default: {
        // Preflop the big blind is the bet, so every preflop raiseTo is a raise.
        kind = cur > 0 && currentBet === 0n ? 'bet' : 'raise';
        added = rec.total - before;
        const toCall = currentBet > before ? currentBet - before : 0n;
        const potAfterCall = potBefore + toCall;
        sizeFrac = potAfterCall > 0n ? Number(rec.total - currentBet) / Number(potAfterCall) : 0;
      }
    }
    out.push({ rec, kind, currentBet, streetBefore: before, potBefore, raisesBefore: raises, added, sizeFrac, liveBefore: r.players.length - folded.size });
    if (kind === 'fold') folded.add(rec.seat);
    else if (added > 0n) pay(rec.seat, added);
    if (rec.action === Action.RaiseTo && rec.total > currentBet) {
      currentBet = rec.total;
      raises++;
    }
  }
  return out;
}

/** Participants still in after the recorded actions. */
export function liveSeats(r: HandRecord): number[] {
  const folded = new Set(r.actions.filter((a) => a.action === Action.Fold).map((a) => a.seat));
  return r.players.map((p) => p.seat).filter((s) => !folded.has(s));
}
