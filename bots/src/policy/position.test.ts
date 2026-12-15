// SPDX-License-Identifier: MIT OR Apache-2.0
// Positions follow the order of action of PROTOCOL §5.
import { describe, expect, it } from 'vitest';
import { NONE } from '@trust-poker/core';
import { positionOf, type PositionInput } from './position';

const base = (o: Partial<PositionInput>): PositionInput => ({ seats: [0, 1, 2, 3, 4, 5], buttonSeat: 0, sbSeat: 1, bbSeat: 2, street: 0, me: 0, out: new Set(), ...o });

describe('positionOf', () => {
  it('six-handed: labels and players behind preflop', () => {
    const at = (me: number) => positionOf(base({ me }));
    expect([0, 1, 2, 3, 4, 5].map((s) => at(s).label)).toEqual(['BTN', 'SB', 'BB', 'LJ', 'HJ', 'CO']);
    // Preflop order: 3, 4, 5, 0, 1, 2 (UTG first, big blind last).
    expect([3, 4, 5, 0, 1, 2].map((s) => at(s).behind)).toEqual([5, 4, 3, 2, 1, 0]);
    expect(at(0).afterPostflop).toBe(0);
    expect(at(1).afterPostflop).toBe(5);
  });

  it('postflop and folded players', () => {
    const p = positionOf(base({ me: 4, street: 1, out: new Set([5, 1]) }));
    // Postflop order 1, 2, 3, 4, 5, 0; after seat 4: 5 (folded) and 0.
    expect(p.behind).toBe(1);
    expect(p.label).toBe('HJ');
  });

  it('heads-up: the button is the small blind, first preflop, last postflop', () => {
    const hu = { seats: [2, 7], buttonSeat: 7, sbSeat: 7, bbSeat: 2 };
    const btn = positionOf(base({ ...hu, me: 7 }));
    expect(btn).toMatchObject({ label: 'BTN', isButton: true, isSB: true, behind: 1, afterPostflop: 0 });
    const bb = positionOf(base({ ...hu, me: 2 }));
    expect(bb).toMatchObject({ label: 'BB', isBB: true, behind: 0, afterPostflop: 1 });
    expect(positionOf(base({ ...hu, me: 2, street: 1 })).behind).toBe(1);
  });

  it('no small blind posted, empty button seat, wrapping seats', () => {
    const p = positionOf(base({ seats: [1, 3, 6, 8], buttonSeat: 5, sbSeat: NONE, bbSeat: 8, me: 6 }));
    expect(p.isSB).toBe(false);
    // Postflop order after seat 5: 6, 8, 1, 3 → seat 6 acts first, three after it.
    expect(p.afterPostflop).toBe(3);
    // Preflop order after seat 8: 1, 3, 6, 8 → only the big blind behind seat 6.
    expect(p.behind).toBe(1);
    expect(p.label).toBe('LJ');
  });
});
