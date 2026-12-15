// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { Action, Street } from '../model/types';
import { legalActions, type BettingContext } from './betting';
import { preFire, preHolds, preOptions, togglePre, type Turn, type Waiting } from './preAction';

const turn = (over: Partial<Turn> = {}): Turn => ({ tableId: 7n, handId: 3n, street: Street.Flop, currentBet: 0n, ...over });
const waiting = (over: Partial<Waiting> = {}): Waiting => ({ ...turn(), toCall: 0n, callAllIn: false, ...over });

/** The legal actions of the turn when it comes: flop, stack 1000, `currentBet` to match. */
function legalAt(currentBet: bigint, stack = 1000n) {
  const c: BettingContext = {
    street: Street.Flop,
    currentBet,
    raiseIncrement: 10n,
    bigBlind: 10n,
    step: 5n,
    pot: 60n,
    streetAmount: 0n,
    stack,
    raiseOpen: true,
    opponentsCanAct: true,
  };
  return legalActions(c);
}

const CHECK = { action: Action.Check, raiseTo: 0n };
const CALL = { action: Action.Call, raiseTo: 0n };
const FOLD = { action: Action.Fold, raiseTo: 0n };

describe('pre-action boxes (CLIENT §4)', () => {
  it('checking is free: Check/Fold, Check, Call any', () => {
    expect(preOptions(waiting()).map((o) => o.label)).toEqual(['checkFold', 'check', 'callAny']);
  });

  it('facing a bet: Fold, Call X, Call any', () => {
    const o = preOptions(waiting({ currentBet: 40n, toCall: 40n }));
    expect(o.map((x) => x.label)).toEqual(['fold', 'call', 'callAny']);
    expect(o[1]!.amount).toBe(40n);
  });

  it('a call for the whole stack reads "Call all-in X"', () => {
    const o = preOptions(waiting({ currentBet: 500n, toCall: 300n, callAllIn: true }));
    expect(o[1]).toEqual({ kind: 'checkCall', label: 'callAllIn', amount: 300n });
  });

  it('one box at a time; clicking the ticked box unticks it', () => {
    const a = togglePre(null, 'checkFold', turn());
    expect(a?.kind).toBe('checkFold');
    const b = togglePre(a, 'callAny', turn());
    expect(b?.kind).toBe('callAny');
    expect(togglePre(b, 'callAny', turn())).toBeNull();
  });

  it('a tick left from an earlier round is replaced, not unticked', () => {
    const old = togglePre(null, 'callAny', turn({ street: Street.Preflop }))!;
    expect(togglePre(old, 'callAny', turn())).toMatchObject({ kind: 'callAny', street: Street.Flop });
  });
});

describe('a tick holds for its betting round only', () => {
  it('cleared by the next street, the next hand or another table', () => {
    for (const kind of ['checkFold', 'checkCall', 'callAny'] as const) {
      const pre = togglePre(null, kind, turn())!;
      expect(preHolds(pre, turn())).toBe(true);
      expect(preHolds(pre, turn({ street: Street.Turn }))).toBe(false);
      expect(preHolds(pre, turn({ handId: 4n }))).toBe(false);
      expect(preHolds(pre, turn({ tableId: 8n }))).toBe(false);
    }
  });

  it('Check is cancelled by a bet, Call X by a raise', () => {
    const check = togglePre(null, 'checkCall', turn())!;
    expect(preHolds(check, turn({ currentBet: 40n }))).toBe(false);
    const call = togglePre(null, 'checkCall', turn({ currentBet: 40n }))!;
    expect(preHolds(call, turn({ currentBet: 40n }))).toBe(true);
    expect(preHolds(call, turn({ currentBet: 120n }))).toBe(false);
  });

  it('Check/Fold and Call any survive bets and raises', () => {
    for (const kind of ['checkFold', 'callAny'] as const) expect(preHolds(togglePre(null, kind, turn())!, turn({ currentBet: 120n }))).toBe(true);
  });
});

describe('what a tick plays on the turn', () => {
  it('Check/Fold checks when nobody bet, folds to a bet', () => {
    const pre = togglePre(null, 'checkFold', turn())!;
    expect(preFire(pre, turn(), legalAt(0n))).toEqual(CHECK);
    expect(preFire(pre, turn({ currentBet: 40n }), legalAt(40n))).toEqual(FOLD);
  });

  it('Fold (ticked facing a bet) never folds when checking is free', () => {
    const pre = togglePre(null, 'checkFold', turn({ currentBet: 40n }))!;
    expect(preFire(pre, turn({ currentBet: 40n }), legalAt(40n))).toEqual(FOLD);
    expect(preFire(pre, turn({ currentBet: 40n }), { ...legalAt(40n), check: true })).toEqual(CHECK);
  });

  it('Check checks; Call X calls the bet it was ticked for, nothing after a raise', () => {
    expect(preFire(togglePre(null, 'checkCall', turn())!, turn(), legalAt(0n))).toEqual(CHECK);
    expect(preFire(togglePre(null, 'checkCall', turn())!, turn({ currentBet: 40n }), legalAt(40n))).toBeNull();
    const call = togglePre(null, 'checkCall', turn({ currentBet: 40n }))!;
    expect(preFire(call, turn({ currentBet: 40n }), legalAt(40n))).toEqual(CALL);
    expect(preFire(call, turn({ currentBet: 120n }), legalAt(120n))).toBeNull();
  });

  it('Call any checks, calls a raise, calls an all-in for the rest of the stack', () => {
    const pre = togglePre(null, 'callAny', turn())!;
    expect(preFire(pre, turn(), legalAt(0n))).toEqual(CHECK);
    expect(preFire(pre, turn({ currentBet: 120n }), legalAt(120n))).toEqual(CALL);
    const short = legalAt(5000n, 300n);
    expect(short.call).toEqual({ amount: 300n, allIn: true });
    expect(preFire(pre, turn({ currentBet: 5000n }), short)).toEqual(CALL);
  });

  it('never plays in another round', () => {
    const pre = togglePre(null, 'callAny', turn())!;
    expect(preFire(pre, turn({ street: Street.Turn }), legalAt(0n))).toBeNull();
    expect(preFire(pre, turn({ handId: 4n }), legalAt(0n))).toBeNull();
  });
});
