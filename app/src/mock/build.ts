// SPDX-License-Identifier: MIT OR Apache-2.0
// Builders for synthetic contract views. Values are plausible and follow PROTOCOL.md, but are
// written by hand: nothing here comes from the contracts.
import { crypto, toChainPoint } from '@trust-poker/core';
import type { CardId } from '../model/cards';
import type { PokerEvent } from '../model/events';
import type { RosterChange } from '../model/rosterChange';
import type { HandResult, LocalWork, PendingTx, SeatAction, TableSnapshot } from '../model/snapshot';
import {
  HandState,
  NONE,
  ObligationKind,
  RedealStep,
  SeatStatus,
  Street,
  ZERO_ADDRESS,
  TableMode,
  ZERO_HASH,
  ZERO_POINT,
  type Address,
  type ChainPoint,
  type HandPlayerView,
  type HandView,
  type Hex,
  type Obligation,
  type SeatView,
  type TableParams,
  type TableView,
} from '../model/types';

/** k·G as the chain struct: a valid BLS12-381 point (the client decodes and checks chain points). */
export function mockPoint(k: number): ChainPoint {
  return toChainPoint(crypto().mulG(BigInt(k)));
}

/** Deterministic pseudo-address from a seed (xorshift over the seed string). */
export function mkAddr(seed: string): Address {
  let h = 0x811c9dc5;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  let out = '';
  for (let i = 0; i < 40; i++) {
    h ^= h << 13;
    h >>>= 0;
    h ^= h >>> 17;
    h ^= h << 5;
    h >>>= 0;
    out += (h & 15).toString(16);
  }
  return `0x${out}`;
}

export const mkHash = (seed: string): Hex => `0x${mkAddr(seed).slice(2)}${mkAddr(seed + '#').slice(2, 26)}`;

export const ME = mkAddr('owner:me');
export const MY_SESSION = mkAddr('session:me:1');

export function params(over: Partial<TableParams> = {}): TableParams {
  const bb = over.bigBlind ?? 10n;
  return {
    // The create dialog stores two-seat tables as strict (a two-player hand always is, PROTOCOL §6.1).
    mode: (over.maxSeats ?? 2) === 2 ? TableMode.Strict : TableMode.Resilient,
    maxSeats: 2,
    smallBlind: bb / 2n,
    bigBlind: bb,
    minBuyIn: 40n * bb,
    maxBuyIn: 200n * bb,
    bond: 10n * bb,
    timeouts: { keyGen: 60, shuffleRound: 120, dealHole: 60, action: 45, reveal: 60 },
    penalties: { pre: bb, deal: 2n * bb, mid: 5n * bb },
    strikeLimit: 3,
    strikeDecayHands: 20,
    maxSitOutTime: 900,
    inviteSigner: ZERO_ADDRESS,
    maxMediumBots: 0,
    maxStrongBots: 0,
    chat: false,
    name: '',
    dynamicPenalty: 0,
    ...over,
  } as TableParams;
}

export function emptySeat(): SeatView {
  return {
    owner: ZERO_ADDRESS,
    operator: ZERO_ADDRESS,
    grantId: ZERO_HASH,
    status: SeatStatus.Empty,
    stack: 0n,
    bond: 0n,
    established: false,
    strikes: 0,
    handsSinceStrike: 0,
    sitOutSince: 0n,
    leaveRequested: false,
    sitOutNext: false,
    postToEnter: false,
    botKind: 0,
    encPk: ZERO_POINT,
  };
}

export interface SeatSpec extends Partial<SeatView> {
  owner: Address;
}

export function seat(p: TableParams, spec: SeatSpec): SeatView {
  return {
    ...emptySeat(),
    operator: spec.owner === ME ? MY_SESSION : spec.owner,
    grantId: spec.owner === ME ? mkHash('grant:me') : ZERO_HASH,
    status: SeatStatus.Ready,
    stack: p.maxBuyIn / 2n,
    bond: p.bond,
    established: true,
    encPk: mockPoint(31),
    ...spec,
  };
}

export function table(p: TableParams, seats: readonly (SeatSpec | null)[], over: Partial<TableView> = {}): TableView {
  return {
    params: p,
    host: ZERO_ADDRESS,
    hostOperator: ZERO_ADDRESS,
    inviteSigner: p.inviteSigner,
    handId: 0n,
    hasHistory: true,
    lastBBSeat: 0,
    lastSBSeat: 0,
    seats: Array.from({ length: 9 }, (_, i) => {
      const s = seats[i];
      return s && i < p.maxSeats ? seat(p, s) : emptySeat();
    }),
    ...over,
  };
}

export function player(seatIndex: number, over: Partial<HandPlayerView> = {}): HandPlayerView {
  return {
    seat: seatIndex,
    pk: mockPoint(seatIndex + 11),
    bpk: ZERO_POINT,
    contribution: over.streetAmount ?? 0n,
    streetAmount: 0n,
    level: 0n,
    raiseOpen: false,
    folded: false,
    allIn: false,
    acted: false,
    released: false,
    holder: true,
    posted: false,
    penalized: false,
    escrowHash: ZERO_HASH,
    tier: 0,
    cover: 0,
    frozen: 0n,
    frozenForfeit: false,
    ...over,
  };
}

export const idleHand = (handId: bigint): HandView => ({
  handId,
  startBlock: 0n,
  state: HandState.Idle,
  street: Street.Preflop,
  deadline: 0n,
  n: 0,
  buttonSeat: 0,
  sbSeat: NONE,
  bbSeat: 0,
  toAct: NONE,
  shuffleRound: 0,
  J: ZERO_POINT,
  deckChain: '0xc5880d132b9ae2bcd415380c6da43ba4140b60085ea57c6e6506273975e3a4c4',
  currentBet: 0n,
  raiseIncrement: 0n,
  pot: 0n,
  penaltyPool: 0n,
  board: [0, 0, 0, 0, 0],
  players: [],
  runoutStep: 0,
  sharePhase: 0,
  tier: 0,
  openerSeat: NONE,
  liability: 0n,
  deckGen: 0,
  designating: false,
  designatedSeat: NONE,
  designationFixed: false,
  phaseBlock: 0n,
  redealStep: RedealStep.None,
  redealRound: 0,
  passStart: 0,
  passEnd: 0,
  cleanMask: 0,
  resilient: false,
  recoveredSeat: NONE,
});

/** Hand view; `pot` defaults to the sum of contributions (PROTOCOL §10.4: penalties wait in `penaltyPool`, never in a pot). */
export function hand(over: Partial<HandView> & { players: HandPlayerView[] }): HandView {
  const h: HandView = {
    ...idleHand(over.handId ?? 1n),
    startBlock: 1_204_811n,
    J: mockPoint(3),
    deckChain: '0x0000000000000000000000000000000000000000000000000000000000000001',
    n: over.players.length,
    // Mock tables of three or more seats are resilient (see `params`); the strict ones say so.
    resilient: over.players.length >= 3,
    ...over,
  };
  if (over.pot === undefined) h.pot = h.players.reduce((s, x) => s + x.contribution, 0n);
  return h;
}

export const obl = (seatIndex: number, kind: ObligationKind, fulfilled = false, cardMask = 0n): Obligation => ({
  seat: seatIndex,
  kind,
  cardMask,
  fulfilled,
});

/** One obligation of `kind` per seat; `done` lists the fulfilled seats. */
export const obls = (seats: readonly number[], kind: ObligationKind, done: readonly number[] = []): Obligation[] =>
  seats.map((s) => obl(s, kind, done.includes(s)));

export interface SnapSpec {
  tableId: bigint;
  table: TableView;
  hand: HandView;
  obligations?: Obligation[];
  mySeat?: number | null;
  myHole?: CardId[] | null;
  shown?: Record<number, CardId[]>;
  lastActions?: Record<number, SeatAction>;
  work?: LocalWork | null;
  pending?: PendingTx | null;
  result?: HandResult | null;
  events?: PokerEvent[];
  rosterChange?: RosterChange;
}

export function snap(s: SnapSpec): TableSnapshot {
  return {
    obligations: [],
    mySeat: null,
    myHole: null,
    shown: {},
    lastActions: {},
    work: null,
    pending: null,
    result: null,
    events: [],
    ...s,
  };
}

/** Board with `k` revealed cards. */
export const boardOf = (all: readonly CardId[], k: number): number[] => [0, 1, 2, 3, 4].map((i) => (i < k ? all[i]! : 0));
