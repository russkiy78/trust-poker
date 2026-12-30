// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { Action, Street } from '../model/types';
import {
  SLIDER_STEPS,
  amountToSlider,
  checkCallLabel,
  allInPress,
  ALL_IN_CONFIRM_MS,
  choiceForKey,
  clampRaise,
  legalActions,
  parseAmount,
  parseAmountIn,
  presets,
  raiseLabel,
  sliderToAmount,
  takesText,
  toAct,
  type BettingContext,
} from './betting';

/** Heads-up, SB 5 / BB 10, the button/SB to act preflop (posted 5, currentBet 10). */
function ctx(over: Partial<BettingContext> = {}): BettingContext {
  return {
    street: Street.Preflop,
    currentBet: 10n,
    raiseIncrement: 10n,
    bigBlind: 10n,
    step: 5n,
    pot: 15n,
    streetAmount: 5n,
    stack: 995n,
    raiseOpen: true,
    opponentsCanAct: true,
    ...over,
  };
}

describe('legalActions (PROTOCOL §7.2, §7.3)', () => {
  it('preflop SB facing the big blind: call the difference, min raise to 2 BB', () => {
    const l = legalActions(ctx());
    expect(l.check).toBe(false);
    expect(l.call).toEqual({ amount: 5n, allIn: false });
    expect(l.raise).toEqual({ min: 20n, max: 1000n, isBet: false, shortAllInOnly: false });
  });

  it('B1: big blind gets the option after limps: check, raise from currentBet + BB', () => {
    const l = legalActions(ctx({ streetAmount: 10n, pot: 20n, stack: 990n }));
    expect(l.check).toBe(true);
    expect(l.call).toBeNull();
    expect(l.raise?.min).toBe(20n);
  });

  it('postflop first bet: currentBet 0, minimum is BB, labelled as a bet', () => {
    const l = legalActions(ctx({ street: Street.Flop, currentBet: 0n, raiseIncrement: 10n, streetAmount: 0n, pot: 40n }));
    expect(l.check).toBe(true);
    expect(l.raise).toEqual({ min: 10n, max: 995n, isBet: true, shortAllInOnly: false });
  });

  it('min re-raise = currentBet + raiseIncrement (size of the last full raise)', () => {
    // Opponent bet 10, we raised to 40 (increment 30), opponent re-raises: we face currentBet 100, increment 60.
    const l = legalActions(ctx({ street: Street.Flop, currentBet: 100n, raiseIncrement: 60n, streetAmount: 40n, pot: 180n, stack: 500n }));
    expect(l.call).toEqual({ amount: 60n, allIn: false });
    expect(l.raise?.min).toBe(160n);
    expect(l.raise?.max).toBe(540n);
  });

  it('short call: stack below the amount to call is a call all-in, no raise', () => {
    const l = legalActions(ctx({ currentBet: 300n, raiseIncrement: 290n, streetAmount: 10n, stack: 120n }));
    expect(l.call).toEqual({ amount: 120n, allIn: true });
    expect(l.raise).toBeNull();
  });

  it('all-in for less than a full raise is the only raise (min = max)', () => {
    const l = legalActions(ctx({ currentBet: 100n, raiseIncrement: 90n, streetAmount: 0n, stack: 150n }));
    expect(l.raise).toEqual({ min: 150n, max: 150n, isBet: false, shortAllInOnly: true });
    expect(raiseLabel(l.raise!, 150n)).toEqual({ kind: 'allIn', total: 150n });
  });

  it('B3: raiseOpen = false after a short all-in: only call or fold', () => {
    const l = legalActions(ctx({ currentBet: 130n, raiseIncrement: 100n, streetAmount: 100n, stack: 900n, raiseOpen: false }));
    expect(l.call).toEqual({ amount: 30n, allIn: false });
    expect(l.raise).toBeNull();
  });

  it('no raise when every opponent is folded or all-in (UI rule): call only', () => {
    const l = legalActions(ctx({ currentBet: 400n, streetAmount: 0n, stack: 900n, opponentsCanAct: false }));
    expect(l.call).toEqual({ amount: 400n, allIn: false });
    expect(l.raise).toBeNull();
  });

  it('stack exactly equal to the call: call all-in, no raise', () => {
    const l = legalActions(ctx({ currentBet: 200n, streetAmount: 0n, stack: 200n }));
    expect(l.call).toEqual({ amount: 200n, allIn: true });
    expect(l.raise).toBeNull();
  });
});

describe('presets (CLIENT §4: standard size buttons by street)', () => {
  const keys = (c: BettingContext) => presets(c, legalActions(c).raise!).map((x) => [x.key, x.total, x.clamped]);

  it('preflop before a raise: 2.5, 3 and 4 BB, pot, all-in (raise-to totals)', () => {
    // SB heads-up: pot 15, toCall 5 → pot raise to 10 + 20 = 30.
    expect(keys(ctx())).toEqual([
      ['bb25', 25n, false],
      ['bb3', 30n, false],
      ['bb4', 40n, false],
      ['pot', 30n, false],
      ['allIn', 1000n, false],
    ]);
    // The big blind's option after limps (currentBet = BB) still counts as unraised.
    expect(keys(ctx({ streetAmount: 10n, pot: 30n })).map((x) => x[0])).toEqual(['bb25', 'bb3', 'bb4', 'pot', 'allIn']);
  });

  it('2.5 BB rounds down to a whole chip', () => {
    const c = ctx({ bigBlind: 5n, currentBet: 5n, raiseIncrement: 5n, step: 1n, streetAmount: 2n, pot: 7n });
    expect(presets(c, legalActions(c).raise!)[0]).toEqual({ key: 'bb25', total: 12n, clamped: false });
  });

  it('preflop after a raise: 2.5× and 3× the bet to match, pot, all-in', () => {
    // Open to 30 from the SB; the BB (10 in) faces 30: pot 40, toCall 20 → pot raise to 30 + 60 = 90.
    expect(keys(ctx({ currentBet: 30n, raiseIncrement: 20n, streetAmount: 10n, pot: 40n, stack: 990n }))).toEqual([
      ['x25', 75n, false],
      ['x3', 90n, false],
      ['pot', 90n, false],
      ['allIn', 1000n, false],
    ]);
  });

  it('postflop bet: a third, half, three quarters and the full pot', () => {
    const c = ctx({ street: Street.Flop, currentBet: 0n, streetAmount: 0n, pot: 120n, stack: 940n });
    expect(keys(c)).toEqual([
      ['third', 40n, false],
      ['half', 60n, false],
      ['threeQuarters', 90n, false],
      ['pot', 120n, false],
      ['allIn', 940n, false],
    ]);
  });

  it('presets are clamped to the stack and to the minimum raise and then marked', () => {
    const c = ctx({ street: Street.Turn, currentBet: 0n, streetAmount: 0n, pot: 900n, stack: 300n });
    expect(keys(c)).toEqual([
      ['third', 300n, false],
      ['half', 300n, true],
      ['threeQuarters', 300n, true],
      ['pot', 300n, true],
      ['allIn', 300n, false],
    ]);
    const small = ctx({ street: Street.Flop, currentBet: 0n, streetAmount: 0n, pot: 6n, bigBlind: 10n, raiseIncrement: 10n });
    expect(presets(small, legalActions(small).raise!)[1]).toEqual({ key: 'half', total: 10n, clamped: true });
  });

  it('pot raise facing a bet: call first, then raise by the pot', () => {
    // Pot 100 before the flop bet, opponent bets 50: pot 150, currentBet 50. Pot raise to 50 + 200 = 250.
    const c = ctx({ street: Street.Flop, currentBet: 50n, raiseIncrement: 50n, streetAmount: 0n, pot: 150n, stack: 1000n });
    const p = presets(c, legalActions(c).raise!);
    expect(p.find((x) => x.key === 'pot')?.total).toBe(250n);
    expect(p.find((x) => x.key === 'half')?.total).toBe(150n);
    expect(p.find((x) => x.key === 'threeQuarters')?.total).toBe(200n);
    // A third of 200 raises by 66 to 116, more than the minimum raise to 100.
    expect(p.find((x) => x.key === 'third')).toEqual({ key: 'third', total: 116n, clamped: false });
  });
});

describe('slider and typed amounts', () => {
  const range = { min: 20n, max: 1000n, isBet: false, shortAllInOnly: false };

  it('ends are exact and values snap to the step', () => {
    expect(sliderToAmount(0, range, 5n)).toBe(20n);
    expect(sliderToAmount(SLIDER_STEPS, range, 5n)).toBe(1000n);
    const mid = sliderToAmount(333, range, 5n);
    expect(mid % 5n).toBe(0n);
    expect(mid).toBeGreaterThan(20n);
    expect(mid).toBeLessThan(1000n);
  });

  it('is monotonic and round-trips approximately', () => {
    let prev = -1n;
    for (let p = 0; p <= SLIDER_STEPS; p += 50) {
      const v = sliderToAmount(p, range, 5n);
      expect(v >= prev).toBe(true);
      prev = v;
      expect(Math.abs(amountToSlider(v, range) - p)).toBeLessThanOrEqual(6);
    }
  });

  it('a single-value range (short all-in) maps everything to max', () => {
    const r = { min: 150n, max: 150n, isBet: false, shortAllInOnly: true };
    expect(sliderToAmount(0, r, 5n)).toBe(150n);
    expect(amountToSlider(150n, r)).toBe(SLIDER_STEPS);
  });

  it('typed amounts are dollars, parsed with separators and clamped', () => {
    expect(parseAmount('1,250', range)).toBe(1000n);
    expect(parseAmount('0.15', range)).toBe(20n); // 15 cents, clamped to the minimum
    expect(parseAmount('1,00', range)).toBe(100n); // $1.00 with a decimal comma
    expect(parseAmount('$2.5', range)).toBe(250n);
    expect(parseAmount('abc', range)).toBeNull();
    expect(clampRaise(500n, range)).toBe(500n);
  });

  it('in big-blind mode a typed amount is in BB (decimal point or comma) and becomes chips', () => {
    const r = { min: 40n, max: 2000n, isBet: false, shortAllInOnly: false };
    expect(parseAmountIn('12.5', r, 20n)).toBe(250n);
    expect(parseAmountIn('12,5', r, 20n)).toBe(250n);
    expect(parseAmountIn('3 BB', r, 20n)).toBe(60n);
    expect(parseAmountIn('0.5', r, 20n)).toBe(40n); // clamped to the minimum
    expect(parseAmountIn('500', r, 20n)).toBe(2000n); // clamped to the maximum
    expect(parseAmountIn('1.25', r, 30n)).toBe(40n); // 37.5 rounds to 38, then clamped up to 40
    expect(parseAmountIn('abc', r, 20n)).toBeNull();
    expect(parseAmountIn('12.50', r, null)).toBe(1250n); // dollar mode: cents
  });
});

describe('labels', () => {
  it('check / call / call all-in', () => {
    expect(checkCallLabel(legalActions(ctx({ streetAmount: 10n })))).toEqual({ kind: 'check' });
    expect(checkCallLabel(legalActions(ctx()))).toEqual({ kind: 'call', amount: 5n });
    expect(checkCallLabel(legalActions(ctx({ currentBet: 500n, stack: 100n })))).toEqual({ kind: 'callAllIn', amount: 100n });
  });

  it('bet / raise / all-in', () => {
    const flop = legalActions(ctx({ street: Street.Flop, currentBet: 0n, streetAmount: 0n })).raise!;
    expect(raiseLabel(flop, 30n)).toEqual({ kind: 'bet', total: 30n });
    const pre = legalActions(ctx()).raise!;
    expect(raiseLabel(pre, 60n)).toEqual({ kind: 'raise', total: 60n });
    expect(raiseLabel(pre, 5000n)).toEqual({ kind: 'allIn', total: 1000n });
  });
});

describe('toAct and shortcuts', () => {
  it('maps choices to contract calls', () => {
    const l = legalActions(ctx());
    expect(toAct('fold', l, 0n)).toEqual({ action: Action.Fold, raiseTo: 0n });
    expect(toAct('checkCall', l, 0n)).toEqual({ action: Action.Call, raiseTo: 0n });
    expect(toAct('raise', l, 7n)).toEqual({ action: Action.RaiseTo, raiseTo: 20n });
    expect(toAct('allIn', l, 0n)).toEqual({ action: Action.RaiseTo, raiseTo: 1000n });
    expect(toAct('checkCall', legalActions(ctx({ streetAmount: 10n })), 0n)).toEqual({ action: Action.Check, raiseTo: 0n });
  });

  // No fold while checking is free; the F key then checks (Check/Fold).
  it('fold checks while checking is free', () => {
    expect(toAct('fold', legalActions(ctx({ streetAmount: 10n })), 0n)).toEqual({ action: Action.Check, raiseTo: 0n });
    const flop = legalActions(ctx({ street: Street.Flop, currentBet: 0n, streetAmount: 0n, pot: 40n }));
    expect(toAct('fold', flop, 0n)).toEqual({ action: Action.Check, raiseTo: 0n });
    expect(toAct('fold', legalActions(ctx({ currentBet: 500n, stack: 100n })), 0n)).toEqual({ action: Action.Fold, raiseTo: 0n });
  });

  it('all-in falls back to a call when only a short call is possible; raise is unavailable', () => {
    const l = legalActions(ctx({ currentBet: 500n, stack: 100n }));
    expect(toAct('allIn', l, 0n)).toEqual({ action: Action.Call, raiseTo: 0n });
    expect(toAct('raise', l, 600n)).toBeNull();
  });

  it('F C R A', () => {
    expect(choiceForKey('f')).toBe('fold');
    expect(choiceForKey('C')).toBe('checkCall');
    expect(choiceForKey('r')).toBe('raise');
    expect(choiceForKey('a')).toBe('allIn');
    expect(choiceForKey('x')).toBeNull();
  });

  // After a click on "Sit out next hand" the switch kept the focus and the keys did nothing: the
  // player's turn ran out (browser test of a hand, scripts/e2e-money.mjs).
  it('the keys work while a switch or the slider has the focus, not while text is typed', () => {
    for (const type of ['checkbox', 'radio', 'range']) expect(takesText({ tagName: 'INPUT', type })).toBe(false);
    for (const type of ['text', 'password', 'number', undefined]) expect(takesText({ tagName: 'INPUT', type })).toBe(true);
    expect(takesText({ tagName: 'TEXTAREA' })).toBe(true);
    expect(takesText({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(takesText({ tagName: 'BUTTON' })).toBe(false);
    expect(takesText(null)).toBe(false);
  });

  // One A press sent an all-in at once; now the first arms, a second within 2 s sends.
  it('keyboard all-in needs a second A within ALL_IN_CONFIRM_MS', () => {
    const first = allInPress(null, 10_000);
    expect(first).toEqual({ send: false, armedAt: 10_000 });
    expect(allInPress(first.armedAt, 10_000 + ALL_IN_CONFIRM_MS)).toEqual({ send: true, armedAt: null });
    // Too late: the late press arms again instead of sending.
    expect(allInPress(first.armedAt, 10_000 + ALL_IN_CONFIRM_MS + 1)).toEqual({ send: false, armedAt: 10_000 + ALL_IN_CONFIRM_MS + 1 });
  });
});
