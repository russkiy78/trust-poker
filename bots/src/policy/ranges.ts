// SPDX-License-Identifier: MIT OR Apache-2.0
// Opponent ranges as weights over the 1326 two-card combinations, narrowed action by action with
// the opponent's estimated style (./model.ts): a likelihood per combination of the action seen,
// multiplied in (Bayes). Preflop the likelihood follows the combination's percentile among
// starting hands (./preflop.ts); on a board it follows the combination's strength there: its made
// hand's percentile among all combinations, raised for draws before the river.
//
// Also: equity against weighted ranges (Monte Carlo), and the split of a range into the part that
// folds to a bet and the part that continues.
import { handScore } from './eval';
import { hasDraw } from './equity';
import { handPercentile } from './preflop';
import { forkRng, type Rng } from './random';
import type { ActionContext } from './history';
import { foldRateAt, type Style } from './model';

/** All 1326 combinations (a < b), in a fixed order. */
export const COMBOS: readonly (readonly [number, number])[] = (() => {
  const out: [number, number][] = [];
  for (let a = 1; a <= 52; a++) for (let b = a + 1; b <= 52; b++) out.push([a, b]);
  return out;
})();
export const N_COMBOS = COMBOS.length;

let pctTable: Float64Array | null = null;
/** Preflop percentile per combination (0 = best). */
export function comboPercentiles(): Float64Array {
  if (!pctTable) {
    pctTable = new Float64Array(N_COMBOS);
    COMBOS.forEach(([a, b], i) => (pctTable![i] = handPercentile(a, b)));
  }
  return pctTable;
}

export type Weights = Float64Array;

/** Every combination without a dead card, weight 1. */
export function fullRange(dead: readonly number[]): Weights {
  const w = new Float64Array(N_COMBOS);
  const d = new Set(dead);
  COMBOS.forEach(([a, b], i) => (w[i] = d.has(a) || d.has(b) ? 0 : 1));
  return w;
}

const strengthCache = new Map<string, Float64Array>();

/**
 * Strength of every combination on `board` (3..5 cards): the percentile of its made hand among all
 * combinations without a board card (1 = best, ties share), raised to at least 0.6 (flop) / 0.5
 * (turn) for a flush or straight draw. Combinations with a board card get −1.
 */
export function boardStrength(board: readonly number[]): Float64Array {
  const key = board.join(',');
  let s = strengthCache.get(key);
  if (s) return s;
  const onBoard = new Set(board);
  const score = new Float64Array(N_COMBOS);
  const live: number[] = [];
  const cards = new Int32Array(7);
  for (let i = 0; i < board.length; i++) cards[i + 2] = board[i]!;
  COMBOS.forEach(([a, b], i) => {
    if (onBoard.has(a) || onBoard.has(b)) {
      score[i] = -1;
      return;
    }
    cards[0] = a;
    cards[1] = b;
    score[i] = handScore(cards, 2 + board.length);
    live.push(i);
  });
  live.sort((x, y) => score[x]! - score[y]!);
  s = new Float64Array(N_COMBOS).fill(-1);
  const n = live.length;
  for (let k = 0; k < n; ) {
    let j = k;
    while (j + 1 < n && score[live[j + 1]!] === score[live[k]!]) j++;
    const pct = (k + j + 2) / 2 / n; // average rank of the tie group, 1 = best
    for (let t = k; t <= j; t++) s[live[t]!] = pct;
    k = j + 1;
  }
  if (board.length < 5) {
    const floor = board.length === 3 ? 0.6 : 0.5;
    for (const i of live) if (s[i]! < floor && hasDraw(COMBOS[i]![0], COMBOS[i]![1], board)) s[i] = floor;
  }
  if (strengthCache.size > 256) strengthCache.clear();
  strengthCache.set(key, s);
  return s;
}

const logistic = (x: number) => 1 / (1 + Math.exp(-x));
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const FLOOR = 0.02;

/**
 * Likelihood of a preflop action for a combination at percentile `pct`. `openShare` scales the
 * opening range by position (below 1 early, above 1 late).
 */
export function preflopLikelihood(c: ActionContext, style: Style, pct: number, openShare = 1): number {
  switch (c.kind) {
    case 'raise': {
      if (c.raisesBefore === 0) {
        const r = clamp(style.pfr * openShare, 0.03, 0.9);
        return logistic((r - pct) / (0.12 * r + 0.01));
      }
      const t = c.raisesBefore === 1 ? clamp(style.threeBet, 0.02, 0.4) : clamp(style.threeBet * 0.35, 0.008, 0.2);
      return 0.04 + 0.96 * logistic((t - pct) / (0.15 * t + 0.005));
    }
    case 'call': {
      if (c.raisesBefore === 0) {
        const v = clamp(style.vpip, 0.05, 0.95);
        return logistic((v - pct) / (0.12 * v + 0.01)) * (pct < style.pfr ? 0.3 : 1);
      }
      const k = clamp(style.vpip * (c.raisesBefore === 1 ? 0.55 : 0.25), 0.02, 0.8);
      return logistic((k - pct) / (0.15 * k + 0.01)) * (pct < style.threeBet ? 0.5 : 1);
    }
    case 'check':
      return pct < style.pfr * 0.4 ? 0.4 : 1; // the big blind's option: strong hands raise sometimes
    default:
      return 1;
  }
}

/** How much stronger than a bet a postflop raise over a bet is (board-strength percentile points). */
export const RAISE_OVER_BET = 0.24;

/** Likelihood of a postflop action for a combination of board strength `s` (0..1). */
export function postflopLikelihood(c: ActionContext, style: Style, s: number): number {
  const aggr = style.aggression;
  const betAt = clamp(0.7 - 0.45 * (aggr - 0.42), 0.35, 0.95);
  switch (c.kind) {
    case 'bet': {
      const bluff = clamp(0.05 + 0.5 * (aggr - 0.42), 0.02, 0.35);
      const theta = clamp(betAt + 0.06 * (c.sizeFrac - 0.66), 0.35, 0.97);
      return bluff * (s < 0.4 ? 1 : 0.25) + (1 - bluff) * logistic((s - theta) / 0.07);
    }
    case 'raise': {
      // A raise over a bet is far stronger than a bet: two pair or better for a typical player
      // (about the 94th percentile of a board's combinations), lower only for aggressive ones, and
      // bluffed half as often. (It was a bet's threshold + 0.08, about the 78th percentile: one pair
      // made up most of a turn raise's range, so the strong bot paid off raises with one pair.)
      const bluff = clamp(0.025 + 0.25 * (aggr - 0.42), 0.01, 0.2);
      const theta = clamp(betAt + 0.06 * (c.sizeFrac - 0.66) + RAISE_OVER_BET, 0.35, 0.97);
      return bluff * (s < 0.4 ? 1 : 0.25) + (1 - bluff) * logistic((s - theta) / 0.035);
    }
    case 'call': {
      const theta = clamp(0.2 + 0.6 * style.foldToBet + 0.05 * (c.sizeFrac - 0.66), 0.05, 0.9);
      return logistic((s - theta) / 0.08) * (s > 0.93 ? 0.5 : 1);
    }
    case 'check':
      return 1 - (0.15 + 0.7 * aggr) * logistic((s - betAt) / 0.07);
    default:
      return 1;
  }
}

/** Multiplies a likelihood into a range, never below a small floor (people surprise). */
export function narrow(w: Weights, like: (i: number) => number): void {
  for (let i = 0; i < N_COMBOS; i++) if (w[i]! > 0) w[i]! *= Math.max(FLOOR, like(i));
}

/**
 * The board strength an opponent needs to go on against a bet of `sizeFrac` (of the pot after
 * calling): higher for players who fold a lot and for bigger bets.
 */
export function continueAt(style: Style, sizeFrac: number): number {
  // From the player's fold rate to bets of about this size (./model.ts): one who never folds goes
  // on with anything (0); folding 45 % needs about the 29th percentile, 90 % about the 62nd.
  return clamp(-0.05 + 0.75 * foldRateAt(style, sizeFrac), 0, 0.95);
}

/** Splits a range at a strength: the share of the weight that folds, and the continuing part. */
export function splitRange(w: Weights, strength: Float64Array, at: number): { fold: number; cont: Weights } {
  const cont = new Float64Array(N_COMBOS);
  let total = 0;
  let folds = 0;
  for (let i = 0; i < N_COMBOS; i++) {
    const x = w[i]!;
    if (x <= 0) continue;
    total += x;
    if (strength[i]! < at) folds += x;
    else cont[i] = x;
  }
  return { fold: total > 0 ? folds / total : 0, cont };
}

interface Sampler {
  idx: Int32Array;
  cum: Float64Array;
  total: number;
}

function sampler(w: Weights, dead: ReadonlySet<number>): Sampler {
  const idx: number[] = [];
  const cum: number[] = [];
  let acc = 0;
  for (let i = 0; i < N_COMBOS; i++) {
    const x = w[i]!;
    if (x <= 0) continue;
    const [a, b] = COMBOS[i]!;
    if (dead.has(a) || dead.has(b)) continue;
    acc += x;
    idx.push(i);
    cum.push(acc);
  }
  return { idx: Int32Array.from(idx), cum: Float64Array.from(cum), total: acc };
}

function draw(s: Sampler, u: number): number {
  const target = u * s.total;
  let lo = 0;
  let hi = s.cum.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s.cum[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return s.idx[lo]!;
}

/** Equity of `hole` on `board` against one opponent per weighted range (wins 1, splits 1/k). */
export function equityVsWeights(hole: readonly [number, number], board: readonly number[], ranges: readonly Weights[], iters: number, rng: Rng): number {
  if (ranges.length === 0) return 1;
  const r = forkRng(rng);
  const dead = new Set([hole[0], hole[1], ...board]);
  const samplers = ranges.map((w) => sampler(w, dead));
  const used = new Int32Array(53);
  const cards7 = new Int32Array(7);
  const fullBoard = new Int32Array(5);
  for (let i = 0; i < board.length; i++) fullBoard[i] = board[i]!;
  const n = ranges.length;
  const opp = new Int32Array(2 * n);
  let total = 0;
  for (let it = 1; it <= iters; it++) {
    used[hole[0]] = it;
    used[hole[1]] = it;
    for (const c of board) used[c] = it;
    for (let j = 0; j < n; j++) {
      const sm = samplers[j]!;
      let a = 0;
      let b = 0;
      if (sm.total > 0) {
        for (let t = 0; t < 30; t++) {
          const [x, y] = COMBOS[draw(sm, r())]!;
          if (used[x] !== it && used[y] !== it) {
            a = x;
            b = y;
            break;
          }
        }
      }
      if (!a) {
        do a = 1 + ((r() * 52) | 0);
        while (used[a] === it);
        used[a] = it;
        do b = 1 + ((r() * 52) | 0);
        while (used[b] === it);
      }
      used[a] = it;
      used[b] = it;
      opp[2 * j] = a;
      opp[2 * j + 1] = b;
    }
    for (let i = board.length; i < 5; i++) {
      let c: number;
      do c = 1 + ((r() * 52) | 0);
      while (used[c] === it);
      used[c] = it;
      fullBoard[i] = c;
    }
    cards7.set(fullBoard, 2);
    cards7[0] = hole[0];
    cards7[1] = hole[1];
    const mine = handScore(cards7, 7);
    let tied = 1;
    let lost = false;
    for (let j = 0; j < n; j++) {
      cards7[0] = opp[2 * j]!;
      cards7[1] = opp[2 * j + 1]!;
      const sc = handScore(cards7, 7);
      if (sc > mine) {
        lost = true;
        break;
      }
      if (sc === mine) tied++;
    }
    if (!lost) total += 1 / tied;
  }
  return total / iters;
}
