// SPDX-License-Identifier: MIT OR Apache-2.0
// The strong strategy: an opponent model across hands (./model.ts), Bayesian ranges within the
// hand (./ranges.ts) and decisions by expected value.
//
// Every decision rebuilds each live opponent's range from the hand's actions so far (./history.ts),
// read through that opponent's style. Then:
//   preflop, nobody raised   open by position, somewhat wider when the players behind fold a lot
//   preflop, facing a raise  value re-raise with the top of the raiser's tracked range, bluff
//                            re-raises with suited blockers only against frequent folders, call
//                            when equity against the range, realized less out of position and with
//                            players behind, beats the pot odds
//   postflop                 check or fold / call / bet or raise ⅓, ⅔, 1 pot or all-in by EV:
//                            each opponent folds the part of its range below the strength its
//                            style needs to call that size; bluffs come out where fold equity pays,
//                            thin value where they call too much
// Near-equal options are mixed at random, so the bot is hard to read. Without the hand's history
// (a caller that does not provide it) it plays `medium-loose`.
import { Street } from '@trust-poker/core';
import { legalActions, type Intent } from './legal';
import { replay, type HandRecord } from './history';
import { OpponentBook, type Style } from './model';
import { orderAfter } from './position';
import { handPercentile } from './preflop';
import { middle } from './profiles';
import {
  boardStrength,
  comboPercentiles,
  continueAt,
  equityVsWeights,
  fullRange,
  narrow,
  postflopLikelihood,
  preflopLikelihood,
  splitRange,
  type Weights,
} from './ranges';
import type { Rng } from './random';
import type { Situation, Strategy } from './strategy';

export interface StrongStrategy extends Strategy {
  observe(r: HandRecord): void;
  readonly book: OpponentBook;
}

/** Opening range (top fraction) when nobody has raised, by position. */
const OPEN = { headsUp: 0.65, SB: 0.36, BTN: 0.44, CO: 0.29, HJ: 0.21, LJ: 0.17, EP: 0.13, BB: 0.36 } as const;
const ITERS = 700;

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const bbs = (x: bigint, bb: bigint) => Number(x) / Number(bb > 0n ? bb : 1n);
const pctText = (x: number) => `${Math.round(x * 100)}%`;
function round(x: bigint, unit: bigint): bigint {
  if (unit <= 1n) return x;
  return ((x + unit - 1n) / unit) * unit;
}
const mul = (x: bigint, f: number): bigint => (x * BigInt(Math.round(f * 1000))) / 1000n;

interface Opp {
  seat: number;
  id: string;
  style: Style;
  w: Weights;
  street: bigint;
  stack: bigint;
  acted: boolean;
}

interface Table {
  opps: Opp[];
  /** Raises on the current street before now. */
  raises: number;
  /** Seat of the last raiser on the current street, −1 if none. */
  lastRaiser: number;
  /** Preflop calls before any raise (limpers). */
  limpers: number;
  postOrder: number[];
}

/** Position factor of an opening raise by the number of players still to act behind it. */
function openShare(behind: number, players: number): number {
  if (players === 2) return 2.5;
  if (behind >= 5) return 0.65;
  if (behind === 4) return 0.75;
  if (behind === 3) return 0.9;
  if (behind === 2) return 1.2;
  return 1.1;
}

/** The table as the hand record shows it, with every live opponent's range. */
function readTable(s: Situation, book: OpponentBook): Table {
  const h = s.hand!;
  const me = s.seat!;
  const ctxs = replay(h);
  const seats = h.players.map((p) => p.seat);
  const preOrder = orderAfter(seats, h.bbSeat);
  const postOrder = orderAfter(seats, h.buttonSeat);
  const folded = new Set<number>();
  const contribution = new Map<number, bigint>();
  const street = new Map<number, bigint>();
  const acted = new Set<number>();
  const addTo = (seat: number, x: bigint) => {
    contribution.set(seat, (contribution.get(seat) ?? 0n) + x);
    street.set(seat, (street.get(seat) ?? 0n) + x);
  };
  const start = new Map(h.players.map((p) => [p.seat, p.startStack]));
  if (h.sbSeat >= 0 && start.has(h.sbSeat)) addTo(h.sbSeat, h.smallBlind < start.get(h.sbSeat)! ? h.smallBlind : start.get(h.sbSeat)!);
  if (start.has(h.bbSeat)) addTo(h.bbSeat, h.bigBlind < start.get(h.bbSeat)! ? h.bigBlind : start.get(h.bbSeat)!);
  let cur = 0;
  let raises = 0;
  let lastRaiser = -1;
  let limpers = 0;
  for (const c of ctxs) {
    if (c.rec.street !== cur) {
      cur = c.rec.street;
      street.clear();
      acted.clear();
      raises = 0;
      lastRaiser = -1;
    }
    if (c.kind === 'fold') folded.add(c.rec.seat);
    addTo(c.rec.seat, c.added);
    acted.add(c.rec.seat);
    if (c.kind === 'raise' || c.kind === 'bet') {
      raises++;
      lastRaiser = c.rec.seat;
    }
    if (cur === 0 && c.kind === 'call' && raises === 0) limpers++;
  }
  if (s.street !== cur) {
    street.clear();
    acted.clear();
    raises = 0;
    lastRaiser = -1;
  }
  const pct = comboPercentiles();
  const dead = [s.hole[0], s.hole[1], ...s.board];
  const opps: Opp[] = [];
  for (const p of h.players) {
    if (p.seat === me || folded.has(p.seat)) continue;
    const style = book.style(p.id);
    const w = fullRange(dead);
    for (const c of ctxs) {
      if (c.rec.seat !== p.seat || c.rec.timedOut) continue;
      if (c.rec.street === 0) {
        const behind = preOrder.length - 1 - preOrder.indexOf(p.seat);
        const share = openShare(behind, h.players.length);
        narrow(w, (i) => preflopLikelihood(c, style, pct[i]!, share));
      } else {
        const strength = boardStrength(s.board.slice(0, c.rec.street === 1 ? 3 : c.rec.street === 2 ? 4 : 5));
        narrow(w, (i) => postflopLikelihood(c, style, strength[i]!));
      }
    }
    opps.push({ seat: p.seat, id: p.id, style, w, street: street.get(p.seat) ?? 0n, stack: start.get(p.seat)! - (contribution.get(p.seat) ?? 0n), acted: acted.has(p.seat) });
  }
  return { opps, raises, lastRaiser, limpers, postOrder };
}

interface Option {
  intent: Intent;
  ev: number;
  label: string;
}

/** Best option by EV; options within a small margin of the best are mixed at random. */
function choose(options: Option[], pot: number, rng: Rng): Option {
  const best = Math.max(...options.map((o) => o.ev));
  const temp = Math.max(1, 0.015 * pot);
  const near = options.filter((o) => o.ev >= best - 3 * temp);
  const weights = near.map((o) => Math.exp((o.ev - best) / temp));
  let u = rng() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < near.length; i++) {
    u -= weights[i]!;
    if (u <= 0) return near[i]!;
  }
  return near[near.length - 1]!;
}

/** I act after `seat` postflop. */
const inPositionOf = (t: Table, me: number, seat: number) => t.postOrder.indexOf(me) > t.postOrder.indexOf(seat);

/** Suited aces, suited broadways and suited connectors: hands that re-raise as a bluff (blockers, playability). */
function bluffReraiseHand(h: readonly [number, number]): boolean {
  const suited = Math.floor((h[0] - 1) / 13) === Math.floor((h[1] - 1) / 13);
  if (!suited) return false;
  const r1 = ((h[0] - 1) % 13) + 2;
  const r2 = ((h[1] - 1) % 13) + 2;
  const hi = Math.max(r1, r2);
  const lo = Math.min(r1, r2);
  return (hi === 14 && lo <= 5) || (hi >= 12 && lo >= 10) || (hi - lo === 1 && lo >= 5 && hi <= 10);
}

/** The strongest part of a range by preflop percentile holding `share` of its weight. */
function topOf(w: Weights, share: number): Weights {
  const pct = comboPercentiles();
  const idx: number[] = [];
  let total = 0;
  for (let i = 0; i < w.length; i++) if (w[i]! > 0) (idx.push(i), (total += w[i]!));
  idx.sort((x, y) => pct[x]! - pct[y]!);
  const out = new Float64Array(w.length);
  let acc = 0;
  for (const i of idx) {
    if (acc >= total * share) break;
    out[i] = w[i]!;
    acc += w[i]!;
  }
  return out;
}

/** Share of all starting hands a tracked range still holds (weight over 1326). */
const rangeWidth = (w: Weights) => w.reduce((a, b) => a + b, 0) / 1326;

const isPairOrSuited = (h: readonly [number, number]) => (h[0] - 1) % 13 === (h[1] - 1) % 13 || Math.floor((h[0] - 1) / 13) === Math.floor((h[1] - 1) / 13);

/**
 * Preflop: the proven frame of the `medium-loose` profile (ranges by position, value re-raises with the
 * top of the raiser's range, calls by pot odds) read through the opponent model: the raiser's range
 * is its tracked range, steals widen against blinds that fold a lot, and re-raise bluffs with
 * suited blockers come only against players who fold to re-raises often. (A first version chose
 * re-raises by a one-step EV and re-raised almost any hand against players who fold a lot: it won
 * the blinds but lost more in the bloated pots it got called in, six-handed.)
 */
function preflop(s: Situation, t: Table, rng: Rng): { intent: Intent; why: string } {
  const bb = s.bigBlind;
  const l = legalActions(s.state);
  const me = s.seat!;
  const pct = handPercentile(s.hole[0], s.hole[1]);
  const effBB = bbs(s.state.me.stack + s.state.me.streetAmount, bb);
  const short = effBB <= 15;
  const tag = `${pctText(pct)} hand`;
  if (t.raises === 0) {
    const behind = t.opps.filter((o) => !o.acted);
    const avgFold = behind.length ? behind.reduce((a, o) => a + o.style.foldToPreRaise, 0) / behind.length : 0.55;
    const steal = clamp(1 + 0.8 * (avgFold - 0.55), 0.85, 1.25);
    const base = s.position.players === 2 ? OPEN.headsUp : OPEN[s.position.label];
    const range = clamp(base * steal * (t.limpers > 0 ? 0.7 : 1), 0.03, 0.9);
    if (pct <= range) {
      if (short && pct <= 0.14) return { intent: { kind: 'allIn' }, why: `${tag}, short stack: shove` };
      if (l.canCheck && pct > 0.12) return { intent: { kind: 'checkFold' }, why: `${tag}: check` };
      const size = t.limpers > 0 ? 3 + t.limpers : s.position.isSB && s.position.players > 2 ? 3 : s.position.players === 2 ? 2.5 : s.position.behind <= 3 ? 2.2 : 2.5;
      return { intent: { kind: 'raise', to: round(mul(bb, size), s.smallBlind), allowAllIn: short }, why: `${tag} in ${s.position.label} (range ${pctText(range)}): ${t.limpers ? 'raise over limpers' : 'open raise'}` };
    }
    if (l.canCheck) return { intent: { kind: 'checkFold' }, why: `${tag}: check` };
    if (t.limpers > 0 && pct <= 0.3 && isPairOrSuited(s.hole) && effBB >= 30) return { intent: { kind: 'checkCall' }, why: `${tag}: limp behind` };
    return { intent: { kind: 'checkFold' }, why: `${tag} outside ${pctText(range)}: fold` };
  }

  // Facing a raise: value re-raise with the top of the raiser's tracked range, a bluff re-raise
  // against frequent folders, a call by pot odds with realized equity, else fold.
  const raiser = t.opps.find((o) => o.seat === t.lastRaiser) ?? t.opps[0]!;
  const others = t.opps.filter((o) => o !== raiser && o.acted);
  const width = clamp(rangeWidth(raiser.w), 0.01, 1);
  const level = bbs(s.state.currentBet, bb);
  const valueShare = t.raises >= 2 ? 0.3 : 0.28;
  const reraiseTo = (): bigint => {
    const ip = inPositionOf(t, me, raiser.seat);
    const to = t.raises === 1 ? round(mul(s.state.currentBet, ip ? 3 : 3.6), s.smallBlind) : round(mul(s.state.currentBet, 2.3), s.smallBlind);
    const myTotal = s.state.me.stack + s.state.me.streetAmount;
    return to * 10n >= myTotal * 4n ? l.maxRaiseTo : to;
  };
  if (l.canRaise && pct <= width * valueShare) {
    if (t.raises >= 3 || short || l.toCall * 3n >= s.state.me.stack) return { intent: { kind: 'allIn' }, why: `${tag} vs a ${pctText(width)} range: all-in` };
    return { intent: { kind: 'raise', to: reraiseTo(), allowAllIn: true }, why: `${tag} vs a ${pctText(width)} range: re-raise for value` };
  }
  const late = s.position.label === 'BTN' || s.position.label === 'CO' || s.position.isSB || s.position.isBB;
  const bluffFreq = clamp((raiser.style.foldToPreRaise - 0.5) * 1.2, 0, 0.5);
  if (l.canRaise && t.raises === 1 && level <= 4.5 && late && !short && others.length === 0 && bluffReraiseHand(s.hole) && rng() < bluffFreq) {
    return { intent: { kind: 'raise', to: reraiseTo(), allowAllIn: false }, why: `${tag}: re-raise bluff (raiser folds ${pctText(raiser.style.foldToPreRaise)} to raises)` };
  }
  const eq = equityVsWeights(s.hole, [], [raiser.w, ...others.map((o) => o.w)], ITERS, rng);
  const need = Number(l.callAmount) / Number(s.pot + l.callAmount);
  const allInCall = l.callAmount >= s.state.me.stack;
  const ip = inPositionOf(t, me, raiser.seat);
  const realize = allInCall ? 1 : (ip ? 0.95 : 0.86) * Math.pow(0.95, others.length + s.position.behind);
  const implied = !allInCall && isPairOrSuited(s.hole) && s.state.me.stack >= l.callAmount * 20n ? 0.05 : 0;
  // Against a wide raiser in a two-way pot (a button or heads-up open), re-raise light when it
  // beats calling and folding by EV: the raiser folds as often as its style says; what goes on is
  // the top of its range, and a part of that re-raises again (about twice its re-raise rate; we
  // fold then).
  if (l.canRaise && t.raises === 1 && others.length === 0 && width >= 0.3 && !short) {
    const pot = Number(s.pot);
    const call = Number(l.callAmount);
    const target = reraiseTo();
    const add = Number(target - s.state.me.streetAmount);
    const foldR = clamp(raiser.style.foldToPreRaise, 0.05, 0.9);
    const cont = topOf(raiser.w, 1 - foldR);
    const fourBet = topOf(raiser.w, (1 - foldR) * clamp(2 * raiser.style.threeBet, 0.05, 0.5));
    const callShare = 1 - foldR - rangeWidth(fourBet) / Math.max(1e-9, rangeWidth(raiser.w));
    const eqC = equityVsWeights(s.hole, [], [cont], ITERS, rng);
    const owe = target - raiser.street;
    const oppCall = Number(owe < raiser.stack ? owe : raiser.stack);
    const evRaise = foldR * pot + Math.max(0, callShare) * (eqC * (ip ? 0.95 : 0.85) * (pot + add + oppCall) - add) - (1 - foldR - Math.max(0, callShare)) * add;
    const evCall = eq * realize * (pot + call) - call;
    if (evRaise > Math.max(0, evCall) + 0.25 * Number(bb)) {
      return { intent: { kind: 'raise', to: target, allowAllIn: true }, why: `${tag} vs a wide ${pctText(width)} range: re-raise (EV ${Math.round(evRaise)} vs call ${Math.round(evCall)})` };
    }
  }
  if (eq * realize + implied >= need + 0.01) {
    return { intent: { kind: 'checkCall' }, why: `${tag}, equity ${pctText(eq)} (×${realize.toFixed(2)}) vs a ${pctText(width)} range, need ${pctText(need)}: call` };
  }
  return { intent: { kind: 'checkFold' }, why: `${tag}, equity ${pctText(eq)} (×${realize.toFixed(2)}) vs a ${pctText(width)} range, need ${pctText(need)}: fold` };
}

function postflop(s: Situation, t: Table, rng: Rng): { intent: Intent; why: string } {
  const l = legalActions(s.state);
  const pot = Number(s.pot);
  const river = s.street === Street.River;
  const ws = t.opps.map((o) => o.w);
  const eq = equityVsWeights(s.hole, s.board, ws, ITERS, rng);
  const ip = s.position.behind === 0;
  const realize = river ? 1 : ip ? 1 : 0.9;
  // Checks and calls get no multiway discount (for others betting or raising behind): it played
  // worse six-handed in the simulator.
  const options: Option[] = [];
  if (l.canCheck) options.push({ intent: { kind: 'checkCall' }, ev: eq * realize * pot, label: 'check' });
  else {
    const call = Number(l.callAmount);
    const allInCall = l.callAmount >= s.state.me.stack;
    options.push({ intent: { kind: 'checkFold' }, ev: 0, label: 'fold' });
    options.push({ intent: { kind: 'checkCall' }, ev: eq * (allInCall ? 1 : realize) * (pot + call) - call, label: 'call' });
  }
  if (l.canRaise) {
    const strength = boardStrength(s.board);
    const targets = new Map<bigint, string>();
    for (const f of [0.33, 0.66, 1]) {
      let to = round(s.state.currentBet + mul(s.pot + l.toCall, f), s.smallBlind);
      if (to < l.minRaiseTo) to = l.minRaiseTo;
      if (to >= l.maxRaiseTo) to = l.maxRaiseTo;
      if (!targets.has(to)) targets.set(to, to === l.maxRaiseTo ? 'all-in' : `${l.canCheck ? 'bet' : 'raise to'} ${to} (${Math.round(f * 100)}% pot)`);
    }
    if (!targets.has(l.maxRaiseTo) && Number(l.maxRaiseTo - s.state.me.streetAmount) <= 1.5 * pot) targets.set(l.maxRaiseTo, 'all-in');
    for (const [target, label] of targets) {
      const add = Number(target - s.state.me.streetAmount);
      const sizeFrac = Number(target - s.state.currentBet) / Math.max(1, pot + Number(l.toCall));
      let foldAll = 1;
      const conts: Weights[] = [];
      let called = 0;
      for (const o of t.opps) {
        const sp = splitRange(o.w, strength, continueAt(o.style, sizeFrac));
        foldAll *= sp.fold;
        if (sp.fold < 1) conts.push(sp.cont);
        const owe = target - o.street;
        called += (1 - sp.fold) * Number(owe < o.stack ? owe : o.stack);
      }
      const eqC = conts.length ? equityVsWeights(s.hole, s.board, conts, ITERS, rng) : 1;
      const r = target === l.maxRaiseTo ? 1 : realize;
      const calledIfAny = foldAll < 1 ? called / (1 - foldAll) : 0;
      const ev = foldAll * pot + (1 - foldAll) * (eqC * r * (pot + add + calledIfAny) - add);
      options.push({ intent: { kind: 'raise', to: target, allowAllIn: true }, ev, label: `${label} [fold ${pctText(foldAll)}, eq vs callers ${pctText(eqC)}]` });
    }
  }
  const pick = choose(options, pot, rng);
  return { intent: pick.intent, why: `equity ${pctText(eq)} vs ${t.opps.length} range(s): ${pick.label}` };
}

/** A strong strategy with its own opponent book (one per process on chain; one per match in the simulator). */
export function createStrong(book: OpponentBook = new OpponentBook()): StrongStrategy {
  const play = (s: Situation, rng: Rng): { intent: Intent; why: string } => {
    if (!s.hand || s.seat === undefined) return middle(s, rng);
    const t = readTable(s, book);
    if (t.opps.length === 0) return { intent: { kind: 'checkCall' }, why: 'no opponent left' };
    if (s.street === Street.Preflop) return preflop(s, t, rng);
    return postflop(s, t, rng);
  };
  return Object.assign(play, { observe: (r: HandRecord) => book.observe(r), book });
}

/** For tests: the ranges the strong strategy reads into a hand, by seat. */
export function readRanges(s: Situation, book: OpponentBook): Map<number, Weights> {
  return new Map(readTable(s, book).opps.map((o) => [o.seat, o.w]));
}

