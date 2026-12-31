// SPDX-License-Identifier: MIT OR Apache-2.0
// Table view model: what each seat shows, derived from the snapshot (views + events + local state).
import { legalActions, type BettingContext, type LegalActions } from '../../betting/betting';
import type { Waiting } from '../../betting/preAction';
import { evaluate, type HandValue } from '../../model/handEval';
import { foldedSeats, roundStartIndex } from '../../model/events';
import { displayPots, potLevels, type DisplayPots } from '../../model/pots';
import type { SeatAction, TableSnapshot } from '../../model/snapshot';
import { Action, HandState, NONE, ObligationKind, SeatStatus, Street, isZeroAddress, type HandPlayerView, type SeatView } from '../../model/types';

export type SeatBadge =
  | 'folded'
  | 'allIn'
  | 'sittingOut'
  | 'busted'
  | 'waitBB'
  | 'posting'
  | 'leaving'
  | 'sitOutNext';

export interface SeatModel {
  index: number;
  view: SeatView;
  empty: boolean;
  mine: boolean;
  player: HandPlayerView | null;
  /** Chips in front of the seat in this betting round. */
  bet: bigint;
  badges: SeatBadge[];
  isButton: boolean;
  isSB: boolean;
  isBB: boolean;
  toAct: boolean;
  lastAction: SeatAction | null;
  /** The last action opened the betting of a postflop round (shown as "Bet", not "Raise"). */
  openingBet: boolean;
  /** Open protocol obligation in the current state (not betting). */
  working: ObligationKind | null;
  /** Fulfilled its protocol obligation in the current state. */
  done: boolean;
  /** Hole cards to draw: ids (face up), 0 (face down), or none. */
  cards: number[] | null;
  /** The own cards after a fold or a muck: only this player sees them, drawn semi-transparent. */
  cardsFolded: boolean;
  /** Chips won in the last hand (result banner), 0n if none. */
  won: bigint;
  penalty: bigint;
  /** Share of the last hand's penalties received (PROTOCOL §10.4), 0n if none. */
  share: bigint;
}

export function seatModels(s: TableSnapshot): SeatModel[] {
  const { table, hand, obligations, result } = s;
  const live = hand.state !== HandState.Idle;
  const toActSeat = hand.state === HandState.Bet && hand.toAct !== NONE ? (hand.players[hand.toAct]?.seat ?? -1) : -1;
  const winnings = new Map<number, bigint>();
  for (const a of result?.awards ?? []) for (const w of a.winners) winnings.set(w, (winnings.get(w) ?? 0n) + a.amount / BigInt(a.winners.length));
  const penalties = new Map<number, bigint>();
  for (const p of result?.penalties ?? []) penalties.set(p.seat, (penalties.get(p.seat) ?? 0n) + p.penalty);
  for (const e of s.events) if (e.type === 'OffenderPenalized' && live) penalties.set(e.seat, (penalties.get(e.seat) ?? 0n) + e.penalty);
  const shares = new Map<number, bigint>();
  if (!live) for (const p of result?.shares ?? []) shares.set(p.seat, (shares.get(p.seat) ?? 0n) + p.amount);
  const dealt = hand.state > HandState.DealHole && hand.state !== HandState.Settle;
  const opener = openingBetSeat(s);
  const dealing = hand.state === HandState.DealHole;
  // After the hand its players are no longer in the view: who folded comes from its events.
  const out = live ? new Set(hand.players.filter((p) => p.folded).map((p) => p.seat)) : foldedSeats(s.events);

  return Array.from({ length: table.params.maxSeats }, (_, i) => {
    const view = table.seats[i]!;
    const empty = view.status === SeatStatus.Empty || isZeroAddress(view.owner);
    const player = live ? (hand.players.find((p) => p.seat === i) ?? null) : null;
    const mine = s.mySeat === i;
    const badges: SeatBadge[] = [];
    if (!empty) {
      if (player?.folded) badges.push('folded');
      else if (player?.allIn) badges.push('allIn');
      if (view.status === SeatStatus.SittingOut) badges.push(view.stack === 0n ? 'busted' : 'sittingOut');
      else if (live && !player && view.status === SeatStatus.Ready && !view.established) badges.push(view.postToEnter ? 'posting' : 'waitBB');
      if (view.leaveRequested) badges.push('leaving');
      else if (view.sitOutNext && view.status !== SeatStatus.SittingOut) badges.push('sitOutNext');
    }
    const obs = obligations.filter((o) => o.seat === i && o.kind !== ObligationKind.Action);
    const open = obs.find((o) => !o.fulfilled);
    let cards: number[] | null = null;
    const shown = s.shown[i] ?? (result && !live ? result.shown[i] : undefined);
    // The own cards stay face up until the hand is over, folded or not (CLIENT §4 "Own cards").
    const own = !shown && mine ? s.myHole : null;
    if (shown) cards = [...shown];
    else if (own) cards = [...own];
    else if (player && !player.folded && (dealt || dealing)) cards = [0, 0];
    return {
      index: i,
      view,
      empty,
      mine,
      player,
      bet: player?.streetAmount ?? 0n,
      badges,
      isButton: (live || !!result) && hand.buttonSeat === i,
      isSB: live && hand.sbSeat !== NONE && hand.sbSeat === i,
      isBB: live && hand.bbSeat === i,
      toAct: toActSeat === i,
      lastAction: s.lastActions[i] ?? null,
      openingBet: opener === i,
      working: open ? open.kind : null,
      done: obs.length > 0 && !open,
      cards,
      cardsFolded: !!own && out.has(i),
      won: winnings.get(i) ?? 0n,
      penalty: penalties.get(i) ?? 0n,
      share: shares.get(i) ?? 0n,
    };
  });
}

/** Seat whose last action was the first bet of the current postflop round, from `ActionTaken` events. */
export function openingBetSeat(s: TableSnapshot): number | null {
  if (s.hand.street === Street.Preflop) return null;
  const start = roundStartIndex(s.events);
  const first = s.events.slice(start + 1).find((e) => e.type === 'ActionTaken' && e.action === Action.RaiseTo);
  if (!first || first.type !== 'ActionTaken') return null;
  const last = s.lastActions[first.seat];
  return last && last.action === Action.RaiseTo && last.total === first.streetTotal ? first.seat : null;
}

/**
 * Pots in the middle: collected chips only (contribution − current street bets), §10.2 levels, and
 * the posters' dead small blinds in the main pot (PROTOCOL §10.2).
 */
export function centerPots(s: TableSnapshot): DisplayPots & { total: bigint } {
  const { hand } = s;
  if (hand.state === HandState.Idle) return { pots: [], returned: null, total: 0n };
  const collected = hand.players.map((p) => ({ seat: p.seat, amount: p.contribution - p.streetAmount, folded: p.folded }));
  const dead = BigInt(hand.players.filter((p) => p.posted).length) * s.table.params.smallBlind;
  return { ...displayPots(potLevels(collected, dead)), total: hand.pot };
}

/** Betting context of the account's seat when it is to act; null otherwise. */
export function myBetting(s: TableSnapshot): { ctx: BettingContext; legal: LegalActions } | null {
  const { hand, table, mySeat } = s;
  if (mySeat === null || hand.state !== HandState.Bet || hand.toAct === NONE) return null;
  const me = hand.players[hand.toAct];
  if (!me || me.seat !== mySeat) return null;
  const ctx: BettingContext = {
    street: hand.street,
    currentBet: hand.currentBet,
    raiseIncrement: hand.raiseIncrement,
    bigBlind: table.params.bigBlind,
    step: table.params.smallBlind > 0n ? table.params.smallBlind : 1n,
    pot: hand.pot,
    streetAmount: me.streetAmount,
    stack: table.seats[mySeat]!.stack,
    raiseOpen: me.raiseOpen,
    opponentsCanAct: hand.players.some((p) => p.seat !== mySeat && !p.folded && !p.allIn),
  };
  return { ctx, legal: legalActions(ctx) };
}

/**
 * The account waiting in a betting round while another player is to act, for pre-actions; null
 * when it is the account's turn, or it is out of the hand, folded or all-in, or no turn is due in
 * this round (it acted and owes nothing: only a raise would bring the turn back, PROTOCOL §7.4).
 */
export function myWaiting(s: TableSnapshot): Waiting | null {
  const { hand, table, mySeat } = s;
  if (mySeat === null || hand.state !== HandState.Bet || hand.toAct === NONE) return null;
  if (hand.players[hand.toAct]?.seat === mySeat) return null;
  const me = hand.players.find((p) => p.seat === mySeat);
  const stack = table.seats[mySeat]?.stack ?? 0n;
  if (!me || me.folded || me.allIn || stack === 0n) return null;
  const owed = hand.currentBet > me.streetAmount ? hand.currentBet - me.streetAmount : 0n;
  if (owed === 0n && me.acted) return null;
  return {
    tableId: s.tableId,
    handId: hand.handId,
    street: hand.street,
    currentBet: hand.currentBet,
    toCall: owed < stack ? owed : stack,
    callAllIn: owed > 0n && stack <= owed,
  };
}

/** Best hand of the account with the current board (≥ 3 board cards). */
export function myHandValue(s: TableSnapshot): HandValue | null {
  const board = (s.result && s.hand.state === HandState.Idle ? s.result.board : s.hand.board).filter((c) => c > 0);
  const hole = s.myHole ?? (s.mySeat !== null ? s.result?.shown[s.mySeat] : undefined);
  if (!hole || board.length < 3) return null;
  return evaluate([...hole, ...board]);
}
