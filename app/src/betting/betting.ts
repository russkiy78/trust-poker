// SPDX-License-Identifier: MIT OR Apache-2.0
// Betting UI logic, PROTOCOL.md §7. Pure functions over the values the contract exposes in
// `handView()` (currentBet, raiseIncrement, pot, the player's streetAmount and raiseOpen) and the
// seat stack from `tableView()`. The contract stays the judge: these functions only decide what
// the action bar offers, so that every offered action is one the contract accepts.
import { parseDollars } from '@trust-poker/core';
import { Action, Street } from '../model/types';

export interface BettingContext {
  street: Street;
  /** Amount every active player must match (§7.1). Preflop it starts at BB. */
  currentBet: bigint;
  /** Size of the last full raise; starts at BB on every street (§7.1). */
  raiseIncrement: bigint;
  bigBlind: bigint;
  /** Slider granularity (chip unit); the small blind by default. */
  step: bigint;
  /** `HandView.pot`: all contributions so far, current street included. */
  pot: bigint;
  /** The acting player's chips in this round (`streetAmount`). */
  streetAmount: bigint;
  /** The acting player's stack behind (`SeatView.stack`). */
  stack: bigint;
  /** `HandPlayerView.raiseOpen` (§7.3); the contract does not consider the stack here. */
  raiseOpen: boolean;
  /** Another non-folded player who is not all-in could still respond to a raise. */
  opponentsCanAct: boolean;
}

export interface CallOption {
  /** Chips paid by the call: min(currentBet − streetAmount, stack). */
  amount: bigint;
  /** The call puts the player all-in (a short call when amount < currentBet − streetAmount). */
  allIn: boolean;
}

export interface RaiseRange {
  /** Smallest legal `raiseTo` total. */
  min: bigint;
  /** Largest legal `raiseTo` total: everything (streetAmount + stack). */
  max: bigint;
  /** No bet in this round yet (postflop): the action is a bet, not a raise. */
  isBet: boolean;
  /** Only an all-in for less than a full raise is possible (§7.3): min = max. */
  shortAllInOnly: boolean;
}

export interface LegalActions {
  check: boolean;
  call: CallOption | null;
  raise: RaiseRange | null;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * §7.2, §7.3: what the player to act may do. Fold is always legal for the contract and not listed;
 * the action bar offers it only when checking is not free (`toAct`).
 */
export function legalActions(c: BettingContext): LegalActions {
  const toCall = c.currentBet > c.streetAmount ? c.currentBet - c.streetAmount : 0n;
  const check = toCall === 0n;
  const call: CallOption | null = toCall > 0n && c.stack > 0n ? { amount: min(toCall, c.stack), allIn: c.stack <= toCall } : null;

  let raise: RaiseRange | null = null;
  const all = c.streetAmount + c.stack;
  // raiseTo(total): raising open, total > currentBet, total − streetAmount ≤ stack.
  // UI rule on top of §7: no raise when nobody could respond (every opponent folded or all-in).
  if (c.raiseOpen && c.opponentsCanAct && all > c.currentBet) {
    // A full raise adds at least raiseIncrement (§7.3). Postflop the first bet is a raiseTo from
    // currentBet = 0 and raiseIncrement = BB, so its minimum is BB (§7.2).
    const fullMin = c.currentBet + (c.raiseIncrement > 0n ? c.raiseIncrement : c.bigBlind);
    if (all < fullMin) raise = { min: all, max: all, isBet: c.currentBet === 0n, shortAllInOnly: true };
    else raise = { min: fullMin, max: all, isBet: c.currentBet === 0n, shortAllInOnly: false };
  }
  return { check, call, raise };
}

/**
 * Size buttons of the raise row (CLIENT.md §4: the standard set of online tables).
 * Preflop before any raise: multiples of the big blind (`bb25` = 2.5 BB, `bb3`, `bb4`); preflop
 * after a raise: multiples of the bet to match (`x25` = 2.5×, `x3`); postflop: fractions of the pot
 * (`third`, `half`, `threeQuarters`). Then `pot` and `allIn` on every street.
 */
export type PresetKey = 'bb25' | 'bb3' | 'bb4' | 'x25' | 'x3' | 'third' | 'half' | 'threeQuarters' | 'pot' | 'allIn';

export interface Preset {
  key: PresetKey;
  /** `raiseTo` total, clamped to the legal range. */
  total: bigint;
  /**
   * The unclamped size was outside the legal range: below the minimum raise, or above the stack
   * (then the All-in button already offers it). The action bar shows such a button disabled.
   */
  clamped: boolean;
}

/** The preset keys for the situation, left to right. */
export function presetKeys(c: BettingContext): PresetKey[] {
  if (c.street !== Street.Preflop) return ['third', 'half', 'threeQuarters', 'pot', 'allIn'];
  if (c.currentBet <= c.bigBlind) return ['bb25', 'bb3', 'bb4', 'pot', 'allIn'];
  return ['x25', 'x3', 'pot', 'allIn'];
}

/**
 * Presets of the raise row. A pot-sized raise first calls, then raises by the pot after the call:
 * raiseTo = currentBet + (pot + toCall); the pot fractions raise by that fraction of it (a bet when
 * nobody bet yet: the fraction of the pot). BB presets are raise-to totals (3 BB = raise to 3 BB),
 * × presets multiply the bet to match. Every preset is clamped to [min, max].
 */
export function presets(c: BettingContext, range: RaiseRange): Preset[] {
  const toCall = c.currentBet > c.streetAmount ? c.currentBet - c.streetAmount : 0n;
  const potAfterCall = c.pot + toCall;
  const byPot = (num: bigint, den: bigint) => c.currentBet + (potAfterCall * num) / den;
  const value = (key: PresetKey): bigint => {
    switch (key) {
      case 'bb25':
        return (c.bigBlind * 5n) / 2n;
      case 'bb3':
        return c.bigBlind * 3n;
      case 'bb4':
        return c.bigBlind * 4n;
      case 'x25':
        return (c.currentBet * 5n) / 2n;
      case 'x3':
        return c.currentBet * 3n;
      case 'third':
        return byPot(1n, 3n);
      case 'half':
        return byPot(1n, 2n);
      case 'threeQuarters':
        return byPot(3n, 4n);
      case 'pot':
        return byPot(1n, 1n);
      case 'allIn':
        return range.max;
    }
  };
  return presetKeys(c).map((key) => {
    const v = value(key);
    const total = clampRaise(v, range);
    return { key, total, clamped: total !== v };
  });
}

export function clampRaise(total: bigint, range: RaiseRange): bigint {
  return total < range.min ? range.min : total > range.max ? range.max : total;
}

/** Number of slider positions (the slider is linear in chips between min and max). */
export const SLIDER_STEPS = 1000;

/** Slider position 0..SLIDER_STEPS → raiseTo total, snapped to `step`; the ends are exact. */
export function sliderToAmount(pos: number, range: RaiseRange, step: bigint): bigint {
  if (range.max <= range.min) return range.max;
  const p = Math.max(0, Math.min(SLIDER_STEPS, Math.round(pos)));
  if (p === 0) return range.min;
  if (p === SLIDER_STEPS) return range.max;
  const span = range.max - range.min;
  let v = range.min + (span * BigInt(p)) / BigInt(SLIDER_STEPS);
  if (step > 1n) v = ((v + step / 2n) / step) * step;
  return clampRaise(v, range);
}

/** raiseTo total → nearest slider position. */
export function amountToSlider(total: bigint, range: RaiseRange): number {
  if (range.max <= range.min) return SLIDER_STEPS;
  const v = clampRaise(total, range) - range.min;
  return Number((v * BigInt(SLIDER_STEPS) + (range.max - range.min) / 2n) / (range.max - range.min));
}

/**
 * A typed amount in the unit the player chose: dollars (one chip is one cent: "12.50", "12,5",
 * "$1,250"), or big blinds when `bb` is given ("12.5" or "12,5" BB → chips, rounded to the nearest
 * chip), clamped.
 */
export function parseAmountIn(text: string, range: RaiseRange, bb: bigint | null): bigint | null {
  if (!bb) return parseAmount(text, range);
  const m = /^\s*(\d{1,12})(?:[.,](\d{1,4}))?\s*(?:bb)?\s*$/i.exec(text);
  if (!m) return null;
  const frac = (m[2] ?? '').padEnd(4, '0');
  const tenThousandths = BigInt(m[1]!) * 10_000n + BigInt(frac || '0');
  return clampRaise((tenThousandths * bb + 5_000n) / 10_000n, range);
}

/** A typed dollar amount → a clamped total in chips (cents); null if it is not an amount. */
export function parseAmount(text: string, range: RaiseRange): bigint | null {
  const v = parseDollars(text);
  return v === null ? null : clampRaise(v, range);
}

export type CheckCallLabel = { kind: 'check' } | { kind: 'call'; amount: bigint } | { kind: 'callAllIn'; amount: bigint };
export type RaiseLabel = { kind: 'bet' | 'raise' | 'allIn'; total: bigint };

export function checkCallLabel(legal: LegalActions): CheckCallLabel | null {
  if (legal.check) return { kind: 'check' };
  if (legal.call) return legal.call.allIn ? { kind: 'callAllIn', amount: legal.call.amount } : { kind: 'call', amount: legal.call.amount };
  return null;
}

export function raiseLabel(range: RaiseRange, total: bigint): RaiseLabel {
  const t = clampRaise(total, range);
  if (t === range.max) return { kind: 'allIn', total: t };
  return { kind: range.isBet ? 'bet' : 'raise', total: t };
}

/** A decision of the player, as sent to `act(tableId, action, raiseTo, release)`. */
export interface ActCall {
  action: Action;
  raiseTo: bigint;
}

export type Choice = 'fold' | 'checkCall' | 'raise' | 'allIn';

/**
 * Maps a UI choice to the contract call, or null if it is not legal now.
 * `fold` checks while checking is free (it never throws away a free hand); `allIn` raises to
 * everything if a raise is possible, otherwise calls all-in.
 */
export function toAct(choice: Choice, legal: LegalActions, raiseTo: bigint): ActCall | null {
  switch (choice) {
    case 'fold':
      // Folding is never offered while checking is free; F then checks (Check/Fold).
      return legal.check ? { action: Action.Check, raiseTo: 0n } : { action: Action.Fold, raiseTo: 0n };
    case 'checkCall':
      if (legal.check) return { action: Action.Check, raiseTo: 0n };
      if (legal.call) return { action: Action.Call, raiseTo: 0n };
      return null;
    case 'raise':
      return legal.raise ? { action: Action.RaiseTo, raiseTo: clampRaise(raiseTo, legal.raise) } : null;
    case 'allIn':
      if (legal.raise) return { action: Action.RaiseTo, raiseTo: legal.raise.max };
      if (legal.call?.allIn) return { action: Action.Call, raiseTo: 0n };
      return null;
  }
}

/** Keyboard shortcuts of the action bar (CLIENT.md §6): F fold (a check when free), C check/call, R raise, A all-in. */
export const SHORTCUTS: Record<Choice, string> = { fold: 'F', checkCall: 'C', raise: 'R', allIn: 'A' };

/** From the keyboard an all-in needs a second A within this time (one key press sent everything). */
export const ALL_IN_CONFIRM_MS = 2000;

/** Keyboard all-in: the first A arms it (the bar asks to press again), a second A in time sends. */
export function allInPress(armedAt: number | null, now: number): { send: boolean; armedAt: number | null } {
  if (armedAt !== null && now - armedAt <= ALL_IN_CONFIRM_MS) return { send: true, armedAt: null };
  return { send: false, armedAt: now };
}

/**
 * The element takes typed text, so a letter there is no shortcut. A ticked switch ("Sit out next
 * hand") or the raise slider keeps the focus after a click and takes no text.
 */
export function takesText(el: { tagName: string; type?: string; isContentEditable?: boolean } | null): boolean {
  if (!el) return false;
  if (el.tagName === 'INPUT') return !['checkbox', 'radio', 'range', 'button'].includes(el.type ?? 'text');
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || !!el.isContentEditable;
}

export function choiceForKey(key: string): Choice | null {
  const k = key.toUpperCase();
  for (const [choice, sk] of Object.entries(SHORTCUTS) as [Choice, string][]) if (sk === k) return choice;
  return null;
}
