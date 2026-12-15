// SPDX-License-Identifier: MIT OR Apache-2.0
// Card ids, points, text, and the deck layout of a hand (PROTOCOL.md §1, §6.3: hole cards at
// i and i + n, burns at 2n, 2n + 4 and 2n + 6, the board between them).
import { N_CARDS, type Point } from './constants';
import { pointKey, type Crypto } from './crypto';

export type CardId = number; // 1..52

const SUITS = ['♣', '♦', '♥', '♠'] as const; // clubs, diamonds, hearts, spades
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'] as const;

export function isCardId(k: number): boolean {
  return Number.isInteger(k) && k >= 1 && k <= N_CARDS;
}

/** Suit index 0..3 (clubs, diamonds, hearts, spades). */
export function cardSuit(k: CardId): number {
  return Math.floor((k - 1) / 13);
}

/** Rank 2..14 (14 = ace). */
export function cardRank(k: CardId): number {
  return ((k - 1) % 13) + 2;
}

/** Text form, e.g. `A♠`, `10♦`. */
export function cardText(k: CardId): string {
  if (!isCardId(k)) throw new Error(`cardText: invalid card id ${k}`);
  return RANKS[cardRank(k) - 2]! + SUITS[cardSuit(k)]!;
}

/** Parses `A♠`, `10♦`, `Td`, `as` into a card id. */
export function parseCard(text: string): CardId {
  const m = /^(10|[2-9TJQKA])([♣♦♥♠cdhs])$/i.exec(text.trim());
  if (!m) throw new Error(`parseCard: cannot parse '${text}'`);
  const rankText = m[1]!.toUpperCase() === 'T' ? '10' : m[1]!.toUpperCase();
  const rank = RANKS.indexOf(rankText as (typeof RANKS)[number]) + 2;
  const suitChar = m[2]!.toLowerCase();
  const suit = '♣♦♥♠'.includes(suitChar) ? '♣♦♥♠'.indexOf(suitChar) : 'cdhs'.indexOf(suitChar);
  return suit * 13 + (rank - 2) + 1;
}

/** M_k = k·G. */
export function cardPoint(c: Crypto, k: CardId): Point {
  if (!isCardId(k)) throw new Error(`cardPoint: invalid card id ${k}`);
  return c.mulG(BigInt(k));
}

/** Point → card id lookup (the client-side equivalent of `CardTable.idOf`). */
export class CardTable {
  private readonly byKey = new Map<string, CardId>();

  constructor(c: Crypto) {
    for (let k = 1; k <= N_CARDS; k++) this.byKey.set(pointKey(c.mulG(BigInt(k))), k);
  }

  /** Card id 1..52, or 0 if the point is not a card. */
  idOf(pt: Point): CardId {
    return this.byKey.get(pointKey(pt)) ?? 0;
  }
}

// ------------------------------------------------------------- deck layout (§6.3)

/** Deck indices of the two hole cards of roster index `i` (n players). */
export function holeIndices(n: number, i: number): [number, number] {
  checkRoster(n, i);
  return [i, i + n];
}

export function flopIndices(n: number): number[] {
  return [2 * n + 1, 2 * n + 2, 2 * n + 3];
}

export function turnIndex(n: number): number {
  return 2 * n + 5;
}

export function riverIndex(n: number): number {
  return 2 * n + 7;
}

/** Community card deck indices in board order (flop, turn, river). */
export function communityIndices(n: number): number[] {
  return [...flopIndices(n), turnIndex(n), riverIndex(n)];
}

/** Deck indices of the community cards revealed in street s (1 = flop, 2 = turn, 3 = river). */
export function streetIndices(n: number, street: number): number[] {
  switch (street) {
    case 1:
      return flopIndices(n);
    case 2:
      return [turnIndex(n)];
    case 3:
      return [riverIndex(n)];
    default:
      throw new Error(`streetIndices: street ${street} has no community cards`);
  }
}

function checkRoster(n: number, i: number): void {
  if (!Number.isInteger(n) || n < 2 || n > 9) throw new Error(`invalid n=${n}`);
  if (!Number.isInteger(i) || i < 0 || i >= n) throw new Error(`invalid roster index ${i} for n=${n}`);
}

// ------------------------------------------------------------- card masks

/** Deck indices whose bit is set in a `uint64` card mask, ascending. */
export function maskToIndices(mask: bigint): number[] {
  const out: number[] = [];
  for (let i = 0; i < 64; i++) if ((mask >> BigInt(i)) & 1n) out.push(i);
  return out;
}

export function indicesToMask(indices: readonly number[]): bigint {
  let m = 0n;
  for (const i of indices) {
    if (!Number.isInteger(i) || i < 0 || i >= 64) throw new Error(`indicesToMask: bad index ${i}`);
    m |= 1n << BigInt(i);
  }
  return m;
}
