// SPDX-License-Identifier: MIT OR Apache-2.0
// Table creation parameters: defaults and validation per PROTOCOL.md §4.1 and §4.4.
import { TableMode, ZERO_ADDRESS, type TableParams, type Timeouts } from './types';

export const TIMEOUT_RANGES: Record<keyof Timeouts, { def: number; min: number; max: number }> = {
  keyGen: { def: 60, min: 30, max: 300 },
  shuffleRound: { def: 120, min: 60, max: 600 },
  dealHole: { def: 60, min: 30, max: 300 },
  action: { def: 45, min: 15, max: 300 },
  reveal: { def: 60, min: 30, max: 300 },
};

export const UINT96_MAX = (1n << 96n) - 1n;

/** Form state of the create-table dialog (all amounts in chips). */
export interface TableForm {
  /** PROTOCOL §4.1: what a failure after the deal does (`Resilient` by default). */
  mode: TableMode;
  maxSeats: number;
  smallBlind: bigint;
  bigBlind: bigint;
  minBuyIn: bigint;
  maxBuyIn: bigint;
  bond: bigint;
  timeouts: Timeouts;
  penalties: { pre: bigint; deal: bigint; mid: bigint };
  strikeLimit: number;
  strikeDecayHands: number;
  /** Minutes in the form; seconds on-chain. */
  maxSitOutMinutes: number;
  /** PROTOCOL §4.1: optional, at most NAME_MAX_CHARS characters. */
  name: string;
  /** PROTOCOL §4.1: declared bots of each kind allowed (0 = none); sum ≤ maxSeats − 1. */
  maxMediumBots: number;
  maxStrongBots: number;
  /** PROTOCOL §4.1: the table chat is on (CLIENT §4.4). */
  chat: boolean;
  /**
   * PROTOCOL §4.1, §8.12: the share of the pot in percent (`DYNAMIC_PENALTIES`; 0 = off) a player
   * still in the pot answers for when it fails at a community card. Resilient tables of three or
   * more seats only, with a bond of at least a quarter of the maximum buy-in (`dynamicBondMin`).
   */
  dynamicPenalty: number;
}

/** PROTOCOL §4.1: the values of `dynamicPenalty` (0 = off). */
export const DYNAMIC_PENALTIES = [0, 50, 75, 100] as const;

/** PROTOCOL §4.1: the least bond of a table with dynamic penalties, ⌈maxBuyIn / 4⌉. */
export function dynamicBondMin(maxBuyIn: bigint): bigint {
  return (maxBuyIn + 3n) / 4n;
}

/** Dynamic penalties are possible: a resilient table of three or more seats (PROTOCOL §4.1). */
export function dynamicPenaltyAllowed(f: Pick<TableForm, 'mode' | 'maxSeats'>): boolean {
  return f.mode === TableMode.Resilient && f.maxSeats > 2;
}

/** PROTOCOL §4.1: a table name has at most 20 characters and 80 bytes. */
export const NAME_MAX_CHARS = 20;
export const NAME_MAX_BYTES = 80;

/** Characters as the core counts them in a name: bytes that are not UTF-8 continuation bytes. */
export function nameChars(name: string): number {
  let n = 0;
  for (const b of new TextEncoder().encode(name)) if ((b & 0xc0) !== 0x80) n++;
  return n;
}

/** PROTOCOL §4.1: the bot limits leave at least one seat for a person. */
export function botLimitsFit(maxSeats: number, medium: number, strong: number): boolean {
  const ok = (v: number) => Number.isInteger(v) && v >= 0 && v <= 255;
  return ok(medium) && ok(strong) && medium + strong <= maxSeats - 1;
}

/**
 * Defaults for given blinds: resilient (the protocol default), buy-in 40–200 BB, bond 10 BB,
 * penalties 1/2/5 BB (§4.1).
 */
export function defaultForm(bigBlind = 20n, maxSeats = 6): TableForm {
  return {
    mode: TableMode.Resilient,
    maxSeats,
    smallBlind: bigBlind / 2n > 0n ? bigBlind / 2n : 1n,
    bigBlind,
    minBuyIn: 40n * bigBlind,
    maxBuyIn: 200n * bigBlind,
    bond: 10n * bigBlind,
    timeouts: Object.fromEntries(Object.entries(TIMEOUT_RANGES).map(([k, v]) => [k, v.def])) as unknown as Timeouts,
    penalties: { pre: bigBlind, deal: 2n * bigBlind, mid: 5n * bigBlind },
    strikeLimit: 3,
    strikeDecayHands: 20,
    maxSitOutMinutes: 15,
    // CLIENT §4: no bots and no chat unless the creator turns them on.
    name: '',
    maxMediumBots: 0,
    maxStrongBots: 0,
    chat: false,
    dynamicPenalty: 0,
  };
}

export type FormErrors = Partial<
  Record<'blinds' | 'buyIn' | 'maxBuyIn' | 'bond' | 'penalties' | 'seats' | 'strikes' | 'sitOut' | 'name' | 'bots' | 'dynamicPenalty' | `timeout.${keyof Timeouts}`, string>
>;

/** Error codes (i18n keys are chosen by the dialog); empty object = valid. */
export function validateForm(f: TableForm): FormErrors {
  const e: FormErrors = {};
  if (!Number.isInteger(f.maxSeats) || f.maxSeats < 2 || f.maxSeats > 9) e.seats = 'range';
  if (!(f.smallBlind > 0n && f.smallBlind <= f.bigBlind)) e.blinds = 'blinds';
  if (!(f.bigBlind <= f.minBuyIn && f.minBuyIn <= f.maxBuyIn)) e.buyIn = 'buyin';
  if (f.maxBuyIn > UINT96_MAX) e.maxBuyIn = 'max';
  if (f.bond <= 0n || f.bond > UINT96_MAX) e.bond = 'positive';
  for (const [k, r] of Object.entries(TIMEOUT_RANGES) as [keyof Timeouts, (typeof TIMEOUT_RANGES)[keyof Timeouts]][]) {
    const v = f.timeouts[k];
    if (!Number.isInteger(v) || v < r.min || v > r.max) e[`timeout.${k}`] = 'range';
  }
  const p = f.penalties;
  if (!(p.pre > 0n && p.pre <= p.deal && p.pre <= p.mid)) e.penalties = 'penalty';
  if (!Number.isInteger(f.strikeLimit) || f.strikeLimit < 1 || f.strikeLimit > 255 || !Number.isInteger(f.strikeDecayHands) || f.strikeDecayHands < 1 || f.strikeDecayHands > 65535)
    e.strikes = 'positive';
  if (!Number.isInteger(f.maxSitOutMinutes) || f.maxSitOutMinutes < 1) e.sitOut = 'positive';
  if (nameChars(f.name) > NAME_MAX_CHARS || new TextEncoder().encode(f.name).length > NAME_MAX_BYTES) e.name = 'long';
  if (!botLimitsFit(f.maxSeats, f.maxMediumBots, f.maxStrongBots)) e.bots = 'seats';
  if (!(DYNAMIC_PENALTIES as readonly number[]).includes(f.dynamicPenalty)) e.dynamicPenalty = 'value';
  else if (f.dynamicPenalty !== 0 && !dynamicPenaltyAllowed(f)) e.dynamicPenalty = 'resilient';
  else if (f.dynamicPenalty !== 0 && !e.bond && f.bond < dynamicBondMin(f.maxBuyIn)) e.bond = 'dynamic';
  return e;
}

/** CLIENT §4 "Table rules": the app admits no bots at a private table, so both limits are 0 there. */
export const withoutBots = <T extends Pick<TableForm, 'maxMediumBots' | 'maxStrongBots'>>(x: T): T => ({ ...x, maxMediumBots: 0, maxStrongBots: 0 });

/** Contract parameters from a valid form. `inviteSigner` is set by the client for private tables. */
export function toParams(f: TableForm, inviteSigner = ZERO_ADDRESS): TableParams {
  return {
    // A two-seat table only ever deals strict hands (PROTOCOL §6.1); keep the stored mode honest.
    mode: f.maxSeats === 2 ? TableMode.Strict : f.mode,
    maxSeats: f.maxSeats,
    smallBlind: f.smallBlind,
    bigBlind: f.bigBlind,
    minBuyIn: f.minBuyIn,
    maxBuyIn: f.maxBuyIn,
    bond: f.bond,
    timeouts: { ...f.timeouts },
    penalties: { ...f.penalties },
    strikeLimit: f.strikeLimit,
    strikeDecayHands: f.strikeDecayHands,
    maxSitOutTime: f.maxSitOutMinutes * 60,
    inviteSigner,
    maxMediumBots: f.maxMediumBots,
    maxStrongBots: f.maxStrongBots,
    chat: f.chat,
    name: f.name,
    dynamicPenalty: dynamicPenaltyAllowed(f) ? f.dynamicPenalty : 0,
  };
}
