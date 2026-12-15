// SPDX-License-Identifier: MIT OR Apache-2.0
// Hand strength for display: best five of up to seven cards (PROTOCOL.md §10.3 uses the same
// ranking on-chain; the client only labels hands, it never decides the winner).
import { cardRank, cardSuit, type CardId } from './cards';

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

export interface HandValue {
  category: HandCategory;
  /** Ranks that decide ties, most significant first (2..14). */
  kickers: number[];
  /** The five cards that make the hand. */
  best: CardId[];
}

/** Straight top rank of a set of distinct ranks, or 0 (wheel A-2-3-4-5 → 5; the ace counts as 1). */
function straightTop(ranks: Set<number>): number {
  for (let top = 14; top >= 5; top--) {
    let ok = true;
    for (let r = top; r > top - 5; r--) {
      if (!ranks.has(r === 1 ? 14 : r)) {
        ok = false;
        break;
      }
    }
    if (ok) return top;
  }
  return 0;
}

function eval5(cs: CardId[]): HandValue {
  const ranks = cs.map(cardRank).sort((a, b) => b - a);
  const flush = cs.every((c) => cardSuit(c) === cardSuit(cs[0]!));
  const top = straightTop(new Set(ranks));
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  // Groups ordered by size, then rank.
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const byGroups = groups.map(([r]) => r);
  const shape = groups.map(([, c]) => c).join('');
  const best = cs.slice();
  if (top && flush) return { category: HandCategory.StraightFlush, kickers: [top], best };
  if (shape === '41') return { category: HandCategory.Quads, kickers: byGroups, best };
  if (shape === '32') return { category: HandCategory.FullHouse, kickers: byGroups, best };
  if (flush) return { category: HandCategory.Flush, kickers: ranks, best };
  if (top) return { category: HandCategory.Straight, kickers: [top], best };
  if (shape === '311') return { category: HandCategory.Trips, kickers: byGroups, best };
  if (shape === '221') return { category: HandCategory.TwoPair, kickers: byGroups, best };
  if (shape === '2111') return { category: HandCategory.Pair, kickers: byGroups, best };
  return { category: HandCategory.HighCard, kickers: ranks, best };
}

/** > 0 if `a` beats `b`, < 0 if it loses, 0 for a tie. */
export function compareHands(a: HandValue, b: HandValue): number {
  if (a.category !== b.category) return a.category - b.category;
  for (let i = 0; i < Math.max(a.kickers.length, b.kickers.length); i++) {
    const d = (a.kickers[i] ?? 0) - (b.kickers[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Best five-card hand out of 5..7 cards. */
export function evaluate(cs: readonly CardId[]): HandValue {
  if (cs.length < 5 || cs.length > 7) throw new Error(`evaluate: need 5..7 cards, got ${cs.length}`);
  let best: HandValue | null = null;
  const pick: CardId[] = [];
  const walk = (from: number): void => {
    if (pick.length === 5) {
      const v = eval5(pick.slice());
      if (!best || compareHands(v, best) > 0) best = v;
      return;
    }
    for (let i = from; i <= cs.length - (5 - pick.length); i++) {
      pick.push(cs[i]!);
      walk(i + 1);
      pick.pop();
    }
  };
  walk(0);
  return best!;
}

/** Indices of the winners among `hands` (ties included). */
export function winners(hands: readonly HandValue[]): number[] {
  let top: HandValue | null = null;
  let out: number[] = [];
  hands.forEach((h, i) => {
    const c = top ? compareHands(h, top) : 1;
    if (c > 0) {
      top = h;
      out = [i];
    } else if (c === 0) out.push(i);
  });
  return out;
}
