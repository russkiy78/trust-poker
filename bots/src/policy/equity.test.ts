// SPDX-License-Identifier: MIT OR Apache-2.0
// Monte Carlo equity and the preflop strength order against well-known values (tolerances cover
// the sampling error).
import { describe, expect, it } from 'vitest';
import { parseCard } from '@trust-poker/core';
import { ANY, connects, equity } from './equity';
import { CLASS_NAMES, className, handClass, handPercentile, rangeCombos } from './preflop';
import { seededRng } from './random';

const two = (s: string) => s.split(' ').map(parseCard) as [number, number];
const cards = (s: string) => (s ? s.split(' ').map(parseCard) : []);

describe('equity', () => {
  it('preflop against random hands', () => {
    const r = seededRng(1);
    expect(equity(two('As Ad'), [], [ANY], 20000, r)).toBeCloseTo(0.852, 1);
    expect(Math.abs(equity(two('As Ad'), [], [ANY], 20000, r) - 0.852)).toBeLessThan(0.012);
    expect(Math.abs(equity(two('7c 2d'), [], [ANY], 20000, r) - 0.346)).toBeLessThan(0.012);
    // Three random opponents: AA wins about 64 %.
    expect(Math.abs(equity(two('As Ad'), [], [ANY, ANY, ANY], 20000, r) - 0.64)).toBeLessThan(0.015);
  });

  it('on a board, and exact when nothing is left to come', () => {
    const r = seededRng(2);
    // The nuts on the river wins every time.
    expect(equity(two('As Ks'), cards('Qs Js Ts 2d 3c'), [ANY, ANY], 500, r)).toBe(1);
    // Set on the flop against a random hand: about 90 %.
    expect(equity(two('8c 8d'), cards('8s Kd 2h'), [ANY], 20000, r)).toBeGreaterThan(0.85);
    // Flush draw on the flop against a random hand: roughly 55–65 %.
    const fd = equity(two('Ah 5h'), cards('Kh 9h 2c'), [ANY], 20000, r);
    expect(fd).toBeGreaterThan(0.5);
    expect(fd).toBeLessThan(0.75);
  });

  it('a narrow range is stronger than a random hand', () => {
    const r = seededRng(3);
    const vsAny = equity(two('Ah Qd'), [], [ANY], 10000, r);
    const vsTop5 = equity(two('Ah Qd'), [], [{ top: 0.05 }], 10000, r);
    expect(vsTop5).toBeLessThan(vsAny - 0.2);
  });

  it('is reproducible with the same seed', () => {
    expect(equity(two('Kh Qh'), cards('Jh 2c 7d'), [{ top: 0.3 }, ANY], 2000, seededRng(9))).toBe(equity(two('Kh Qh'), cards('Jh 2c 7d'), [{ top: 0.3 }, ANY], 2000, seededRng(9)));
  });
});

describe('board connection (airKeep)', () => {
  it('connects: pairs, made hands with a hole card, draws before the river', () => {
    const c = (h: string, b: string) => connects(...two(h), cards(b));
    expect(c('7s 7d', 'As Kd 2c')).toBe(true); // pocket pair
    expect(c('Ah 3c', 'As Kd 2c')).toBe(true); // pair with a hole card
    expect(c('Qh Jh', 'Th 9h 2c')).toBe(true); // flush draw and straight draw
    expect(c('Qc Jd', 'Th 9s 2c')).toBe(true); // open-ended straight draw
    expect(c('5c 4d', 'Ah 2s 9c')).toBe(true); // wheel draw (A-2-4-5)
    expect(c('Qc Jd', 'Th 8s 2c')).toBe(true); // gutshot counts as a draw
    expect(c('Qc Jd', '7h 4s 2c')).toBe(false); // nothing
    expect(c('Qh Jh', 'Th 9h 2c 3d 5s')).toBe(false); // missed draws on the river
    expect(c('Qh Jh', 'Qd 9h 2c 3d 5s')).toBe(true);
  });

  it('opponents who must have connected leave less equity to a bluff-catcher', () => {
    const r = seededRng(4);
    const hole = two('As 4d');
    const board = cards('Kh 9c 7s');
    const loose = equity(hole, board, [{ top: 0.4 }], 20000, r);
    const connected = equity(hole, board, [{ top: 0.4, airKeep: 0.15 }], 20000, r);
    expect(connected).toBeLessThan(loose - 0.03); // about 0.26 → 0.21
    // Preflop the flag has no effect.
    expect(Math.abs(equity(hole, [], [{ top: 0.4, airKeep: 0.1 }], 20000, seededRng(5)) - equity(hole, [], [{ top: 0.4 }], 20000, seededRng(5)))).toBeLessThan(1e-12);
  });
});

describe('preflop order', () => {
  it('169 classes, 1326 combinations', () => {
    expect(new Set(CLASS_NAMES).size).toBe(169);
    expect(rangeCombos(1)).toHaveLength(1326);
    expect(className(parseCard('Ks'), parseCard('Ah'))).toBe('AKo');
    expect(className(parseCard('Ks'), parseCard('As'))).toBe('AKs');
    expect(className(parseCard('7s'), parseCard('7h'))).toBe('77');
    expect(handClass(parseCard('2c'), parseCard('3d'))).not.toBe(handClass(parseCard('2c'), parseCard('3c')));
  });

  it('AA is the best hand, junk the worst; pairs and big cards near the top', () => {
    const p = (s: string) => handPercentile(...two(s));
    expect(p('As Ad')).toBeCloseTo(6 / 1326, 6);
    expect(p('Ks Kd')).toBeCloseTo(12 / 1326, 6);
    expect(p('As Kd')).toBeLessThan(0.08);
    expect(p('Ts Td')).toBeLessThan(0.06);
    expect(p('7c 2d')).toBeGreaterThan(0.9);
    expect(p('3c 2d')).toBeGreaterThan(0.97);
    expect(p('As Ks')).toBeLessThan(p('As Kd'));
  });

  it('a top range holds the strongest classes first', () => {
    const top = rangeCombos(0.03).map(([a, b]) => className(a, b));
    expect(top).toContain('AA');
    expect(top).toContain('KK');
    expect(top).not.toContain('72o');
  });
});
