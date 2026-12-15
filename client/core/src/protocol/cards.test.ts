// SPDX-License-Identifier: MIT OR Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CardTable,
  cardPoint,
  cardRank,
  cardSuit,
  cardText,
  communityIndices,
  holeIndices,
  indicesToMask,
  maskToIndices,
  parseCard,
  streetIndices,
} from './cards';
import { getCrypto, type Crypto } from './crypto';

let c: Crypto;
beforeAll(async () => {
  c = await getCrypto();
});

describe('card ids and text (PROTOCOL §1)', () => {
  it('suit and rank from the index', () => {
    expect([cardSuit(1), cardRank(1), cardText(1)]).toEqual([0, 2, '2♣']);
    expect(cardText(13)).toBe('A♣');
    expect(cardText(14)).toBe('2♦');
    expect(cardText(22)).toBe('10♦');
    expect(cardText(27)).toBe('2♥');
    expect(cardText(52)).toBe('A♠');
    expect(() => cardText(0)).toThrow();
    expect(() => cardText(53)).toThrow();
  });

  it('parseCard round-trips all 52 cards and accepts ASCII forms', () => {
    for (let k = 1; k <= 52; k++) expect(parseCard(cardText(k))).toBe(k);
    expect(parseCard('Td')).toBe(22);
    expect(parseCard('as')).toBe(52);
    expect(() => parseCard('1x')).toThrow();
  });

  it('point ↔ id lookup', () => {
    const t = new CardTable(c);
    for (let k = 1; k <= 52; k++) expect(t.idOf(cardPoint(c, k))).toBe(k);
    expect(t.idOf(c.mulG(53n))).toBe(0);
    expect(t.idOf(c.O)).toBe(0);
    expect(t.idOf(c.neg(c.mulG(5n)))).toBe(0);
  });
});

describe('deck layout (PROTOCOL §6.3)', () => {
  it('n = 2', () => {
    expect(holeIndices(2, 0)).toEqual([0, 2]);
    expect(holeIndices(2, 1)).toEqual([1, 3]);
    // Burns at 4, 8 and 10.
    expect(communityIndices(2)).toEqual([5, 6, 7, 9, 11]);
    expect(streetIndices(2, 1)).toEqual([5, 6, 7]);
    expect(streetIndices(2, 2)).toEqual([9]);
    expect(streetIndices(2, 3)).toEqual([11]);
  });

  it('n = 9: hole cards at i and i + 9, the river in slot 25 (26 slots used)', () => {
    expect(communityIndices(9)).toEqual([19, 20, 21, 23, 25]);
    for (let i = 0; i < 9; i++) expect(holeIndices(9, i)).toEqual([i, i + 9]);
    expect(() => holeIndices(9, 9)).toThrow();
    expect(() => streetIndices(9, 0)).toThrow();
  });

  it('card masks', () => {
    expect(maskToIndices(0b1010_0000n)).toEqual([5, 7]);
    expect(indicesToMask([5, 7, 11])).toBe((1n << 5n) | (1n << 7n) | (1n << 11n));
    expect(maskToIndices(indicesToMask([0, 25, 63]))).toEqual([0, 25, 63]);
  });
});
