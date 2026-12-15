// SPDX-License-Identifier: MIT OR Apache-2.0
// The equity-based profiles: tight opens fewer hands, later positions open more, strong hands
// re-raise and bet for value, weak hands fold to big bets, the middle profile bluffs more than the
// tight one, and both stay legal (§7) and reproducible with a seed.
import { describe, expect, it } from 'vitest';
import { Action, Street, parseCard } from '@trust-poker/core';
import { isLegal, type BetState } from './legal';
import { decide, type Situation } from './strategy';
import { MIDDLE, TIGHT, aggro, middle, tight, valueThreshold } from './profiles';
import { seededRng } from './random';
import type { Position, PositionLabel } from './position';

const cards = (s: string) => (s ? s.split(' ').map(parseCard) : []);
const behindOf: Record<PositionLabel, number> = { EP: 5, LJ: 5, HJ: 4, CO: 3, BTN: 2, SB: 1, BB: 0 };

function pos(label: PositionLabel, players = 6, behind?: number): Position {
  return { players, behind: behind ?? behindOf[label], afterPostflop: label === 'BTN' ? 0 : 3, isButton: label === 'BTN', isSB: label === 'SB', isBB: label === 'BB', label };
}

/** Blinds 5/10, stack 1000 behind. */
function sit(o: { hole: string; board?: string; street?: number; pot?: bigint; currentBet?: bigint; raiseIncrement?: bigint; me?: Partial<BetState['me']>; opponents?: number; label?: PositionLabel; players?: number; behind?: number }): Situation {
  const label = o.label ?? 'BTN';
  return {
    street: o.street ?? Street.Preflop,
    hole: cards(o.hole) as [number, number],
    board: cards(o.board ?? ''),
    smallBlind: 5n,
    bigBlind: 10n,
    pot: o.pot ?? 15n,
    state: { currentBet: o.currentBet ?? 10n, raiseIncrement: o.raiseIncrement ?? 10n, me: { streetAmount: 0n, stack: 1000n, level: 0n, acted: false, ...o.me } },
    opponents: o.opponents ?? 1,
    isBigBlind: label === 'BB',
    position: pos(label, o.players ?? 6, o.behind),
  };
}

const act = (strategy: typeof tight, s: Situation, seed = 1) => decide(strategy, s, seededRng(seed)).decision;
const opens = (strategy: typeof tight, hole: string, label: PositionLabel) => act(strategy, sit({ hole, label })).action === Action.RaiseTo;

describe('preflop', () => {
  it('opening ranges widen with position, tight narrower than middle', () => {
    expect(opens(tight, 'As Ad', 'EP')).toBe(true);
    expect(opens(tight, 'Ks Qd', 'EP')).toBe(false); // KQo: about the top 11 %
    expect(opens(tight, 'Ks Qd', 'BTN')).toBe(true);
    expect(opens(middle, 'Ks Qd', 'EP')).toBe(true);
    expect(opens(tight, '7c 2d', 'BTN')).toBe(false);
    // Over every starting hand: middle opens more than tight in every position, later more than earlier.
    const all: string[] = [];
    const R = '23456789TJQKA';
    for (let a = 0; a < 13; a++) for (let b = 0; b <= a; b++) all.push(`${R[a]}s ${R[b]}${a === b ? 'd' : 'c'}`, ...(a !== b ? [`${R[a]}s ${R[b]}s`] : []));
    const count = (st: typeof tight, l: PositionLabel) => all.filter((h) => opens(st, h, l)).length;
    expect(count(tight, 'EP')).toBeLessThan(count(tight, 'CO'));
    expect(count(tight, 'CO')).toBeLessThan(count(tight, 'BTN'));
    for (const l of ['EP', 'CO', 'BTN'] as const) expect(count(tight, l)).toBeLessThan(count(middle, l));
    for (const l of ['EP', 'CO', 'BTN'] as const) expect(count(middle, l)).toBeLessThan(count(aggro, l));
  });

  it('a raise to about 2.5 big blinds; over limpers bigger', () => {
    const d = act(tight, sit({ hole: 'As Ad', label: 'CO' }));
    expect(d.raiseTo! >= 20n && d.raiseTo! <= 30n).toBe(true);
    const iso = act(tight, sit({ hole: 'As Ad', label: 'CO', pot: 35n })); // two limpers
    expect(iso.raiseTo).toBe(50n);
  });

  it('facing a raise: re-raise the top, fold the middle, defend the big blind by pot odds', () => {
    const vsOpen = { currentBet: 30n, raiseIncrement: 20n, pot: 45n, label: 'CO' as const };
    expect(act(tight, sit({ hole: 'Ks Kd', ...vsOpen }))).toEqual({ action: Action.RaiseTo, raiseTo: 90n });
    expect(act(tight, sit({ hole: 'Jh 9h', ...vsOpen })).action).toBe(Action.Fold);
    // A min-raise into the big blind: getting 3.5 : 1, a decent hand calls.
    const bb = sit({ hole: 'Ks Td', currentBet: 20n, raiseIncrement: 10n, pot: 35n, label: 'BB', me: { streetAmount: 10n } });
    expect(act(tight, bb).action).toBe(Action.Call);
    expect(act(tight, sit({ hole: '7c 2d', currentBet: 30n, raiseIncrement: 20n, pot: 45n, label: 'BB', me: { streetAmount: 10n } })).action).toBe(Action.Fold);
    // Facing a four-bet: only the very top goes on.
    const vs4bet = { currentBet: 250n, raiseIncrement: 160n, pot: 350n, me: { streetAmount: 90n, acted: true, level: 90n } };
    expect(act(tight, sit({ hole: 'As Ad', ...vs4bet }))).toEqual({ action: Action.RaiseTo, raiseTo: 1090n });
    expect(act(tight, sit({ hole: 'Qs Js', ...vs4bet })).action).toBe(Action.Fold);
  });

  it('an opener facing a small re-raise goes by the price, not by the cold-call cap (live hand t#10 h#8)', () => {
    // medium-loose opened A2o on the button to 25 and folded to a re-raise to 45 with 41 % equity
    // where 24 % was needed: A2o is outside its 32 % cold-calling range, but it chose the hand.
    const reraised = sit({ hole: 'Ad 2s', label: 'BTN', currentBet: 45n, raiseIncrement: 20n, pot: 85n, me: { streetAmount: 25n, acted: true, level: 25n } });
    expect(act(middle, reraised).action).toBe(Action.Call);
    // Cold, facing a min-raise with limpers in (a good price), it still folds: outside the cap, and it says so.
    const cold = sit({ hole: 'Ad 2s', label: 'BTN', currentBet: 20n, raiseIncrement: 10n, pot: 80n });
    const d = decide(middle, cold, seededRng(1));
    expect(d.decision.action).toBe(Action.Fold);
    expect(d.why).toMatch(/outside the 32% calling range/);
  });

  it('a short stack shoves its best hands', () => {
    expect(act(tight, sit({ hole: 'Qs Qd', label: 'CO', me: { stack: 120n } }))).toEqual({ action: Action.RaiseTo, raiseTo: 120n });
  });
});

describe('postflop', () => {
  const flop = { street: Street.Flop, pot: 60n, currentBet: 0n, me: { streetAmount: 0n, stack: 970n } };

  it('bets a strong hand for value', () => {
    const d = act(tight, sit({ hole: '8c 8d', board: '8s Kd 2h', ...flop }));
    expect(d.action).toBe(Action.RaiseTo);
    expect(d.raiseTo! >= 25n && d.raiseTo! <= 55n).toBe(true);
  });

  it('calls with odds, folds without', () => {
    const small = { street: Street.Flop, pot: 80n, currentBet: 20n, raiseIncrement: 20n, me: { streetAmount: 0n, stack: 970n } };
    const big = { street: Street.Flop, pot: 160n, currentBet: 100n, raiseIncrement: 100n, me: { streetAmount: 0n, stack: 970n } };
    expect(act(middle, sit({ hole: 'Ah 5h', board: 'Kh 9h 2c', ...small })).action).not.toBe(Action.Fold); // nut flush draw, small bet
    expect(act(tight, sit({ hole: '4c 3d', board: 'Ks Qd 9h', ...big })).action).toBe(Action.Fold);
    expect(act(tight, sit({ hole: 'Kc Qc', board: 'Ks Qd 9h', ...big })).action).not.toBe(Action.Fold); // top two pair
  });

  it('never bluffs the river with a pair made with a hole card (live hand t#10 h#24)', () => {
    const river = { street: Street.River, pot: 100n, currentBet: 0n, me: { streetAmount: 0n, stack: 900n } };
    const bottomPair = sit({ hole: '2d 4s', board: '9h Ad 3h 6c 4d', ...river });
    for (let i = 1; i <= 200; i++) expect(act(aggro, bottomPair, i).action).toBe(Action.Check);
    // With nothing it still bluffs sometimes.
    const air = sit({ hole: '2d 7s', board: '9h Ad 3h Kc Jd', ...river });
    expect(Array.from({ length: 200 }, (_, i) => act(aggro, air, i + 1)).some((d) => d.action === Action.RaiseTo)).toBe(true);
  });

  it('with nothing, tight mostly checks; middle bluffs more often', () => {
    const air = sit({ hole: '4c 3d', board: 'Ks Qd 9h', ...flop });
    const bets = (st: typeof tight) => Array.from({ length: 300 }, (_, i) => act(st, air, i + 1)).filter((d) => d.action === Action.RaiseTo).length;
    const t = bets(tight);
    const m = bets(middle);
    expect(t).toBeLessThan(75);
    expect(m).toBeGreaterThan(t);
    expect(m).toBeGreaterThan(40);
    expect(bets(aggro)).toBeGreaterThan(m);
  });
});

describe('value threshold', () => {
  it('heads-up it is the profile value; multiway lower, never below 1.35 fair shares', () => {
    expect(valueThreshold(MIDDLE, 1)).toBe(MIDDLE.valueEq);
    expect(valueThreshold(TIGHT, 1)).toBe(TIGHT.valueEq);
    expect(valueThreshold(MIDDLE, 2)).toBeCloseTo(0.52, 6);
    expect(valueThreshold(MIDDLE, 5)).toBeCloseTo(0.34, 6);
    expect(valueThreshold(TIGHT, 8)).toBeCloseTo(0.22, 6);
    expect(valueThreshold({ ...MIDDLE, valueEq: 0.5 }, 8)).toBeCloseTo(1.35 / 9, 6);
  });
});

describe('legal and reproducible', () => {
  it('random situations give legal actions; the same seed gives the same decision', () => {
    const r = seededRng(5);
    const labels: PositionLabel[] = ['EP', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
    for (let i = 0; i < 1500; i++) {
      const deck = Array.from({ length: 52 }, (_, k) => k + 1).sort(() => r() - 0.5);
      const street = Math.floor(r() * 4);
      const currentBet = street === 0 ? 10n + BigInt(Math.floor(r() * 300)) : r() < 0.5 ? 0n : BigInt(10 + Math.floor(r() * 500));
      const streetAmount = currentBet === 0n ? 0n : BigInt(Math.floor(r() * Number(currentBet)));
      const s: Situation = {
        street,
        hole: [deck[0]!, deck[1]!],
        board: deck.slice(2, 2 + [0, 3, 4, 5][street]!),
        smallBlind: 5n,
        bigBlind: 10n,
        pot: currentBet * 2n + BigInt(Math.floor(r() * 1000)) + 15n,
        state: { currentBet, raiseIncrement: 10n + BigInt(Math.floor(r() * 200)), me: { streetAmount, stack: 1n + BigInt(Math.floor(r() * 3000)), level: streetAmount, acted: r() < 0.5 } },
        opponents: 1 + Math.floor(r() * 5),
        isBigBlind: false,
        position: pos(labels[Math.floor(r() * labels.length)]!, 2 + Math.floor(r() * 8)),
      };
      for (const st of [tight, middle, aggro]) {
        const d = decide(st, s, seededRng(i)).decision;
        expect(isLegal(d, s.state)).toBe(true);
        expect(decide(st, s, seededRng(i)).decision).toEqual(d);
      }
    }
  });
});
