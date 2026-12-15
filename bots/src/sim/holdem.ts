// SPDX-License-Identifier: MIT OR Apache-2.0
// Off-chain No-Limit Hold'em for strategy tournaments (./match.ts): one hand with the rules the
// core enforces — blinds and order of action (PROTOCOL §5), betting (§7: currentBet,
// raiseIncrement, raising open, round completion, betting closed), pots (§10.2: levels, side
// pots, uncalled chips back, odd chips clockwise after the button) and hand strength (§10.3, via
// ../policy/eval.ts). Strategies see the same Situation the fill daemon gives them, and every
// decision is checked with isLegal (§7) like the daemon does: an illegal one throws.
//
// Seats are 0..n−1, all dealt in. Seat i gets deck[2i], deck[2i + 1]; the board is deck[2n…2n+4].
// No cryptography, deadlines, penalties, posting or sitting out: only the game.
import { Action, Street } from '@trust-poker/core';
import { isLegal } from '../policy/legal';
import { handScore } from '../policy/eval';
import { orderAfter, positionOf } from '../policy/position';
import { decide, type Situation, type Strategy } from '../policy/strategy';
import type { ActionRecord, HandRecord } from '../policy/history';
import type { Rng } from '../policy/random';

export interface SimSeat {
  strategy: Strategy;
  /** Chips at the start of the hand. */
  stack: bigint;
  /** Stable identity of the player for opponent models (default `s<seat>`). */
  id?: string;
}

export interface HandSetup {
  seats: readonly SimSeat[];
  button: number;
  smallBlind: bigint;
  bigBlind: bigint;
  /** At least 2n + 5 distinct card ids 1..52. */
  deck: readonly number[];
  rng: Rng;
  /** Key of the hand record (default a counter). */
  key?: string;
  /** Called with every decision (tests, logs). */
  onAction?: (seat: number, street: number, action: Action, raiseTo: bigint | undefined, why: string) => void;
}

export interface HandResult {
  /** Chips won (+) or lost (−) per seat; they sum to zero. */
  delta: bigint[];
  /** At least two players reached the showdown. */
  showdown: boolean;
  /** Board cards dealt (0, 3, 4 or 5). */
  boardCards: number;
  /** The hand as the table saw it (actions, board, hands shown at the showdown). */
  record: HandRecord;
}

let handCounter = 0;

export function playHand(h: HandSetup): HandResult {
  const n = h.seats.length;
  if (n < 2 || n > 9) throw new Error(`playHand: ${n} seats (2..9)`);
  if (h.deck.length < 2 * n + 5) throw new Error('playHand: deck too short');
  const seats = [...Array(n).keys()];
  const button = h.button % n;
  const sb = n === 2 ? button : (button + 1) % n;
  const bb = n === 2 ? (button + 1) % n : (button + 2) % n;
  const stack = h.seats.map((s) => s.stack);
  const contribution = seats.map(() => 0n);
  const street = seats.map(() => 0n);
  const level = seats.map(() => 0n);
  const folded = seats.map(() => false);
  const allIn = seats.map(() => false);
  const acted = seats.map(() => false);
  const hole = seats.map((i) => [h.deck[2 * i]!, h.deck[2 * i + 1]!] as [number, number]);
  const fullBoard = h.deck.slice(2 * n, 2 * n + 5);
  let boardCards = 0;
  let currentBet = 0n;
  let raiseIncrement = h.bigBlind;
  const actions: ActionRecord[] = [];
  const record = {
    key: h.key ?? `sim-${++handCounter}`,
    players: seats.map((i) => ({ seat: i, id: h.seats[i]!.id ?? `s${i}`, startStack: h.seats[i]!.stack })),
    buttonSeat: button,
    sbSeat: sb,
    bbSeat: bb,
    smallBlind: h.smallBlind,
    bigBlind: h.bigBlind,
    actions,
  };

  const pay = (i: number, amount: bigint) => {
    const x = amount < stack[i]! ? amount : stack[i]!;
    stack[i]! -= x;
    street[i]! += x;
    contribution[i]! += x;
    if (stack[i] === 0n) allIn[i] = true;
  };
  // §5 step 7: blinds (a short stack posts what it has and is all-in); posting is not acting.
  pay(sb, h.smallBlind);
  pay(bb, h.bigBlind);
  currentBet = h.bigBlind; // §7.1: preflop starts at BB even if the big blind posted less
  const nonFolded = () => seats.filter((i) => !folded[i]);
  const active = () => seats.filter((i) => !folded[i] && !allIn[i]);
  /** §7.5 */
  const bettingClosed = (): boolean => {
    const a = active();
    if (a.length === 0) return true;
    if (a.length > 1) return false;
    const me = a[0]!;
    const others = nonFolded().filter((i) => i !== me);
    return others.every((i) => street[me]! >= street[i]!);
  };
  /** §7.4 */
  const roundComplete = () => active().every((i) => acted[i] && street[i] === currentBet);

  let closed = false;
  for (let st: number = Street.Preflop; st <= Street.River; st++) {
    if (st > Street.Preflop) {
      for (const i of seats) {
        street[i] = 0n;
        level[i] = 0n;
        acted[i] = false;
      }
      currentBet = 0n;
      raiseIncrement = h.bigBlind;
      boardCards = st === Street.Flop ? 3 : st === Street.Turn ? 4 : 5;
    }
    const order = orderAfter(seats, st === Street.Preflop ? bb : button);
    let ptr = 0;
    while (nonFolded().length > 1 && !(closed = bettingClosed()) && !roundComplete()) {
      let p = -1;
      for (let k = 0; k < n; k++) {
        const i = order[(ptr + k) % n]!;
        if (!folded[i] && !allIn[i] && (!acted[i] || street[i]! < currentBet)) {
          p = i;
          ptr = (ptr + k + 1) % n;
          break;
        }
      }
      if (p < 0) throw new Error('playHand: nobody to act in an open round');
      const s: Situation = {
        street: st,
        hole: hole[p]!,
        board: fullBoard.slice(0, boardCards),
        smallBlind: h.smallBlind,
        bigBlind: h.bigBlind,
        pot: contribution.reduce((a, b) => a + b, 0n),
        state: { currentBet, raiseIncrement, me: { streetAmount: street[p]!, stack: stack[p]!, level: level[p]!, acted: acted[p]! } },
        opponents: nonFolded().length - 1,
        isBigBlind: p === bb,
        position: positionOf({ seats, buttonSeat: button, sbSeat: sb, bbSeat: bb, street: st, me: p, out: new Set(seats.filter((i) => folded[i] || allIn[i])) }),
        seat: p,
        hand: { ...record, actions: actions.slice(), board: fullBoard.slice(0, boardCards) },
      };
      const { decision: d, why } = decide(h.seats[p]!.strategy, s, h.rng);
      if (!isLegal(d, s.state)) throw new Error(`playHand: seat ${p} chose an illegal action ${JSON.stringify(d, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
      h.onAction?.(p, st, d.action, d.raiseTo, why);
      switch (d.action) {
        case Action.Fold:
          folded[p] = true;
          break;
        case Action.Check:
          break;
        case Action.Call:
          pay(p, currentBet - street[p]!);
          break;
        case Action.RaiseTo: {
          const total = d.raiseTo!;
          pay(p, total - street[p]!);
          if (total - currentBet >= raiseIncrement) raiseIncrement = total - currentBet; // §7.3 full raise
          currentBet = total;
          break;
        }
      }
      acted[p] = true;
      level[p] = currentBet;
      actions.push({ seat: p, street: st, action: d.action, total: street[p]! });
    }
    if (nonFolded().length <= 1 || closed) break;
  }

  // Showdown: the board runs out when betting closed with two or more players left.
  const contenders = nonFolded();
  const showdown = contenders.length > 1;
  if (showdown) boardCards = 5;
  const score = seats.map((i) => (showdown && !folded[i] ? handScore([...hole[i]!, ...fullBoard], 7) : -1));
  const won = settlePots(contribution, folded, score, button);
  const shown: Record<number, readonly [number, number]> = {};
  if (showdown) for (const i of contenders) shown[i] = hole[i]!;
  return { delta: seats.map((i) => won[i]! - contribution[i]!), showdown, boardCards, record: { ...record, board: fullBoard.slice(0, boardCards), shown } };
}

/**
 * §10.2 pots: levels are the distinct contributions of non-folded players; everyone pays into each
 * level up to its cap, folded chips above the highest level go into it; the best eligible hands
 * split a level, odd chips one each in clockwise order after the button. A level with one eligible
 * player returns to it (the uncalled bet). Returns the chips each seat receives.
 */
export function settlePots(contribution: readonly bigint[], folded: readonly boolean[], score: readonly number[], button: number): bigint[] {
  const n = contribution.length;
  const out = contribution.map(() => 0n);
  const live = [...Array(n).keys()].filter((i) => !folded[i]);
  const levels = [...new Set(live.map((i) => contribution[i]!))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const clockwise = orderAfter([...Array(n).keys()], button);
  let prev = 0n;
  levels.forEach((cap, li) => {
    let amount = 0n;
    for (let i = 0; i < n; i++) {
      const c = contribution[i]!;
      amount += (c < cap ? c : cap) - (c < prev ? c : prev);
      if (li === levels.length - 1 && folded[i] && c > cap) amount += c - cap;
    }
    const eligible = live.filter((i) => contribution[i]! >= cap);
    const best = Math.max(...eligible.map((i) => score[i]!));
    const winners = clockwise.filter((i) => eligible.includes(i) && score[i] === best);
    const share = amount / BigInt(winners.length);
    let odd = amount - share * BigInt(winners.length);
    for (const w of winners) {
      out[w]! += share;
      if (odd > 0n) {
        out[w]! += 1n;
        odd--;
      }
    }
    prev = cap;
  });
  return out;
}
