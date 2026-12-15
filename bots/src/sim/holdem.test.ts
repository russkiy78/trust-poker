// SPDX-License-Identifier: MIT OR Apache-2.0
// The off-chain simulator follows the core's rules: blinds and order of action (§5), betting (§7),
// pots and side pots (§10.2), hand strength (§10.3); chips are conserved; and the duplicate
// tournament ranks the strategies as expected against weak opponents.
import { describe, expect, it } from 'vitest';
import { Street, parseCard } from '@trust-poker/core';
import { playHand, settlePots, type SimSeat } from './holdem';
import { runMatch } from './match';
import { STRATEGY, type Strategy } from '../policy/strategy';
import { seededRng } from '../policy/random';

const allIn: Strategy = () => ({ intent: { kind: 'allIn' }, why: 'shove' });
const checkCall: Strategy = () => ({ intent: { kind: 'checkCall' }, why: 'call' });
const fold: Strategy = () => ({ intent: { kind: 'checkFold' }, why: 'fold' });

/** A deck whose first cards are `top` (holes in seat order, then the board), the rest any order. */
function deck(top: string): number[] {
  const first = top ? top.split(' ').map(parseCard) : [];
  return [...first, ...Array.from({ length: 52 }, (_, i) => i + 1).filter((c) => !first.includes(c))];
}

const seats = (...xs: [Strategy, bigint][]): SimSeat[] => xs.map(([strategy, stack]) => ({ strategy, stack }));

describe('playHand', () => {
  it('side pots: the short all-in wins the main pot, the next one the side pot, the rest comes back', () => {
    // Seat 0: AA (100), seat 1: KK (300), seat 2: 72o (1000). Board blanks.
    const r = playHand({
      seats: seats([allIn, 100n], [allIn, 300n], [allIn, 1000n]),
      button: 0,
      smallBlind: 5n,
      bigBlind: 10n,
      deck: deck('As Ad Ks Kd 7c 2d 3h 8s 9d Jc 4h'),
      rng: seededRng(1),
    });
    expect(r.showdown).toBe(true);
    expect(r.delta).toEqual([200n, 100n, -300n]);
  });

  it('a split pot gives the odd chip to the first winner clockwise after the button', () => {
    // Seats 1 and 2 split 25 chips (folded seat 0 put in 5): 13 to seat 1, 12 to seat 2.
    expect(settlePots([5n, 10n, 10n], [true, false, false], [-1, 7, 7], 0)).toEqual([0n, 13n, 12n]);
    expect(settlePots([5n, 10n, 10n], [true, false, false], [-1, 7, 7], 1)).toEqual([0n, 12n, 13n]);
  });

  it('everyone folds to the big blind: it wins the small blind', () => {
    const r = playHand({ seats: seats([fold, 1000n], [fold, 1000n], [fold, 1000n]), button: 0, smallBlind: 5n, bigBlind: 10n, deck: deck(''), rng: seededRng(1) });
    expect(r.delta).toEqual([0n, -5n, 5n]);
    expect(r.showdown).toBe(false);
  });

  it('heads-up: the button posts the small blind, acts first preflop and last postflop', () => {
    const order: [number, number][] = [];
    playHand({
      seats: seats([checkCall, 1000n], [checkCall, 1000n]),
      button: 1,
      smallBlind: 5n,
      bigBlind: 10n,
      deck: deck(''),
      rng: seededRng(1),
      onAction: (seat, street) => order.push([street, seat]),
    });
    expect(order.filter(([st]) => st === Street.Preflop).map(([, s]) => s)).toEqual([1, 0]);
    expect(order.filter(([st]) => st === Street.Flop).map(([, s]) => s)).toEqual([0, 1]);
  });

  it('a short all-in raise does not reopen the raising (§7.3)', () => {
    // Three-handed, button 0: seat 0 acts first and raises to 30; seat 1 (small blind, 35 chips)
    // shoves 35 in all, short of a full raise; seat 2 (big blind) calls; back to seat 0, who may
    // only call or fold.
    const seen: boolean[] = [];
    const watcher: Strategy = (s) => {
      seen.push(!s.state.me.acted || s.state.currentBet - s.state.me.level >= s.state.raiseIncrement);
      return seen.length === 1 ? { intent: { kind: 'raise', to: 30n, allowAllIn: false }, why: 'open' } : { intent: { kind: 'checkCall' }, why: 'call' };
    };
    const r = playHand({
      seats: seats([watcher, 1000n], [allIn, 35n], [checkCall, 1000n]),
      button: 0,
      smallBlind: 5n,
      bigBlind: 10n,
      deck: deck(''),
      rng: seededRng(1),
    });
    expect(r.delta.reduce((a, b) => a + b, 0n)).toBe(0n);
    // Seat 0 decided twice preflop: the open (raising open), then facing the short all-in (closed).
    expect(seen[0]).toBe(true);
    expect(seen[1]).toBe(false);
  });

  it('chips are conserved in random games of 2..9 players with every strategy', () => {
    const names = Object.keys(STRATEGY) as (keyof typeof STRATEGY)[];
    const r = seededRng(3);
    for (let i = 0; i < 300; i++) {
      const n = 2 + (i % 8);
      const lineup = Array.from({ length: n }, (_, k) => STRATEGY[names[(i + k) % names.length]!]);
      const d = Array.from({ length: 52 }, (_, k) => k + 1).sort(() => r() - 0.5);
      const res = playHand({ seats: lineup.map((strategy) => ({ strategy, stack: 200n + BigInt(Math.floor(r() * 3000)) })), button: i % n, smallBlind: 10n, bigBlind: 20n, deck: d, rng: r });
      expect(res.delta.reduce((a, b) => a + b, 0n)).toBe(0n);
    }
  });
});

describe('runMatch', () => {
  it('duplicate heads-up: the medium strategies beat the random and calling-station bots', () => {
    for (const good of ['medium-tight', 'medium-loose'] as const) {
      for (const weak of ['sim-random', 'sim-station'] as const) {
        const m = runMatch({ players: [good, weak], deals: 150, seed: 7 });
        const row = (x: string) => m.rows.find((r) => r.strategy === x)!;
        expect(row(good).net + row(weak).net).toBe(0n);
        expect(row(good).bbPer100).toBeGreaterThan(0);
      }
    }
  });
});
