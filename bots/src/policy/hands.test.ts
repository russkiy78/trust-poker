// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { parseCard } from '@trust-poker/core';
import { Category, compare, evaluate, preflopGroup, readHand } from './hands';

const c = (s: string) => s.split(' ').map(parseCard);
const two = (s: string) => c(s) as [number, number];

describe('hand evaluation (PROTOCOL §10.3 order)', () => {
  it('categories of 7 cards', () => {
    expect(evaluate(c('As Ks Qs Js Ts 2d 3c')).category).toBe(Category.StraightFlush);
    expect(evaluate(c('9h 9d 9c 9s 2d 3c 4h')).category).toBe(Category.Quads);
    expect(evaluate(c('9h 9d 9c 2s 2d 3c 4h')).category).toBe(Category.FullHouse);
    expect(evaluate(c('Ah 9h 7h 4h 2h Kc Kd')).category).toBe(Category.Flush);
    expect(evaluate(c('Ah 2d 3c 4s 5h Kc Kd')).category).toBe(Category.Straight);
    expect(evaluate(c('Ah 2d 3c 4s 5h Kc Kd')).ranks).toEqual([5]); // wheel
    expect(evaluate(c('9h 9d 9c 2s 5d Jc 4h')).category).toBe(Category.Trips);
    expect(evaluate(c('9h 9d 2c 2s 5d Jc 4h')).category).toBe(Category.TwoPair);
    expect(evaluate(c('9h 9d 2c 3s 5d Jc Kh')).category).toBe(Category.Pair);
    expect(evaluate(c('9h 8d 2c 3s 5d Jc Kh')).category).toBe(Category.HighCard);
  });

  it('ordering within a category: kickers decide', () => {
    expect(compare(evaluate(c('Ah Ad Kc 7s 5d 3c 2h')), evaluate(c('Ah Ad Qc 7s 5d 3c 2h')))).toBeGreaterThan(0);
    expect(compare(evaluate(c('6h 5d 4c 3s 2d')), evaluate(c('Ah 2d 3c 4s 5h')))).toBeGreaterThan(0);
  });

  it('starting-hand groups', () => {
    expect(preflopGroup(...two('As Ad'))).toBe('premium');
    expect(preflopGroup(...two('Ac Kd'))).toBe('premium');
    expect(preflopGroup(...two('Tc Td'))).toBe('good');
    expect(preflopGroup(...two('Ac Qd'))).toBe('good');
    expect(preflopGroup(...two('5c 5d'))).toBe('speculative');
    expect(preflopGroup(...two('8h 7h'))).toBe('speculative');
    expect(preflopGroup(...two('Qc Jd'))).toBe('speculative');
    expect(preflopGroup(...two('7c 2d'))).toBe('trash');
    expect(preflopGroup(...two('Kc 4d'))).toBe('trash');
  });

  it('made-hand strength from the visible board', () => {
    expect(readHand(two('8c 8d'), c('8s Kd 2h')).strength).toBe('monster'); // set
    expect(readHand(two('Ac Kd'), c('Ks 7d 2h'))).toMatchObject({ strength: 'strong', what: 'top pair, good kicker' });
    expect(readHand(two('Qc Qd'), c('Js 7d 2h'))).toMatchObject({ strength: 'strong', what: 'overpair' });
    expect(readHand(two('Kc 9d'), c('Ks 7d 2h'))).toMatchObject({ strength: 'medium', what: 'top pair' });
    expect(readHand(two('7c 9d'), c('Ks 7d 2h'))).toMatchObject({ strength: 'medium', what: 'middle pair' });
    expect(readHand(two('2c 9d'), c('Ks 7d 2h'))).toMatchObject({ strength: 'weak', what: 'bottom pair' });
    expect(readHand(two('Ah 5h'), c('Kh 7h 2c'))).toMatchObject({ strength: 'draw', what: 'flush draw' });
    expect(readHand(two('9c 8d'), c('7s 6d 2h'))).toMatchObject({ strength: 'draw', what: 'straight draw' });
    expect(readHand(two('Ac 4d'), c('Ks Kd Kh Qc Qd')).strength).toBe('weak'); // the board plays
    expect(readHand(two('9c 8d'), c('7s 6d 5h')).strength).toBe('monster'); // straight
    expect(readHand(two('Ac Kd'), c('Qs Jd 9h')).strength).toBe('weak'); // overcards, no draw (gutshot ignored)
  });
});
