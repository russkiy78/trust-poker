// SPDX-License-Identifier: MIT OR Apache-2.0
// Starting hands: the 169 classes (pairs, suited, offsuit), their strength order and the ranges
// built from it ("the top 12 % of hands").
//
// Strength blends heads-up and multiway value: equity against one random hand and against three,
// each relative to a fair share (½, ¼), summed. Equity is Monte Carlo (./equity.ts), computed once
// per process with one fixed seed for every class (common random numbers: classes are compared on
// the same deals, so the order is stable and identical in every run). A class's percentile is the
// share of the 1326 combinations that are at least as strong: AA is the top 0.45 % (6 combinations).
import { equity, ANY } from './equity';
import { seededRng } from './random';

const RANKS = '23456789TJQKA';
/** Card id of rank 2..14 and suit 0..3 (core: id = suit · 13 + rank − 1). */
const card = (rank: number, suit: number): number => suit * 13 + rank - 1;
const rankOf = (c: number): number => ((c - 1) % 13) + 2;
const suitOf = (c: number): number => Math.floor((c - 1) / 13);

/** Class of two hole cards: 0..168 (index into CLASS_NAMES). */
export function handClass(c1: number, c2: number): number {
  const a = rankOf(c1);
  const b = rankOf(c2);
  const hi = a > b ? a : b;
  const lo = a > b ? b : a;
  if (hi === lo) return hi - 2; // 0..12 pairs
  const suited = suitOf(c1) === suitOf(c2);
  // 78 unordered pairs hi > lo: index by (hi, lo)
  const idx = ((hi - 2) * (hi - 3)) / 2 + (lo - 2); // 0..77
  return 13 + (suited ? 0 : 78) + idx;
}

interface ClassInfo {
  name: string;
  /** Number of combinations: 6 pairs, 4 suited, 12 offsuit. */
  combos: number;
  /** A representative pair of card ids. */
  sample: [number, number];
}

const CLASSES: ClassInfo[] = (() => {
  const out: ClassInfo[] = new Array(169);
  for (let r = 2; r <= 14; r++) out[r - 2] = { name: RANKS[r - 2]! + RANKS[r - 2]!, combos: 6, sample: [card(r, 0), card(r, 1)] };
  for (let hi = 3; hi <= 14; hi++) {
    for (let lo = 2; lo < hi; lo++) {
      const idx = ((hi - 2) * (hi - 3)) / 2 + (lo - 2);
      const nm = RANKS[hi - 2]! + RANKS[lo - 2]!;
      out[13 + idx] = { name: nm + 's', combos: 4, sample: [card(hi, 0), card(lo, 0)] };
      out[13 + 78 + idx] = { name: nm + 'o', combos: 12, sample: [card(hi, 0), card(lo, 1)] };
    }
  }
  return out;
})();

export const CLASS_NAMES: readonly string[] = CLASSES.map((c) => c.name);

/** Samples per class and opponent count for the strength order. */
const ORDER_ITERS = 5000;
const ORDER_SEED = 0x7472_7573; // fixed: the same order in every process

interface Order {
  /** Percentile per class: share of the 1326 combinations at least as strong (0 < p ≤ 1). */
  percentile: Float64Array;
  /** All 1326 combinations, strongest class first. */
  combos: [number, number][];
}

let order: Order | null = null;

function buildOrder(): Order {
  // The strength the order is sorted by: equity vs one hand / ½ + equity vs three hands / ¼.
  const strength = new Float64Array(169);
  for (let k = 0; k < 169; k++) {
    const eq = equity(CLASSES[k]!.sample, [], [ANY], ORDER_ITERS, seededRng(ORDER_SEED));
    strength[k] = eq / 0.5 + equity(CLASSES[k]!.sample, [], [ANY, ANY, ANY], ORDER_ITERS, seededRng(ORDER_SEED + 1)) / 0.25;
  }
  const ranked = [...Array(169).keys()].sort((x, y) => strength[y]! - strength[x]! || x - y);
  const percentile = new Float64Array(169);
  let acc = 0;
  for (const k of ranked) {
    acc += CLASSES[k]!.combos;
    percentile[k] = acc / 1326;
  }
  const rank = new Int32Array(169);
  ranked.forEach((k, i) => (rank[k] = i));
  const combos: [number, number][] = [];
  for (let a = 1; a <= 52; a++) for (let b = a + 1; b <= 52; b++) combos.push([a, b]);
  combos.sort((x, y) => rank[handClass(x[0], x[1])]! - rank[handClass(y[0], y[1])]!);
  return { percentile, combos };
}

function getOrder(): Order {
  order ??= buildOrder();
  return order;
}

/** Share of all starting hands at least as strong as this one: 0.0045 for AA, 1 for the weakest. */
export function handPercentile(c1: number, c2: number): number {
  return getOrder().percentile[handClass(c1, c2)]!;
}

const rangeCache = new Map<number, readonly [number, number][]>();

/** The combinations of the top `top` fraction of starting hands (at least the six of AA). */
export function rangeCombos(top: number): readonly [number, number][] {
  const key = Math.round(Math.min(1, Math.max(0, top)) * 1000);
  let r = rangeCache.get(key);
  if (!r) {
    const all = getOrder().combos;
    r = all.slice(0, Math.max(6, Math.round((key / 1000) * all.length)));
    rangeCache.set(key, r);
  }
  return r;
}

/** Name of a class ("AKs", "T9o", "77"). */
export const className = (c1: number, c2: number): string => CLASS_NAMES[handClass(c1, c2)]!;
