// SPDX-License-Identifier: MIT OR Apache-2.0
// Strategies: legal actions only (§7), and the behaviour the bots promise (simple: premium raises,
// trash folds except a free check, no all-in with a medium hand at a deep stack; calling station
// never folds or raises).
import { describe, expect, it } from 'vitest';
import { Action, Street, parseCard } from '@trust-poker/core';
import { isLegal, legalActions, type BetState } from './legal';
import { STRATEGIES, STRATEGY, callingStation, decide, random, simple, type Situation } from './strategy';
import { readHand } from './hands';
import type { Position, PositionLabel } from './position';

const POS: Position = { players: 2, behind: 1, afterPostflop: 0, isButton: true, isSB: true, isBB: false, label: 'BTN' };

const cards = (s: string) => s.split(' ').map(parseCard);

function sit(o: { hole: string; board?: string; street?: number; pot?: bigint; currentBet?: bigint; raiseIncrement?: bigint; me?: Partial<BetState['me']>; isBigBlind?: boolean; opponents?: number }): Situation {
  return {
    street: o.street ?? Street.Preflop,
    hole: cards(o.hole) as [number, number],
    board: o.board ? cards(o.board) : [],
    smallBlind: 5n,
    bigBlind: 10n,
    pot: o.pot ?? 15n,
    state: { currentBet: o.currentBet ?? 10n, raiseIncrement: o.raiseIncrement ?? 10n, me: { streetAmount: 5n, stack: 1000n, level: 0n, acted: false, ...o.me } },
    opponents: o.opponents ?? 1,
    isBigBlind: o.isBigBlind ?? false,
    position: o.isBigBlind ? { ...POS, isButton: false, isSB: false, isBB: true, label: 'BB', behind: 0, afterPostflop: 1 } : POS,
  };
}

function seq(...xs: number[]) {
  let i = 0;
  return () => xs[i++ % xs.length]!;
}

describe('simple strategy', () => {
  it('premium hands open-raise preflop and re-raise a raise', () => {
    const open = decide(simple, sit({ hole: 'As Ad' }), seq(0.5));
    expect(open.decision).toEqual({ action: Action.RaiseTo, raiseTo: 30n });
    const vsRaise = decide(simple, sit({ hole: 'Ks Kd', currentBet: 30n, raiseIncrement: 20n, pot: 45n, me: { streetAmount: 10n }, isBigBlind: true }), seq(0.5));
    expect(vsRaise.decision).toEqual({ action: Action.RaiseTo, raiseTo: 90n });
  });

  it('trash folds preflop, but checks for free in the big blind', () => {
    expect(decide(simple, sit({ hole: '7c 2d' }), seq(0.9)).decision).toEqual({ action: Action.Fold });
    expect(decide(simple, sit({ hole: '7c 2d', currentBet: 10n, me: { streetAmount: 10n }, isBigBlind: true }), seq(0.9)).decision).toEqual({ action: Action.Check });
  });

  it('speculative hands call cheaply and fold to a big raise', () => {
    expect(decide(simple, sit({ hole: '8h 7h' }), seq(0.9)).decision).toEqual({ action: Action.Call });
    expect(decide(simple, sit({ hole: '8h 7h', currentBet: 80n, raiseIncrement: 70n, pot: 90n, me: { streetAmount: 10n }, isBigBlind: true }), seq(0.9)).decision).toEqual({ action: Action.Fold });
  });

  it('postflop: strong hands bet ½–¾ pot, weak hands check/fold, medium calls a normal bet', () => {
    const flop = { street: Street.Flop, pot: 100n, currentBet: 0n, me: { streetAmount: 0n, stack: 900n } };
    const bet = decide(simple, sit({ hole: 'Ac Kd', board: 'Ks 7d 2h', ...flop }), seq(0.5)).decision;
    expect(bet.action).toBe(Action.RaiseTo);
    expect(bet.raiseTo!).toBeGreaterThanOrEqual(50n);
    expect(bet.raiseTo!).toBeLessThanOrEqual(75n);
    expect(decide(simple, sit({ hole: '4c 3d', board: 'Ks Qd 9h', ...flop }), seq(0.5)).decision).toEqual({ action: Action.Check });
    const facing = { street: Street.Flop, pot: 160n, currentBet: 60n, raiseIncrement: 60n, me: { streetAmount: 0n, stack: 900n } };
    expect(decide(simple, sit({ hole: '4c 3d', board: 'Ks Qd 9h', ...facing }), seq(0.5)).decision).toEqual({ action: Action.Fold });
    expect(decide(simple, sit({ hole: 'Kc 9d', board: 'Ks 7d 2h', ...facing }), seq(0.5)).decision).toEqual({ action: Action.Call });
  });

  it('never shoves with a medium hand at a deep stack, even facing a big bet', () => {
    for (let i = 0; i < 200; i++) {
      const s = sit({ hole: 'Kc 9d', board: 'Ks 7d 2h', street: Street.Flop, pot: 300n, currentBet: 200n, raiseIncrement: 200n, me: { streetAmount: 0n, stack: 2000n } });
      const d = decide(simple, s, Math.random).decision;
      expect(d.action === Action.RaiseTo && d.raiseTo === legalActions(s.state).maxRaiseTo).toBe(false);
    }
  });

  it('may shove with a monster', () => {
    const s = sit({ hole: '8c 8d', board: '8s Kd 2h', street: Street.Flop, pot: 600n, currentBet: 300n, raiseIncrement: 300n, me: { streetAmount: 0n, stack: 500n } });
    const d = decide(simple, s, seq(0.9)).decision;
    expect(d).toEqual({ action: Action.RaiseTo, raiseTo: 500n });
    expect(readHand(s.hole, s.board).strength).toBe('monster');
  });
});

describe('calling station and random', () => {
  it('calling station checks or calls, never folds or raises', () => {
    expect(decide(callingStation, sit({ hole: '7c 2d' }), Math.random).decision).toEqual({ action: Action.Call });
    expect(decide(callingStation, sit({ hole: 'As Ad', currentBet: 10n, me: { streetAmount: 10n } }), Math.random).decision).toEqual({ action: Action.Check });
  });

  it('random picks several kinds of actions', () => {
    const kinds = new Set<number>();
    for (let i = 0; i < 300; i++) kinds.add(decide(random, sit({ hole: '7c 2d' }), Math.random).decision.action);
    expect(kinds).toEqual(new Set([Action.Fold, Action.Call, Action.RaiseTo]));
  });
});

function randomPosition(r: () => number): Position {
  const players = 2 + Math.floor(r() * 8);
  const labels: PositionLabel[] = players === 2 ? ['BTN', 'BB'] : ['BTN', 'SB', 'BB', 'CO', 'HJ', 'LJ', 'EP'];
  const label = labels[Math.floor(r() * labels.length)]!;
  return { players, behind: Math.floor(r() * players), afterPostflop: Math.floor(r() * players), isButton: label === 'BTN', isSB: label === 'SB' || (players === 2 && label === 'BTN'), isBB: label === 'BB', label };
}

describe('every strategy is legal in random situations (§7)', () => {
  it.each(STRATEGIES)('%s', (name) => {
    let seed = 11;
    const r = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    const deck = Array.from({ length: 52 }, (_, i) => i + 1);
    for (let i = 0; i < 3000; i++) {
      const shuffled = [...deck].sort(() => r() - 0.5);
      const street = Math.floor(r() * 4);
      const boardN = [0, 3, 4, 5][street]!;
      const currentBet = street === 0 ? 10n + BigInt(Math.floor(r() * 300)) : r() < 0.5 ? 0n : BigInt(10 + Math.floor(r() * 500));
      const streetAmount = currentBet === 0n ? 0n : BigInt(Math.floor(r() * Number(currentBet)));
      const s: Situation = {
        street,
        hole: [shuffled[0]!, shuffled[1]!],
        board: shuffled.slice(2, 2 + boardN),
        smallBlind: 5n,
        bigBlind: 10n,
        pot: currentBet * 2n + BigInt(Math.floor(r() * 1000)) + 15n,
        state: { currentBet, raiseIncrement: 10n + BigInt(Math.floor(r() * 200)), me: { streetAmount, stack: 1n + BigInt(Math.floor(r() * 3000)), level: streetAmount, acted: r() < 0.5 } },
        opponents: 1 + Math.floor(r() * 4),
        isBigBlind: r() < 0.3,
        position: randomPosition(r),
      };
      const d = decide(STRATEGY[name], s, r).decision;
      expect(isLegal(d, s.state)).toBe(true);
    }
  });
});
