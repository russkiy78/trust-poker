// SPDX-License-Identifier: MIT OR Apache-2.0
// Fast hand evaluation for the bots' Monte Carlo equity (./equity.ts): the best five-card hand of
// 5..7 cards as one integer whose order is the order of PROTOCOL §10.3 (straight flush > quads >
// full house > flush > straight > trips > two pair > pair > high card; A-2-3-4-5 is the lowest
// straight; suits never break ties). Card ids 1..52: rank = (id − 1) mod 13 + 2, suit =
// ⌊(id − 1) / 13⌋ (core cardRank / cardSuit). No allocation per call: scratch arrays are reused.
//
// Score = category · 2^20 + five rank nibbles (most significant first), ranks 2..14.

export const HandCategory = {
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
export type HandCategory = (typeof HandCategory)[keyof typeof HandCategory];

const counts = new Int8Array(15);
const suitMasks = new Int32Array(4);
const suitCounts = new Int8Array(4);

/** Top rank of the highest straight in a rank bit mask (bit r = rank r, ace also plays as 1), or 0. */
function straightTop(mask: number): number {
  const m = mask & (1 << 14) ? mask | 2 : mask;
  for (let top = 14; top >= 5; top--) if (((m >> (top - 4)) & 0x1f) === 0x1f) return top;
  return 0;
}

/** The highest `k` ranks of a bit mask, packed as nibbles after `acc`. */
function topRanks(mask: number, k: number, acc: number): number {
  for (let r = 14; r >= 2 && k > 0; r--) {
    if (mask & (1 << r)) {
      acc = (acc << 4) | r;
      k--;
    }
  }
  while (k-- > 0) acc <<= 4;
  return acc;
}

const score = (category: number, packed: number): number => category * 0x100000 + packed;

/** Score of the best five-card hand among `cards[0..n)` (5 ≤ n ≤ 7, distinct ids 1..52). */
export function handScore(cards: ArrayLike<number>, n: number = cards.length): number {
  counts.fill(0);
  suitMasks[0] = suitMasks[1] = suitMasks[2] = suitMasks[3] = 0;
  suitCounts[0] = suitCounts[1] = suitCounts[2] = suitCounts[3] = 0;
  let all = 0;
  for (let i = 0; i < n; i++) {
    const c = cards[i]! - 1;
    const r = (c % 13) + 2;
    const s = (c / 13) | 0;
    counts[r]!++;
    suitMasks[s]! |= 1 << r;
    suitCounts[s]!++;
    all |= 1 << r;
  }
  let flushMask = 0;
  for (let s = 0; s < 4; s++) if (suitCounts[s]! >= 5) flushMask = suitMasks[s]!;
  if (flushMask) {
    const sf = straightTop(flushMask);
    if (sf) return score(HandCategory.StraightFlush, sf << 16);
  }
  // Ranks by multiplicity, highest first.
  let quad = 0;
  let trip1 = 0;
  let trip2 = 0;
  let pair1 = 0;
  let pair2 = 0;
  for (let r = 14; r >= 2; r--) {
    const k = counts[r]!;
    if (k === 4) quad = r;
    else if (k === 3) {
      if (!trip1) trip1 = r;
      else if (!trip2) trip2 = r;
    } else if (k === 2) {
      if (!pair1) pair1 = r;
      else if (!pair2) pair2 = r;
    }
  }
  if (quad) return score(HandCategory.Quads, topRanks(all & ~(1 << quad), 1, quad) << 12);
  if (trip1 && (trip2 || pair1)) {
    const pair = trip2 > pair1 ? trip2 : pair1;
    return score(HandCategory.FullHouse, ((trip1 << 4) | pair) << 12);
  }
  if (flushMask) return score(HandCategory.Flush, topRanks(flushMask, 5, 0));
  const st = straightTop(all);
  if (st) return score(HandCategory.Straight, st << 16);
  if (trip1) return score(HandCategory.Trips, topRanks(all & ~(1 << trip1), 2, trip1) << 8);
  if (pair1 && pair2) {
    // A third pair's rank can be the kicker.
    return score(HandCategory.TwoPair, topRanks(all & ~(1 << pair1) & ~(1 << pair2), 1, (pair1 << 4) | pair2) << 4);
  }
  if (pair1) return score(HandCategory.Pair, topRanks(all & ~(1 << pair1), 3, pair1));
  return score(HandCategory.HighCard, topRanks(all, 5, 0));
}

/** The category of a score. */
export const categoryOf = (s: number): HandCategory => Math.floor(s / 0x100000) as HandCategory;
