// SPDX-License-Identifier: MIT OR Apache-2.0
// §7 legality: legalActions / isLegal / legalize against PROTOCOL §7.2–§7.3 examples.
import { describe, expect, it } from 'vitest';
import { Action } from '@trust-poker/core';
import { isLegal, legalActions, legalize, raiseOpen, type BetState } from './legal';

const st = (o: { currentBet?: bigint; raiseIncrement?: bigint; me?: Partial<BetState['me']> } = {}): BetState => ({
  currentBet: o.currentBet ?? 10n,
  raiseIncrement: o.raiseIncrement ?? 10n,
  me: { streetAmount: 0n, stack: 1000n, level: 0n, acted: false, ...o.me },
});

describe('PROTOCOL §7 legal actions', () => {
  it('preflop: BB 10, first to act may call 10 or raise to at least 20 (full raise = BB)', () => {
    const l = legalActions(st({ me: { streetAmount: 5n } })); // small blind
    expect(l).toMatchObject({ toCall: 5n, canCheck: false, canCall: true, callAmount: 5n, canRaise: true, minRaiseTo: 20n, maxRaiseTo: 1005n });
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 19n }, st({ me: { streetAmount: 5n } }))).toBe(false);
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 20n }, st({ me: { streetAmount: 5n } }))).toBe(true);
    expect(isLegal({ action: Action.Check }, st({ me: { streetAmount: 5n } }))).toBe(false);
  });

  it('postflop: the first bet is a raiseTo from 0 with minimum BB', () => {
    const s = st({ currentBet: 0n, raiseIncrement: 10n });
    const l = legalActions(s);
    expect(l).toMatchObject({ canCheck: true, canCall: false, minRaiseTo: 10n });
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 9n }, s)).toBe(false);
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 10n }, s)).toBe(true);
    expect(isLegal({ action: Action.Call }, s)).toBe(false);
  });

  it('a re-raise must add at least the last full raise (raiseIncrement)', () => {
    // BB 10, raise to 40 (increment 30): the next raise must reach 70.
    const s = st({ currentBet: 40n, raiseIncrement: 30n, me: { streetAmount: 10n } });
    expect(legalActions(s).minRaiseTo).toBe(70n);
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 69n }, s)).toBe(false);
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 70n }, s)).toBe(true);
  });

  it('a short stack may raise less than a full raise only all-in', () => {
    const s = st({ currentBet: 40n, raiseIncrement: 30n, me: { streetAmount: 10n, stack: 50n } }); // all-in total 60 < 70
    const l = legalActions(s);
    expect(l).toMatchObject({ canRaise: true, minRaiseTo: 60n, maxRaiseTo: 60n });
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 60n }, s)).toBe(true);
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 55n }, s)).toBe(false);
  });

  it('a stack that cannot exceed currentBet can only call (all-in) or fold', () => {
    const s = st({ currentBet: 100n, me: { stack: 60n } });
    const l = legalActions(s);
    expect(l).toMatchObject({ canRaise: false, callAmount: 60n });
    expect(legalize({ kind: 'raise', to: 500n, allowAllIn: true }, s)).toEqual({ action: Action.Call });
  });

  it('raising is closed after an incomplete all-in raise for a player who already acted (§7.3)', () => {
    // We bet 100 (level 100), an all-in raises to 150 (< increment 100): we may only call or fold.
    const s = st({ currentBet: 150n, raiseIncrement: 100n, me: { streetAmount: 100n, level: 100n, acted: true } });
    expect(raiseOpen(s)).toBe(false);
    expect(legalActions(s).canRaise).toBe(false);
    expect(isLegal({ action: Action.RaiseTo, raiseTo: 400n }, s)).toBe(false);
    expect(legalize({ kind: 'raise', to: 400n, allowAllIn: true }, s)).toEqual({ action: Action.Call });
    // A full raise behind us re-opens it.
    expect(raiseOpen(st({ currentBet: 200n, raiseIncrement: 100n, me: { streetAmount: 100n, level: 100n, acted: true } }))).toBe(true);
  });

  it('legalize never folds when checking is free and never shoves unless allowed', () => {
    const free = st({ currentBet: 10n, me: { streetAmount: 10n } }); // big blind, limped pot
    expect(legalize({ kind: 'fold' }, free)).toEqual({ action: Action.Check });
    expect(legalize({ kind: 'checkFold' }, free)).toEqual({ action: Action.Check });
    const s = st({ currentBet: 0n, me: { stack: 100n } });
    expect(legalize({ kind: 'raise', to: 500n, allowAllIn: false }, s)).toEqual({ action: Action.Check });
    expect(legalize({ kind: 'raise', to: 500n, allowAllIn: true }, s)).toEqual({ action: Action.RaiseTo, raiseTo: 100n });
    expect(legalize({ kind: 'raise', to: 3n, allowAllIn: false }, s)).toEqual({ action: Action.RaiseTo, raiseTo: 10n });
  });

  it('random states: legalize always yields an action isLegal accepts', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return BigInt(seed % n);
    };
    const kinds = ['fold', 'checkFold', 'checkCall', 'raise', 'allIn'] as const;
    for (let i = 0; i < 5000; i++) {
      const currentBet = rnd(5) === 0n ? 0n : 10n + rnd(500);
      const streetAmount = currentBet === 0n ? 0n : rnd(Number(currentBet) + 1);
      const s = st({
        currentBet,
        raiseIncrement: 10n + rnd(300),
        me: { streetAmount, stack: 1n + rnd(2000), level: streetAmount, acted: rnd(2) === 0n },
      });
      const k = kinds[Number(rnd(kinds.length))]!;
      const intent = k === 'raise' ? { kind: k, to: rnd(3000), allowAllIn: rnd(2) === 0n } : { kind: k };
      const d = legalize(intent as never, s);
      expect(isLegal(d, s), JSON.stringify({ s, intent, d }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).toBe(true);
    }
  });
});
