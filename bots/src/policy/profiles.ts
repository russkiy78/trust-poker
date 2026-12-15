// SPDX-License-Identifier: MIT OR Apache-2.0
// Equity-based strategies with a playing profile: `medium-tight` (tight-aggressive, few bluffs),
// `medium-loose` (wider ranges, more bluffs and semi-bluffs) and `medium-aggro` (loose-aggressive:
// the widest ranges, frequent light re-raises and bluffs). Both see only what a player sees (own hole
// cards, revealed board, bets, pot; PROTOCOL §6) and decide from:
//   preflop   the hand's percentile among all starting hands (./preflop.ts) against an opening range
//             per position (./position.ts); facing a raise: equity against the raiser's estimated
//             range versus the pot odds, value re-raises with the top of that range
//   postflop  Monte Carlo equity (./equity.ts) against the opponents' estimated ranges: value bets
//             and raises above a threshold, calls when equity beats the pot odds by a margin,
//             bluffs and semi-bluffs at the profile's frequencies.
// Opponent ranges are estimated from what the table shows: the size of the raise faced preflop, and
// the chips each remaining player has put in so far postflop (bigger pots, stronger ranges); on the
// board, players still in mostly hold hands that connect with it, a bettor more so. These
// estimates were tuned in duplicate tournaments (`node bots/cli.mjs sim`): with preflop ranges
// alone the equity was too optimistic and both profiles lost about 12 big blinds per 100 hands to
// `sim-simple` six-handed; with the board connection they break even there and win heads-up.
import { Street } from '@trust-poker/core';
import { legalActions, type Intent } from './legal';
import { equity, type Range } from './equity';
import { handPercentile } from './preflop';
import { readHand } from './hands';
import type { Rng } from './random';
import type { Situation, Strategy } from './strategy';

export interface Profile {
  /** Opening range (top fraction of starting hands) when nobody has entered the pot, by position. */
  open: { headsUp: number; SB: number; BTN: number; CO: number; HJ: number; LJ: number; EP: number };
  /** Raising over limpers: the opening range times this. */
  isolate: number;
  /** Limping behind limpers with pairs and suited hands in this top fraction (0 = never). */
  overlimp: number;
  /** Value re-raise: the top share of the raiser's estimated range. */
  reraiseShare: number;
  /** Re-raise as a bluff with suited aces and suited broadways from late position, per chance. */
  bluffReraise: number;
  /** Equity above the pot odds needed to call (preflop, postflop). */
  callMarginPre: number;
  callMarginPost: number;
  /** Never call a raise preflop with a hand outside this top fraction. */
  callCap: number;
  /** Postflop equity to bet for value heads-up (lower multiway, see valueThreshold), to raise, to commit. */
  valueEq: number;
  raiseEq: number;
  allInEq: number;
  /** Chance to bluff when checked to: heads-up per street, and multiway on the flop. */
  bluff: { flop: number; turn: number; river: number; multiway: number };
  /** Chance to bet a draw when checked to; to raise a bet with a draw heads-up on the flop. */
  semiBluff: number;
  bluffRaise: number;
  /** Open-shove range at 15 big blinds or less. */
  shortShove: number;
  /** Scales the opponents' estimated postflop ranges (below 1: assume stronger hands). */
  rangeScale: number;
  /**
   * How often an opponent still in the hand holds a hand that misses the board (./equity.ts
   * `airKeep`): when nobody bet on this street, and for the bettor when facing a bet.
   */
  airKeep: { checked: number; facingBet: number };
}

export const TIGHT: Profile = {
  open: { headsUp: 0.42, SB: 0.22, BTN: 0.26, CO: 0.19, HJ: 0.15, LJ: 0.12, EP: 0.09 },
  isolate: 0.6,
  overlimp: 0,
  reraiseShare: 0.2,
  bluffReraise: 0,
  callMarginPre: 0.08,
  callMarginPost: 0.07,
  callCap: 0.16,
  valueEq: 0.64,
  raiseEq: 0.8,
  allInEq: 0.88,
  bluff: { flop: 0.12, turn: 0.04, river: 0, multiway: 0 },
  semiBluff: 0.2,
  bluffRaise: 0,
  shortShove: 0.12,
  rangeScale: 0.7,
  airKeep: { checked: 0.35, facingBet: 0.15 },
};

export const MIDDLE: Profile = {
  open: { headsUp: 0.62, SB: 0.34, BTN: 0.42, CO: 0.29, HJ: 0.21, LJ: 0.17, EP: 0.13 },
  isolate: 0.7,
  overlimp: 0.3,
  reraiseShare: 0.28,
  bluffReraise: 0.25,
  callMarginPre: 0.03,
  callMarginPost: 0.03,
  callCap: 0.32,
  valueEq: 0.58,
  raiseEq: 0.74,
  allInEq: 0.85,
  bluff: { flop: 0.3, turn: 0.15, river: 0.08, multiway: 0.08 },
  semiBluff: 0.45,
  bluffRaise: 0.08,
  shortShove: 0.18,
  rangeScale: 0.7,
  airKeep: { checked: 0.35, facingBet: 0.15 },
};

/** Loose-aggressive: the widest ranges, frequent light re-raises, bluffs and semi-bluffs. */
export const AGGRO: Profile = {
  open: { headsUp: 0.75, SB: 0.45, BTN: 0.55, CO: 0.38, HJ: 0.27, LJ: 0.21, EP: 0.16 },
  isolate: 0.85,
  overlimp: 0.2,
  reraiseShare: 0.35,
  bluffReraise: 0.45,
  callMarginPre: 0.02,
  callMarginPost: 0.02,
  callCap: 0.35,
  valueEq: 0.55,
  raiseEq: 0.7,
  allInEq: 0.83,
  bluff: { flop: 0.45, turn: 0.25, river: 0.15, multiway: 0.12 },
  semiBluff: 0.6,
  bluffRaise: 0.15,
  shortShove: 0.22,
  rangeScale: 0.7,
  airKeep: { checked: 0.35, facingBet: 0.15 },
};

/** Monte Carlo samples per decision (about a millisecond each 1000 samples and opponent). */
const ITERS_PRE = 600;
const ITERS_POST = 900;

const bbs = (x: bigint, bb: bigint): number => Number(x) / Number(bb > 0n ? bb : 1n);
const between = (rng: Rng, a: number, b: number) => a + (b - a) * rng();
const mul = (x: bigint, f: number): bigint => (x * BigInt(Math.round(f * 1000))) / 1000n;
function round(x: bigint, unit: bigint): bigint {
  if (unit <= 1n) return x;
  return ((x + unit - 1n) / unit) * unit;
}
const pctText = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

/** Raise (or bet) to a fraction of the pot after calling: currentBet + f × (pot + toCall). */
function potRaise(s: Situation, f: number): bigint {
  const l = legalActions(s.state);
  return round(s.state.currentBet + mul(s.pot + l.toCall, f), s.smallBlind);
}

/** The estimated range of a preflop raise of `level` big blinds: an open, a re-raise, more. */
export function raiserRange(level: number): number {
  if (level <= 4.5) return 0.22;
  if (level <= 13) return 0.08;
  return 0.035;
}

/**
 * Postflop estimate of each remaining opponent's range from the chips per remaining player in big
 * blinds: a limped pot leaves wide ranges, a big pot narrow ones.
 */
export function postflopRange(s: Situation): number {
  const perPlayer = bbs(s.pot, s.bigBlind) / (s.opponents + 1);
  if (perPlayer < 1.6) return 0.6;
  if (perPlayer < 4) return 0.38;
  if (perPlayer < 10) return 0.22;
  if (perPlayer < 25) return 0.12;
  return 0.07;
}

/** Equity needed to bet for value against `k` opponents (multiway never below 1.35 fair shares). */
export const valueThreshold = (p: Profile, k: number) => (k <= 1 ? p.valueEq : Math.max(p.valueEq - 0.06 * (k - 1), 1.35 / (k + 1)));

function openRange(p: Profile, s: Situation): number {
  if (s.position.players === 2) return p.open.headsUp;
  return p.open[s.position.label === 'BB' ? 'SB' : s.position.label];
}

const isPair = (h: readonly [number, number]) => (h[0] - 1) % 13 === (h[1] - 1) % 13;
const isSuited = (h: readonly [number, number]) => Math.floor((h[0] - 1) / 13) === Math.floor((h[1] - 1) / 13);
const rankOf = (c: number) => ((c - 1) % 13) + 2;
/** Suited aces A2s–A5s and suited broadways KQs, KJs, QJs: hands for a re-raise bluff. */
function bluffReraiseHand(h: readonly [number, number]): boolean {
  if (!isSuited(h)) return false;
  const hi = Math.max(rankOf(h[0]), rankOf(h[1]));
  const lo = Math.min(rankOf(h[0]), rankOf(h[1]));
  return (hi === 14 && lo <= 5) || (hi === 13 && lo >= 11) || (hi === 12 && lo === 11);
}

function preflop(p: Profile, s: Situation, rng: Rng): { intent: Intent; why: string } {
  const bb = s.bigBlind;
  const l = legalActions(s.state);
  const pct = handPercentile(s.hole[0], s.hole[1]);
  const level = bbs(s.state.currentBet, bb);
  const effBB = bbs(s.state.me.stack + s.state.me.streetAmount, bb);
  const short = effBB <= 15;
  const late = s.position.label === 'BTN' || s.position.label === 'CO' || s.position.label === 'SB';
  const tag = `${pctText(pct)} hand`;

  if (level <= 1) {
    // Nobody raised: open, isolate limpers, limp behind, or fold (check in the big blind).
    const limpers = Math.max(0, Math.round(bbs(s.pot - s.smallBlind - bb, bb)));
    const range = openRange(p, s) * (limpers > 0 ? p.isolate : 1);
    if (pct <= range) {
      if (short && pct <= p.shortShove) return { intent: { kind: 'allIn' }, why: `${tag}, short stack: shove` };
      const size = limpers > 0 ? 3 + limpers : s.position.isSB && s.position.players > 2 ? 3 : between(rng, 2.2, 2.8);
      return { intent: { kind: 'raise', to: round(mul(bb, size), s.smallBlind), allowAllIn: short }, why: `${tag} in ${s.position.label}: ${limpers ? 'raise over limpers' : 'open raise'}` };
    }
    if (l.canCheck) return { intent: { kind: 'checkFold' }, why: `${tag}: check in the big blind` };
    if (limpers > 0 && pct <= p.overlimp && (isPair(s.hole) || isSuited(s.hole)) && effBB >= 30) {
      return { intent: { kind: 'checkCall' }, why: `${tag}: limp behind` };
    }
    return { intent: { kind: 'checkFold' }, why: `${tag}: fold` };
  }

  // Facing a raise.
  const top = raiserRange(level);
  if (pct <= top * p.reraiseShare) {
    if (level > 13 || short || l.toCall * 3n >= s.state.me.stack) return { intent: { kind: 'allIn' }, why: `${tag} vs a ${pctText(top)} range: all-in` };
    return { intent: { kind: 'raise', to: round(s.state.currentBet * 3n, s.smallBlind), allowAllIn: true }, why: `${tag} vs a ${pctText(top)} range: re-raise for value` };
  }
  if (level <= 4.5 && late && !short && bluffReraiseHand(s.hole) && rng() < p.bluffReraise) {
    return { intent: { kind: 'raise', to: round(s.state.currentBet * 3n, s.smallBlind), allowAllIn: false }, why: `${tag}: re-raise bluff from ${s.position.label}` };
  }
  const need = Number(l.callAmount) / Number(s.pot + l.callAmount);
  const eq = equity(s.hole, [], [{ top }], ITERS_PRE, rng);
  const allInCall = l.callAmount >= s.state.me.stack;
  const implied = !allInCall && (isPair(s.hole) || isSuited(s.hole)) && s.state.me.stack >= l.callAmount * 20n ? 0.06 : 0;
  const margin = (allInCall ? 0.02 : p.callMarginPre) + 0.02 * s.position.behind - implied;
  // The call cap keeps junk out of cold calls. A bot that raised this street already chose the
  // hand: facing a re-raise it goes by the price (opening and then folding to a min re-raise with
  // the right odds is a leak a person exploits at once).
  const raisedBefore = s.state.me.streetAmount > bb;
  const inRange = pct <= p.callCap || allInCall || s.position.isBB || raisedBefore;
  const odds = `equity ${pctText(eq)} vs a ${pctText(top)} range, need ${pctText(need + margin)}`;
  if (inRange && eq >= need + margin) return { intent: { kind: 'checkCall' }, why: `${tag}, ${odds}: call` };
  if (!inRange && eq >= need + margin) return { intent: { kind: 'checkFold' }, why: `${tag} outside the ${pctText(p.callCap)} calling range (${odds}): fold` };
  return { intent: { kind: 'checkFold' }, why: `${tag}, ${odds}: fold` };
}

function postflop(p: Profile, s: Situation, rng: Rng): { intent: Intent; why: string } {
  const l = legalActions(s.state);
  const k = Math.max(1, s.opponents);
  const top = Math.min(1, postflopRange(s) * p.rangeScale);
  const facing = !l.canCheck;
  // Facing a bet, one opponent (the bettor) is likelier to have connected; the others as when checked.
  const ranges: Range[] = Array.from({ length: k }, (_, i) => ({ top, airKeep: facing && i === 0 ? p.airKeep.facingBet : p.airKeep.checked }));
  const eq = equity(s.hole, s.board, ranges, ITERS_POST, rng);
  const read = readHand(s.hole, s.board);
  const draw = read.strength === 'draw' && s.street < Street.River;
  const spr = Number(s.state.me.stack) / Math.max(1, Number(s.pot));
  const tag = `${read.what}, equity ${pctText(eq)} vs ${k} × ${pctText(top)}`;
  const value = valueThreshold(p, k);

  if (l.canCheck) {
    if (eq >= value) {
      const f = eq >= p.raiseEq ? between(rng, 0.66, 0.85) : between(rng, 0.45, 0.66);
      return { intent: { kind: 'raise', to: potRaise(s, f), allowAllIn: eq >= p.allInEq || spr <= 1.2 }, why: `${tag}: value bet` };
    }
    if (draw && rng() < p.semiBluff * (k === 1 ? 1 : 0.4)) {
      return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.5, 0.66)), allowAllIn: false }, why: `${tag}: semi-bluff` };
    }
    const freq = k === 1 ? [0, p.bluff.flop, p.bluff.turn, p.bluff.river][s.street]! : s.street === Street.Flop ? p.bluff.multiway : 0;
    // A river bluff only with nothing: a pair made with a hole card wins some showdowns, and
    // betting it only gets called by better hands.
    const air = s.street === Street.River ? eq < 0.25 && (read.what === 'nothing' || read.what === 'playing the board') : eq < 0.35;
    if (air && rng() < freq) return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.5, 0.7)), allowAllIn: false }, why: `${tag}: bluff` };
    return { intent: { kind: 'checkCall' }, why: `${tag}: check` };
  }

  // Facing a bet.
  const need = Number(l.callAmount) / Number(s.pot + l.callAmount);
  const allInCall = l.callAmount >= s.state.me.stack;
  const implied = draw && !allInCall && s.state.me.stack >= l.callAmount * 4n ? 0.04 : 0;
  const margin = (allInCall ? p.callMarginPost / 2 : p.callMarginPost) + 0.025 * s.position.behind - implied;
  const raiseAt = p.raiseEq + 0.04 * (k - 1);
  if (eq >= raiseAt && l.canRaise) {
    return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.7, 1)), allowAllIn: eq >= p.allInEq || spr <= 1.5 }, why: `${tag}: raise for value` };
  }
  if (k === 1 && draw && s.street === Street.Flop && l.canRaise && rng() < p.bluffRaise) {
    return { intent: { kind: 'raise', to: potRaise(s, 0.75), allowAllIn: false }, why: `${tag}: semi-bluff raise` };
  }
  if (eq >= need + margin) return { intent: { kind: 'checkCall' }, why: `${tag}, need ${pctText(need + margin)}: call` };
  return { intent: { kind: 'checkFold' }, why: `${tag}, need ${pctText(need + margin)}: fold` };
}

/** The strategy of a profile. */
export function profileStrategy(p: Profile): Strategy {
  return (s, rng) => (s.street === Street.Preflop ? preflop(p, s, rng) : postflop(p, s, rng));
}

export const tight: Strategy = profileStrategy(TIGHT);
export const middle: Strategy = profileStrategy(MIDDLE);
export const aggro: Strategy = profileStrategy(AGGRO);
