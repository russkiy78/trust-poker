// SPDX-License-Identifier: MIT OR Apache-2.0
// Hand reading for the bot strategy: card ids 1..52 (PROTOCOL §1; rank 2..14, suit 0..3 via
// core's cardRank / cardSuit), best-hand category of 3..7 cards (PROTOCOL §10.3 order), the
// preflop starting-hand group and the postflop made-hand strength seen from the visible board.
import { cardRank, cardSuit } from '@trust-poker/core';

export const Category = {
  HighCard: 0,
  Pair: 1,
  TwoPair: 2,
  Trips: 3,
  Straight: 4,
  Flush: 5,
  FullHouse: 6,
  Quads: 7,
  StraightFlush: 8,
} as const;
export type Category = (typeof Category)[keyof typeof Category];

export interface Evaluated {
  category: Category;
  /** Ranks that order hands within the category (highest first). */
  ranks: number[];
}

/** Highest straight top rank among `ranks` (A also plays low), or 0. */
function straightTop(ranks: ReadonlySet<number>): number {
  for (let top = 14; top >= 5; top--) {
    let ok = true;
    for (let r = top; r > top - 5; r--) if (!ranks.has(r === 1 ? 14 : r)) ok = false;
    if (ok) return top;
  }
  return 0;
}

/** Best five-card category of 1..7 cards (straights and flushes need five cards). */
export function evaluate(cards: readonly number[]): Evaluated {
  const ranks = cards.map(cardRank);
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  const bySuit = new Map<number, number[]>();
  for (const c of cards) bySuit.set(cardSuit(c), [...(bySuit.get(cardSuit(c)) ?? []), cardRank(c)]);
  const flushRanks = [...bySuit.values()].find((v) => v.length >= 5);
  if (flushRanks) {
    const sf = straightTop(new Set(flushRanks));
    if (sf) return { category: Category.StraightFlush, ranks: [sf] };
  }
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const kickers = (exclude: number[], n: number) =>
    [...new Set(ranks)].filter((r) => !exclude.includes(r)).sort((a, b) => b - a).slice(0, n);
  const [g1, g2] = groups;
  if (g1 && g1[1] === 4) return { category: Category.Quads, ranks: [g1[0], ...kickers([g1[0]], 1)] };
  if (g1 && g1[1] === 3 && g2 && g2[1] >= 2) return { category: Category.FullHouse, ranks: [g1[0], g2[0]] };
  if (flushRanks) return { category: Category.Flush, ranks: [...flushRanks].sort((a, b) => b - a).slice(0, 5) };
  const st = straightTop(new Set(ranks));
  if (st) return { category: Category.Straight, ranks: [st] };
  if (g1 && g1[1] === 3) return { category: Category.Trips, ranks: [g1[0], ...kickers([g1[0]], 2)] };
  if (g1 && g1[1] === 2 && g2 && g2[1] === 2) return { category: Category.TwoPair, ranks: [g1[0], g2[0], ...kickers([g1[0], g2[0]], 1)] };
  if (g1 && g1[1] === 2) return { category: Category.Pair, ranks: [g1[0], ...kickers([g1[0]], 3)] };
  return { category: Category.HighCard, ranks: kickers([], 5) };
}

/** Compares two evaluated hands (> 0: a is better). */
export function compare(a: Evaluated, b: Evaluated): number {
  if (a.category !== b.category) return a.category - b.category;
  for (let i = 0; i < Math.max(a.ranks.length, b.ranks.length); i++) {
    const d = (a.ranks[i] ?? 0) - (b.ranks[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export type PreflopGroup = 'premium' | 'good' | 'speculative' | 'trash';

/** Starting-hand group of two hole cards. */
export function preflopGroup(c1: number, c2: number): PreflopGroup {
  const a = cardRank(c1);
  const b = cardRank(c2);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  const suited = cardSuit(c1) === cardSuit(c2);
  const pair = a === b;
  const gap = hi - lo;
  if ((pair && hi >= 11) || (hi === 14 && lo === 13)) return 'premium'; // JJ+, AK
  if ((pair && hi >= 8) || (hi === 14 && lo === 12) || (hi === 13 && lo === 12) || (suited && hi === 14 && lo >= 10) || (suited && hi === 13 && lo === 11)) {
    return 'good'; // 88–TT, AQ, KQ, ATs+, KJs
  }
  if (
    pair || // 22–77
    (suited && hi === 14) || // A2s–A9s
    (suited && hi === 13 && lo >= 9) || // K9s+
    (suited && gap <= 2 && lo >= 5) || // suited connectors / one- and two-gappers 75s+
    (hi >= 10 && lo >= 10) // offsuit broadway
  ) {
    return 'speculative';
  }
  return 'trash';
}

export type Strength = 'monster' | 'strong' | 'medium' | 'draw' | 'weak';

export interface Read {
  strength: Strength;
  /** Short text for logs, e.g. "top pair", "set". */
  what: string;
  category: Category;
}

/** Four to a flush with at least one hole card, or an open-ended straight draw using a hole card. */
function draws(hole: readonly number[], board: readonly number[]): string | null {
  const all = [...hole, ...board];
  for (let s = 0; s < 4; s++) {
    const n = all.filter((c) => cardSuit(c) === s).length;
    if (n === 4 && hole.some((c) => cardSuit(c) === s)) return 'flush draw';
  }
  const ranks = new Set(all.map(cardRank));
  if (ranks.has(14)) ranks.add(1);
  const holeRanks = new Set(hole.map(cardRank));
  // four in a row, open at both ends (not A-high, not wheel-low only)
  for (let lo = 2; lo <= 10; lo++) {
    const run = [lo, lo + 1, lo + 2, lo + 3];
    if (!run.every((r) => ranks.has(r))) continue;
    if (!run.some((r) => holeRanks.has(r))) continue;
    if (lo - 1 >= 1 && lo + 4 <= 14 && !ranks.has(lo - 1) && !ranks.has(lo + 4)) return 'straight draw';
  }
  return null;
}

/**
 * Strength of our hand on the visible board (3..5 cards), judged by what the hole cards add:
 * playing the board counts as weak.
 */
export function readHand(hole: readonly [number, number], board: readonly number[]): Read {
  const full = evaluate([...hole, ...board]);
  const onBoard = evaluate(board);
  const [h1, h2] = [cardRank(hole[0]), cardRank(hole[1])];
  const boardRanks = board.map(cardRank).sort((a, b) => b - a);
  const count = (r: number) => boardRanks.filter((x) => x === r).length;
  const top = boardRanks[0] ?? 0;
  const second = [...new Set(boardRanks)][1] ?? 0;
  const improves = compare(full, onBoard) > 0;
  const cat = full.category;
  if (!improves) return { strength: 'weak', what: 'playing the board', category: cat };
  if (cat >= Category.Straight && cat > onBoard.category) {
    const name = ['', '', '', '', 'straight', 'flush', 'full house', 'quads', 'straight flush'][cat]!;
    return { strength: 'monster', what: name, category: cat };
  }
  if (cat >= Category.FullHouse) return { strength: 'monster', what: cat === Category.Quads ? 'quads' : 'full house', category: cat };
  if (cat === Category.Trips) {
    if (h1 === h2 && count(h1) >= 1) return { strength: 'monster', what: 'set', category: cat };
    return { strength: 'strong', what: 'trips', category: cat };
  }
  if (cat === Category.TwoPair && h1 !== h2 && count(h1) >= 1 && count(h2) >= 1) {
    return { strength: 'strong', what: 'two pair', category: cat };
  }
  if (h1 === h2 && count(h1) === 0) {
    if (h1 > top) return { strength: 'strong', what: 'overpair', category: cat };
    return { strength: 'medium', what: 'pocket pair', category: cat };
  }
  const paired = [h1, h2].filter((r) => count(r) >= 1).sort((a, b) => b - a)[0];
  if (paired !== undefined) {
    const kicker = paired === h1 ? h2 : h1;
    if (paired === top) {
      return kicker >= 12 || paired === 14 ? { strength: 'strong', what: 'top pair, good kicker', category: cat } : { strength: 'medium', what: 'top pair', category: cat };
    }
    if (paired === second) return { strength: 'medium', what: 'middle pair', category: cat };
    return { strength: 'weak', what: 'bottom pair', category: cat };
  }
  if (board.length < 5) {
    const d = draws(hole, board);
    if (d) return { strength: 'draw', what: d, category: cat };
  }
  return { strength: 'weak', what: 'nothing', category: cat };
}
