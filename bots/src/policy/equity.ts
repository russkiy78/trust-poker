// SPDX-License-Identifier: MIT OR Apache-2.0
// Monte Carlo equity: the bot's expected share of the pot at showdown against opponents whose
// hole cards are drawn from ranges, with the rest of the board dealt at random. Uses only what the
// bot sees (its own hole cards and the revealed board, PROTOCOL §6); dead cards are excluded.
//
// A range is the top fraction of all 1326 starting hands by preflop strength (./preflop.ts):
// { top: 1 } is any two cards, { top: 0.1 } the best 10 %. On a board, `airKeep` < 1 models that
// players who stay in usually hold something: a sampled hand that does not connect with the board
// (no pair or better using a hole card, no flush draw, no straight draw before the river) is kept
// only with that probability.
import { handScore } from './eval';
import { forkRng, type Rng } from './random';
import { rangeCombos } from './preflop';

export interface Range {
  /** Fraction of the 1326 starting hands, best first (0 < top ≤ 1). */
  top: number;
  /** On a board: probability to keep a hand that does not connect with it (default 1). */
  airKeep?: number;
}

const rankOf = (c: number) => ((c - 1) % 13) + 2;
const suitOf = (c: number) => ((c - 1) / 13) | 0;

/**
 * Whether hole cards a, b connect with the visible board: a pocket pair, a pair or better using a
 * hole card, or before the river a flush draw (four of a suit with a hole card) or a straight draw
 * (four ranks of five consecutive with a hole card).
 */
export function connects(a: number, b: number, board: readonly number[]): boolean {
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra === rb) return true;
  for (const c of board) {
    const r = rankOf(c);
    if (r === ra || r === rb) return true;
  }
  return hasDraw(a, b, board);
}

/** Before the river: a flush draw (four of a suit with a hole card) or a straight draw (four of five consecutive ranks with a hole card). */
export function hasDraw(a: number, b: number, board: readonly number[]): boolean {
  if (board.length >= 5) return false;
  const ra = rankOf(a);
  const rb = rankOf(b);
  let mask = 0;
  for (const c of board) mask |= 1 << rankOf(c);
  const sa = suitOf(a);
  const sb = suitOf(b);
  let na = sa === sb ? 2 : 1;
  let nb = sa === sb ? 2 : 1;
  for (const c of board) {
    const s = suitOf(c);
    if (s === sa) na++;
    if (s === sb && sb !== sa) nb++;
  }
  if (na >= 4 || nb >= 4) return true;
  const all = mask | (1 << ra) | (1 << rb);
  const withAce = all & (1 << 14) ? all | 2 : all;
  const hole = (1 << ra) | (1 << rb) | (ra === 14 || rb === 14 ? 2 : 0);
  for (let lo = 1; lo <= 10; lo++) {
    const w = 0x1f << lo;
    if (withAce & w & hole) {
      let k = 0;
      for (let r = lo; r < lo + 5; r++) if (withAce & (1 << r)) k++;
      if (k >= 4) return true;
    }
  }
  return false;
}

export const ANY: Range = { top: 1 };

const MAX_TRIES = 64;

/**
 * Equity of `hole` on `board` (0, 3, 4 or 5 cards) against one opponent per range: wins count 1,
 * a split among k best hands 1/k. `iters` samples; `rng` seeds the run.
 */
export function equity(hole: readonly [number, number], board: readonly number[], ranges: readonly Range[], iters: number, rng: Rng): number {
  if (ranges.length === 0) return 1;
  const r = forkRng(rng);
  const used = new Int32Array(53);
  const n = ranges.length;
  const opp = new Int32Array(2 * n);
  const cards7 = new Int32Array(7);
  const fullBoard = new Int32Array(5);
  const combos = ranges.map((x) => (x.top >= 1 ? null : rangeCombos(x.top)));
  const keep = ranges.map((x) => (board.length >= 3 && x.airKeep !== undefined && x.airKeep < 1 ? x.airKeep : 1));
  for (let i = 0; i < board.length; i++) fullBoard[i] = board[i]!;
  let total = 0;
  for (let it = 1; it <= iters; it++) {
    used[hole[0]] = it;
    used[hole[1]] = it;
    for (const c of board) used[c] = it;
    // Opponents' hole cards: from the range, else (range blocked by the dead cards) any two.
    for (let j = 0; j < n; j++) {
      const list = combos[j];
      const airKeep = keep[j]!;
      let a = 0;
      let b = 0;
      for (let t = 0; t < MAX_TRIES; t++) {
        let x0: number;
        let x1: number;
        if (list) {
          const x = list[(r() * list.length) | 0]!;
          x0 = x[0];
          x1 = x[1];
        } else {
          x0 = 1 + ((r() * 52) | 0);
          x1 = 1 + ((r() * 52) | 0);
          if (x0 === x1) continue;
        }
        if (used[x0] === it || used[x1] === it) continue;
        if (airKeep < 1 && r() > airKeep && !connects(x0, x1, board)) continue;
        a = x0;
        b = x1;
        break;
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
    let best = mine;
    let tied = 1;
    let lost = false;
    for (let j = 0; j < n; j++) {
      cards7[0] = opp[2 * j]!;
      cards7[1] = opp[2 * j + 1]!;
      const s = handScore(cards7, 7);
      if (s > mine) {
        lost = true;
        break;
      }
      if (s === best) tied++;
    }
    if (!lost) total += 1 / tied;
  }
  return total / iters;
}
