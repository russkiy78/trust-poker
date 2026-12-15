// SPDX-License-Identifier: MIT OR Apache-2.0
// Card ids (PROTOCOL.md §1): card k ∈ 1..52; suit (k-1)/13 (clubs, diamonds, hearts, spades),
// rank (k-1)%13 + 2 (14 = ace). 0 = not revealed.

export type CardId = number;
export type Suit = 0 | 1 | 2 | 3;

const RANK_LABELS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'] as const;

export function isCardId(k: number): boolean {
  return Number.isInteger(k) && k >= 1 && k <= 52;
}

export function cardSuit(k: CardId): Suit {
  return Math.floor((k - 1) / 13) as Suit;
}

/** 2..14. */
export function cardRank(k: CardId): number {
  return ((k - 1) % 13) + 2;
}

export function rankLabel(rank: number): string {
  return RANK_LABELS[rank - 2] ?? '?';
}

/** Card id from rank 2..14 and suit 0..3. */
export function cardOf(rank: number, suit: Suit): CardId {
  return suit * 13 + (rank - 2) + 1;
}

/** Parses `As`, `Td`, `10h`, `7c` (test and mock helper). */
export function parseCard(text: string): CardId {
  const m = /^(10|[2-9TJQKA])([cdhs])$/i.exec(text.trim());
  if (!m) throw new Error(`parseCard: cannot parse '${text}'`);
  const r = m[1]!.toUpperCase();
  const rank = r === 'T' || r === '10' ? 10 : RANK_LABELS.indexOf(r as (typeof RANK_LABELS)[number]) + 2;
  return cardOf(rank, 'cdhs'.indexOf(m[2]!.toLowerCase()) as Suit);
}

/** `parseCard` for a space-separated list. */
export const cards = (text: string): CardId[] => text.split(/\s+/).filter(Boolean).map(parseCard);
