// SPDX-License-Identifier: MIT OR Apache-2.0
// Bot betting strategies. A strategy sees only what the protocol shows a player: its own hole
// cards, the revealed board, its position, stacks, bets and the pot. It returns an Intent;
// legalize() (§7) makes it a legal action. A strategy's name starts with its bot kind, the kind a bot
// declares when it joins a table (`<kind>-<style>`); `sim-` strategies
// are sparring partners for the simulator only and the daemon refuses them. Strategies:
//   medium-loose    equity-based, medium-wide ranges by position, value bets, bluffs and
//                   semi-bluffs (./profiles.ts; default)
//   medium-tight    equity-based, tight-aggressive: narrow ranges, wide margins, few bluffs
//                   (./profiles.ts)
//   medium-aggro    equity-based, loose-aggressive: the widest ranges, frequent light
//                   re-raises, bluffs and semi-bluffs (./profiles.ts)
//   strong-exploit  opponent model across hands, Bayesian ranges within the hand, decisions by
//                   expected value with fold equity (./strong.ts)
//   sim-simple      preflop by starting-hand group, postflop by made hand on the visible board
//                   (a baseline)
//   sim-station     always check/call
//   sim-random      weighted random legal actions
import { Action, NONE, Street, cardText, type HandView, type TableView } from '@trust-poker/core';
import { betStateOf, legalActions, legalize, type BetDecision, type BetState, type Intent } from './legal';
import { preflopGroup, readHand } from './hands';
import { positionOf, type Position } from './position';
import { aggro, middle, tight } from './profiles';
import { createStrong } from './strong';
import type { HandRecord } from './history';
import type { OpponentBook } from './model';
import type { Rng } from './random';

export type { Rng } from './random';

export interface Situation {
  street: number;
  hole: readonly [number, number];
  /** Revealed community cards. */
  board: readonly number[];
  smallBlind: bigint;
  bigBlind: bigint;
  /** All chips put in this hand (hand.pot). */
  pot: bigint;
  state: BetState;
  /** Non-folded opponents. */
  opponents: number;
  isBigBlind: boolean;
  position: Position;
  /** The deciding seat. */
  seat?: number;
  /** The hand so far as the table shows it (participants, blinds, actions): for `strong-…`. */
  hand?: HandRecord;
}

/** A strategy; one that learns across hands also takes every finished hand (`observe`). */
export type Strategy = ((s: Situation, rng: Rng) => { intent: Intent; why: string }) & { observe?: (r: HandRecord) => void };
export const STRATEGIES = ['medium-loose', 'medium-tight', 'medium-aggro', 'strong-exploit', 'sim-simple', 'sim-station', 'sim-random'] as const;
export type StrategyName = (typeof STRATEGIES)[number];

/** Rounds a chip amount up to a multiple of the small blind (bet sizes a person would pick). */
function round(x: bigint, unit: bigint): bigint {
  if (unit <= 1n) return x;
  return ((x + unit - 1n) / unit) * unit;
}
const mul = (x: bigint, f: number): bigint => (x * BigInt(Math.round(f * 1000))) / 1000n;
const between = (rng: Rng, a: number, b: number) => a + (b - a) * rng();

/** Raise (or bet) to a fraction of the pot after calling: currentBet + f × (pot + toCall). */
function potRaise(s: Situation, f: number): bigint {
  const l = legalActions(s.state);
  return round(s.state.currentBet + mul(s.pot + l.toCall, f), s.smallBlind);
}

// ------------------------------------------------------------------ simple

const PREMIUM_SHOVE = new Set([14, 13]); // AA, KK may go all-in preflop

function simplePreflop(s: Situation, rng: Rng): { intent: Intent; why: string } {
  const bb = s.bigBlind;
  const l = legalActions(s.state);
  const group = preflopGroup(s.hole[0], s.hole[1]);
  const effBB = Number((s.state.me.stack + s.state.me.streetAmount) / (bb > 0n ? bb : 1n));
  const short = effBB <= 15;
  const raised = s.state.currentBet > bb; // someone raised above the big blind
  const callBB = Number(l.toCall) / Number(bb);
  const pair = (s.hole[0] - 1) % 13 === (s.hole[1] - 1) % 13;
  const pairRank = ((s.hole[0] - 1) % 13) + 2;
  switch (group) {
    case 'premium': {
      if (short) return { intent: { kind: 'allIn' }, why: 'premium, short stack' };
      if (!raised) return { intent: { kind: 'raise', to: round(bb * 3n + (s.isBigBlind ? 0n : 0n), s.smallBlind), allowAllIn: false }, why: 'premium: open raise' };
      if (s.state.currentBet <= bb * 5n) return { intent: { kind: 'raise', to: round(s.state.currentBet * 3n, s.smallBlind), allowAllIn: pair && PREMIUM_SHOVE.has(pairRank) }, why: 'premium: re-raise' };
      if (pair && PREMIUM_SHOVE.has(pairRank)) return { intent: { kind: 'allIn' }, why: 'AA/KK vs re-raise' };
      return { intent: { kind: 'checkCall' }, why: 'premium vs re-raise: call' };
    }
    case 'good': {
      if (short && raised) return { intent: { kind: 'allIn' }, why: 'good hand, short stack' };
      if (!raised) return { intent: { kind: 'raise', to: round(mul(bb, between(rng, 2.5, 3)), s.smallBlind), allowAllIn: short }, why: 'good: open raise' };
      if (s.state.currentBet <= bb * 4n) return { intent: rng() < 0.2 ? { kind: 'raise', to: round(s.state.currentBet * 3n, s.smallBlind), allowAllIn: false } : { kind: 'checkCall' }, why: 'good vs small raise' };
      if (s.state.currentBet <= bb * 9n && ((pair && pairRank >= 10) || callBB <= 3)) return { intent: { kind: 'checkCall' }, why: 'good vs raise: call' };
      return { intent: { kind: 'checkFold' }, why: 'good vs big raise: fold' };
    }
    case 'speculative': {
      if (!raised) {
        if (rng() < 0.15 && !s.isBigBlind) return { intent: { kind: 'raise', to: round(mul(bb, 2.5), s.smallBlind), allowAllIn: false }, why: 'speculative: steal raise' };
        return { intent: { kind: 'checkCall' }, why: 'speculative: see a cheap flop' };
      }
      if (callBB <= 3 && effBB >= 25) return { intent: { kind: 'checkCall' }, why: 'speculative vs small raise: call' };
      return { intent: { kind: 'checkFold' }, why: 'speculative vs big raise: fold' };
    }
    case 'trash':
    default: {
      if (!raised && !s.isBigBlind && rng() < 0.05) return { intent: { kind: 'raise', to: round(mul(bb, 2.5), s.smallBlind), allowAllIn: false }, why: 'bluff steal' };
      return { intent: { kind: 'checkFold' }, why: s.isBigBlind && l.canCheck ? 'big blind: free check' : 'trash: fold' };
    }
  }
}

function simplePostflop(s: Situation, rng: Rng): { intent: Intent; why: string } {
  const l = legalActions(s.state);
  const r = readHand(s.hole, s.board);
  const stack = s.state.me.stack;
  const shortVsPot = stack <= s.pot; // stack-to-pot ratio ≤ 1: committing is natural
  const potBefore = s.pot; // includes the bet we face
  const river = s.street === Street.River;
  switch (r.strength) {
    case 'monster':
      if (l.canCheck) return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.6, 0.85)), allowAllIn: true }, why: `${r.what}: value bet` };
      return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.7, 1)), allowAllIn: true }, why: `${r.what}: raise` };
    case 'strong':
      if (l.canCheck) return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.5, 0.75)), allowAllIn: shortVsPot }, why: `${r.what}: bet` };
      if (l.toCall * 2n <= potBefore && rng() < 0.2) return { intent: { kind: 'raise', to: potRaise(s, 0.75), allowAllIn: shortVsPot }, why: `${r.what}: raise` };
      if (l.toCall <= potBefore || l.toCall * 5n <= stack * 2n) return { intent: { kind: 'checkCall' }, why: `${r.what}: call` };
      return { intent: { kind: 'checkFold' }, why: `${r.what}: fold to an overbet` };
    case 'medium':
      if (l.canCheck) {
        if (!river && rng() < 0.25) return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.33, 0.5)), allowAllIn: false }, why: `${r.what}: small bet` };
        return { intent: { kind: 'checkCall' }, why: `${r.what}: check` };
      }
      // Call up to about two-thirds of the pot before the bet, never for a quarter of the stack or more.
      if (l.toCall * 5n <= (potBefore - l.toCall) * 3n + 1n && l.toCall * 4n < stack) return { intent: { kind: 'checkCall' }, why: `${r.what}: call` };
      return { intent: { kind: 'checkFold' }, why: `${r.what}: fold` };
    case 'draw':
      if (l.canCheck) {
        if (rng() < 0.25) return { intent: { kind: 'raise', to: potRaise(s, 0.5), allowAllIn: false }, why: `${r.what}: semi-bluff` };
        return { intent: { kind: 'checkCall' }, why: `${r.what}: check` };
      }
      if (l.toCall * 100n <= potBefore * 35n && l.toCall * 5n < stack) return { intent: { kind: 'checkCall' }, why: `${r.what}: call with odds` };
      return { intent: { kind: 'checkFold' }, why: `${r.what}: fold` };
    case 'weak':
    default:
      if (l.canCheck && !river && s.opponents === 1 && rng() < 0.1) return { intent: { kind: 'raise', to: potRaise(s, 0.5), allowAllIn: false }, why: 'bluff' };
      return { intent: { kind: 'checkFold' }, why: `${r.what}: check/fold` };
  }
}

export const simple: Strategy = (s, rng) => (s.street === Street.Preflop ? simplePreflop(s, rng) : simplePostflop(s, rng));

export const callingStation: Strategy = () => ({ intent: { kind: 'checkCall' }, why: 'calling station' });

export const random: Strategy = (s, rng) => {
  const l = legalActions(s.state);
  const x = rng();
  if (l.canCheck) {
    if (x < 0.6) return { intent: { kind: 'checkCall' }, why: 'random check' };
    if (x < 0.97) return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.3, 1)), allowAllIn: false }, why: 'random bet' };
    return { intent: { kind: 'allIn' }, why: 'random all-in' };
  }
  if (x < 0.2) return { intent: { kind: 'checkFold' }, why: 'random fold' };
  if (x < 0.75) return { intent: { kind: 'checkCall' }, why: 'random call' };
  if (x < 0.97) return { intent: { kind: 'raise', to: potRaise(s, between(rng, 0.5, 1)), allowAllIn: false }, why: 'random raise' };
  return { intent: { kind: 'allIn' }, why: 'random all-in' };
};

export const STRATEGY: Readonly<Record<StrategyName, Strategy>> = {
  'medium-loose': middle,
  'medium-tight': tight,
  'medium-aggro': aggro,
  'strong-exploit': createStrong(),
  'sim-simple': simple,
  'sim-station': callingStation,
  'sim-random': random,
};

/** A strategy instance of its own (a learning strategy gets a fresh opponent book). */
export function newStrategy(name: StrategyName, book?: OpponentBook): Strategy {
  if (name === 'strong-exploit') return createStrong(book);
  return STRATEGY[name];
}

/** The strategy the bots play unless told otherwise. */
export const DEFAULT_STRATEGY: StrategyName = 'medium-loose';

/**
 * What a bot declares itself as when it joins (tables may limit bots per kind): the prefix of its
 * strategy's name. The kind follows the bot's strategy, not its identity. `sim-` strategies have
 * none: the daemon refuses them.
 */
export type BotKind = 'medium' | 'strong';
export function strategyKind(name: StrategyName): BotKind {
  if (name.startsWith('strong-')) return 'strong';
  if (name.startsWith('medium-')) return 'medium';
  throw new Error(`${name} is a simulator strategy and has no bot kind`);
}

/** Strategies the daemon may play (every one but the simulator's sparring partners). */
export const DAEMON_STRATEGIES: readonly StrategyName[] = STRATEGIES.filter((x) => !x.startsWith('sim-'));

/**
 * Situation of the seat to act, from a snapshot and its own (decrypted) hole cards; `record` adds
 * the hand's history (for strategies that read it).
 */
export function situationOf(hand: HandView, table: TableView, seat: number, hole: readonly [number, number], record?: HandRecord): Situation | null {
  const me = hand.players.find((p) => p.seat === seat);
  if (!me) return null;
  return {
    street: hand.street,
    hole,
    board: hand.board.filter((c) => c > 0),
    smallBlind: table.params.smallBlind,
    bigBlind: table.params.bigBlind,
    pot: hand.pot,
    state: betStateOf(hand, table, me),
    opponents: hand.players.filter((p) => p.seat !== seat && !p.folded).length,
    isBigBlind: hand.bbSeat === seat,
    position: positionOf({
      seats: hand.players.map((p) => p.seat),
      buttonSeat: hand.buttonSeat,
      sbSeat: hand.sbSeat === NONE ? -1 : hand.sbSeat,
      bbSeat: hand.bbSeat,
      street: hand.street,
      me: seat,
      out: new Set(hand.players.filter((p) => p.folded || p.allIn).map((p) => p.seat)),
    }),
    seat,
    ...(record ? { hand: { ...record, board: hand.board.filter((c) => c > 0) } } : {}),
  };
}

export interface Decision {
  decision: BetDecision;
  why: string;
}

export function decide(strategy: Strategy, s: Situation, rng: Rng): Decision {
  const { intent, why } = strategy(s, rng);
  return { decision: legalize(intent, s.state), why };
}

/** Text of a decision for logs: "fold", "check", "call 20", "raise to 60", "all-in 940". */
export function describe(d: BetDecision, s: BetState): string {
  const l = legalActions(s);
  switch (d.action) {
    case Action.Fold:
      return 'fold';
    case Action.Check:
      return 'check';
    case Action.Call:
      return l.callAmount === s.me.stack ? `call ${l.callAmount} (all-in)` : `call ${l.callAmount}`;
    case Action.RaiseTo:
      return d.raiseTo === l.maxRaiseTo ? `all-in ${d.raiseTo}` : `${s.currentBet === 0n ? 'bet' : 'raise to'} ${d.raiseTo}`;
    default:
      return `action ${d.action}`;
  }
}

export const holeText = (hole: readonly number[]): string => hole.map((c) => (c ? cardText(c) : '??')).join(' ');
