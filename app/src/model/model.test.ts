// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { cardRank, cardSuit, cards, isCardId, parseCard } from './cards';
import { HandCategory, evaluate, winners } from './handEval';
import { displayPots, potLevels } from './pots';

describe('cards (PROTOCOL §1)', () => {
  it('id layout: suit (k-1)/13 clubs..spades, rank (k-1)%13+2', () => {
    expect([cardRank(1), cardSuit(1)]).toEqual([2, 0]);
    expect([cardRank(13), cardSuit(13)]).toEqual([14, 0]);
    expect([cardRank(14), cardSuit(14)]).toEqual([2, 1]);
    expect([cardRank(52), cardSuit(52)]).toEqual([14, 3]);
    expect(parseCard('As')).toBe(52);
    expect(parseCard('Td')).toBe(22);
    expect(cardRank(parseCard('Qh'))).toBe(12);
    expect(cardSuit(parseCard('7h'))).toBe(2);
    expect(isCardId(0)).toBe(false);
  });
});

describe('hand evaluation', () => {
  const v = (s: string) => evaluate(cards(s));
  it('categories', () => {
    expect(v('As Ks Qs Js Ts 2c 3d').category).toBe(HandCategory.StraightFlush);
    expect(v('9c 9d 9h 9s 2c 3d 4h').category).toBe(HandCategory.Quads);
    expect(v('Kc Kd Kh 7s 7c 2d 3h').category).toBe(HandCategory.FullHouse);
    expect(v('2h 7h 9h Jh Kh As Ad').category).toBe(HandCategory.Flush);
    expect(v('Ac 2d 3h 4s 5c Kd Kh').category).toBe(HandCategory.Straight);
    expect(v('Ac 2d 3h 4s 5c Kd Kh').kickers).toEqual([5]);
    expect(v('Qc Qd Qh 2s 7c 9d Jh').category).toBe(HandCategory.Trips);
    expect(v('Kc Kd 7h 7s 2c 9d Jh').category).toBe(HandCategory.TwoPair);
    expect(v('Kc Kd 7h 3s 2c 9d Jh').category).toBe(HandCategory.Pair);
    expect(v('Ac Qd 7h 3s 2c 9d Jh').category).toBe(HandCategory.HighCard);
  });
  it('picks the best five of seven and compares kickers', () => {
    const a = v('Ah Kd 7c 7d 2s 9h Js'); // pair of sevens, A K J
    const b = v('Qh Kc 7c 7d 2s 9h Js'); // pair of sevens, K Q J
    expect(winners([a, b])).toEqual([0]);
    const c = v('Ah 3d Kc Kd Qs Qh Js');
    const d = v('Ad 4c Kc Kd Qs Qh Js');
    expect(winners([c, d])).toEqual([0, 1]);
  });
});

describe('pot levels (PROTOCOL §10.2, §10.4)', () => {
  it('single pot when nobody is all-in', () => {
    const l = potLevels([
      { seat: 0, amount: 100n, folded: false },
      { seat: 1, amount: 100n, folded: false },
      { seat: 2, amount: 40n, folded: true },
    ]);
    expect(l).toEqual([{ cap: 100n, amount: 240n, eligible: [0, 1] }]);
  });

  it('T1: three all-ins of different size give three levels; dead money goes to the lowest', () => {
    const l = potLevels(
      [
        { seat: 0, amount: 100n, folded: false },
        { seat: 2, amount: 300n, folded: false },
        { seat: 4, amount: 700n, folded: false },
        { seat: 5, amount: 700n, folded: false },
      ],
      20n,
    );
    expect(l.map((x) => [x.cap, x.amount, x.eligible])).toEqual([
      [100n, 420n, [0, 2, 4, 5]],
      [300n, 600n, [2, 4, 5]],
      [700n, 800n, [4, 5]],
    ]);
  });

  it('T3: folded chips fill levels up to their amount, the excess goes into the highest level', () => {
    const l = potLevels([
      { seat: 0, amount: 50n, folded: false },
      { seat: 1, amount: 200n, folded: false },
      { seat: 2, amount: 120n, folded: true },
      { seat: 3, amount: 400n, folded: true },
    ]);
    expect(l.map((x) => [x.cap, x.amount])).toEqual([
      [50n, 200n],
      [200n, 570n],
    ]);
    expect(l.reduce((s, x) => s + x.amount, 0n)).toBe(770n);
  });

  it('an uncalled top level returns to its only eligible player', () => {
    const d = displayPots(
      potLevels([
        { seat: 0, amount: 100n, folded: false },
        { seat: 1, amount: 250n, folded: false },
      ]),
    );
    expect(d.pots.map((p) => p.amount)).toEqual([200n]);
    expect(d.returned).toEqual({ seat: 1, amount: 150n });
  });

  it('dead money alone (nothing collected yet) is one pot for every non-folded player', () => {
    expect(potLevels([{ seat: 0, amount: 0n, folded: false }, { seat: 1, amount: 0n, folded: false }], 30n)).toEqual([
      { cap: 0n, amount: 30n, eligible: [0, 1] },
    ]);
  });
});
