// SPDX-License-Identifier: MIT OR Apache-2.0
// The fast evaluator orders hands as PROTOCOL §10.3 does: fixed cases, and agreement with the
// readable reference evaluator of ./hands.ts on random hands.
import { describe, expect, it } from 'vitest';
import { parseCard } from '@trust-poker/core';
import { HandCategory, categoryOf, handScore } from './eval';
import { compare, evaluate } from './hands';
import { seededRng } from './random';

const h = (s: string) => handScore(s.split(' ').map(parseCard));

describe('handScore', () => {
  it('categories', () => {
    expect(categoryOf(h('As Ks Qs Js Ts 2d 3c'))).toBe(HandCategory.StraightFlush);
    expect(categoryOf(h('9h 9d 9s 9c 2d 3c 4h'))).toBe(HandCategory.Quads);
    expect(categoryOf(h('9h 9d 9s 2c 2d 3c 4h'))).toBe(HandCategory.FullHouse);
    expect(categoryOf(h('9h 9d 9s 2c 2d 2h 4h'))).toBe(HandCategory.FullHouse); // two trips
    expect(categoryOf(h('Ah 9h 7h 4h 2h 3c 4d'))).toBe(HandCategory.Flush);
    expect(categoryOf(h('Ah 2d 3c 4s 5h 9c Kd'))).toBe(HandCategory.Straight); // wheel
    expect(categoryOf(h('9h 9d 9s Ac 2d 7c 4h'))).toBe(HandCategory.Trips);
    expect(categoryOf(h('9h 9d 2s 2c Ad 7c 4h'))).toBe(HandCategory.TwoPair);
    expect(categoryOf(h('9h 9d 2s Kc Ad 7c 4h'))).toBe(HandCategory.Pair);
    expect(categoryOf(h('9h Jd 2s Kc Ad 7c 4h'))).toBe(HandCategory.HighCard);
  });

  it('order within and across categories', () => {
    expect(h('Ah 2d 3c 4s 5h 9c Kd')).toBeLessThan(h('2h 3d 4c 5s 6h 9c Kd')); // wheel is the lowest straight
    expect(h('As 2s 3s 4s 5s 9c Kd')).toBeGreaterThan(h('Kh Kd Kc Ks 5h 9c 2d')); // steel wheel beats quads
    expect(h('9h 9d 9s 2c 2d Ac Kd')).toBeGreaterThan(h('8h 8d 8s Ac Ad Kc Qd')); // trips decide a full house
    expect(h('Kh Kd 2s 2c Qd 7c 4h')).toBeLessThan(h('Kh Kd 2s 2c Ad 7c 4h')); // two-pair kicker
    expect(h('Kh Kd Qs Qc 3d 3c 4h')).toBe(h('Kh Kd Qs Qc 4d 2c 3h')); // third pair never beats a 4 kicker…
    expect(h('Kh Kd Qs Qc 5d 5c 4h')).toBeGreaterThan(h('Kh Kd Qs Qc 4d 2c 3h')); // …but plays as one
    expect(h('Ah Kh 9h 4h 2h 3c 4d')).toBeGreaterThan(h('Ah Qh Jh Th 8h 3c 4d')); // flush by ranks
    expect(h('As Kd 9c 7h 5s 3c 2d')).toBe(h('As Kd 9c 7h 5s 4c 2d')); // only five cards count
  });

  it('agrees with the reference evaluator on random hands', () => {
    const r = seededRng(42);
    const draw = (): number[] => {
      const out = new Set<number>();
      while (out.size < 7) out.add(1 + Math.floor(r() * 52));
      return [...out];
    };
    for (let i = 0; i < 20000; i++) {
      const a = draw();
      const b = draw();
      const ref = Math.sign(compare(evaluate(a), evaluate(b)));
      expect(Math.sign(handScore(a) - handScore(b))).toBe(ref);
      expect(categoryOf(handScore(a))).toBe(evaluate(a).category);
    }
  });

  it('five and six cards', () => {
    expect(categoryOf(h('As Ks Qs Js Ts'))).toBe(HandCategory.StraightFlush);
    expect(categoryOf(h('As Ad Qs Jc Ts 2c'))).toBe(HandCategory.Pair);
  });
});
