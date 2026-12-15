// SPDX-License-Identifier: MIT OR Apache-2.0
// Synthetic snapshots: used by the planner tests and by the test UI's mock mode. Values are
// plausible, not produced by the contracts.
import type { Address, Log } from 'viem';
import { communityIndices, holeIndices, indicesToMask, streetIndices } from '../protocol/cards';
import { D0 } from '../protocol/constants';
import type { CardSnapshot, Snapshot, SnapshotSource, TableSummary } from './source';
import {
  HandState,
  ObligationKind,
  RedealStep,
  SeatStatus,
  Street,
  TableMode,
  ZERO_ADDRESS,
  ZERO_HASH,
  ZERO_POINT,
  NONE,
  type HandPlayerView,
  type HandView,
  type Obligation,
  type SeatView,
  type TableParams,
  type TableView,
} from './types';

export function defaultParams(over: Partial<TableParams> = {}): TableParams {
  const bigBlind = over.bigBlind ?? 2n;
  return {
    mode: TableMode.Strict,
    dynamicPenalty: 0,
    maxSeats: 2,
    smallBlind: 1n,
    bigBlind,
    minBuyIn: 50n * bigBlind,
    maxBuyIn: 200n * bigBlind,
    bond: 10n * bigBlind,
    timeouts: { keyGen: 60, shuffleRound: 120, dealHole: 60, action: 45, reveal: 60 },
    penalties: { pre: bigBlind, deal: 2n * bigBlind, mid: 5n * bigBlind },
    strikeLimit: 3,
    strikeDecayHands: 20,
    maxSitOutTime: 900,
    inviteSigner: ZERO_ADDRESS,
    maxMediumBots: 0,
    maxStrongBots: 0,
    chat: false,
    name: '',
    ...over,
  };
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

export function occupiedSeat(owner: Address, params: TableParams, over: Partial<SeatView> = {}): SeatView {
  return {
    ...emptySeat(),
    owner,
    operator: owner,
    status: SeatStatus.Ready,
    stack: params.maxBuyIn,
    bond: params.bond,
    established: true,
    encPk: { xHi: 0n, xLo: 1n, yHi: 0n, yLo: 2n },
    ...over,
  };
}

/** Table with `owners[i]` in seat i (undefined = empty). */
export function mockTable(owners: readonly (Address | undefined)[], over: Partial<TableView> = {}, params = defaultParams()): TableView {
  const seats = Array.from({ length: 9 }, (_, i) => {
    const o = owners[i];
    return o && i < params.maxSeats ? occupiedSeat(o, params) : emptySeat();
  });
  return {
    params,
    host: ZERO_ADDRESS,
    hostOperator: ZERO_ADDRESS,
    inviteSigner: params.inviteSigner,
    handId: 0n,
    hasHistory: false,
    lastBBSeat: 0,
    lastSBSeat: 0,
    seats,
    ...over,
  };
}

export function idleHand(handId = 0n): HandView {
  return {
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
    deckChain: D0,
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
  };
}

export function handPlayer(seat: number, over: Partial<HandPlayerView> = {}): HandPlayerView {
  return {
    seat,
    pk: ZERO_POINT,
    bpk: ZERO_POINT,
    contribution: 0n,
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
    tier: 0,
    cover: 0,
    frozen: 0n,
    frozenForfeit: false,
    escrowHash: ZERO_HASH,
    ...over,
  };
}

/**
 * A hand in `state` with protocol-consistent defaults that the client's guards rely on
 * (automation/guards.ts): `Reveal` reveals the flop, `Runout` is in step 1, `Showdown` and `Settle`
 * have the whole board. `over` replaces any of them.
 */
export function mockHand(state: HandState, rosterSeats: readonly number[], over: Partial<HandView> = {}): HandView {
  const fullBoard = [17, 30, 44, 9, 52];
  const byState: Partial<HandView> =
    state === HandState.Reveal
      ? { street: Street.Flop }
      : state === HandState.Runout
        ? { runoutStep: 1 }
        : state === HandState.Showdown || state === HandState.Settle
          ? { street: Street.River, board: fullBoard }
          : {};
  return {
    ...idleHand(1n),
    startBlock: 10n,
    state,
    n: rosterSeats.length,
    deadline: 1_000n,
    players: rosterSeats.map((s) => handPlayer(s, { pk: { xHi: 0n, xLo: BigInt(s + 3), yHi: 0n, yLo: 7n } })),
    ...byState,
    ...over,
  };
}

export function ob(seat: number, kind: ObligationKind, over: Partial<Obligation> = {}): Obligation {
  return { seat, kind, cardMask: 0n, fulfilled: false, ...over };
}

// ------------------------------------------------------------------ UI demo scenarios

export const MOCK_STATES = [
  HandState.Idle,
  HandState.KeyGen,
  HandState.Shuffle,
  HandState.DealHole,
  HandState.Bet,
  HandState.Reveal,
  HandState.Runout,
  HandState.Showdown,
  HandState.Settle,
] as const;

/** A coherent heads-up snapshot in `state`: seat 0 = button/SB, seat 1 = BB, blinds 1/2. */
export function mockScenario(state: HandState, owners: readonly [Address, Address], now: bigint): Snapshot {
  const params = defaultParams();
  const table = mockTable(owners, { handId: state === HandState.Idle ? 0n : 1n }, params);
  const n = 2;
  const roster = [0, 1];
  const deadline = now + 45n;
  const blinds = { contribution: [1n, 2n], street: [1n, 2n] };
  const base: Partial<HandView> = {
    deadline,
    buttonSeat: 0,
    sbSeat: 0,
    bbSeat: 1,
    pot: 3n,
    currentBet: 2n,
    raiseIncrement: 2n,
    J: { xHi: 0n, xLo: 123n, yHi: 0n, yLo: 456n },
  };
  const players = roster.map((s, i) =>
    handPlayer(s, {
      pk: { xHi: 0n, xLo: BigInt(1000 + s), yHi: 0n, yLo: BigInt(2000 + s) },
      contribution: blinds.contribution[i]!,
      streetAmount: blinds.street[i]!,
    }),
  );
  const board = (k: number) => [17, 30, 44, 9, 52].map((c, i) => (i < k ? c : 0));
  let hand: HandView;
  let obligations: Obligation[] = [];
  switch (state) {
    case HandState.Idle:
      hand = idleHand(0n);
      break;
    case HandState.KeyGen:
      hand = mockHand(state, roster, { ...base, players });
      obligations = [ob(0, ObligationKind.Key, { fulfilled: true }), ob(1, ObligationKind.Key)];
      break;
    case HandState.Shuffle:
      hand = mockHand(state, roster, { ...base, players, shuffleRound: 0 });
      obligations = [ob(0, ObligationKind.ShuffleRound)];
      break;
    case HandState.DealHole:
      hand = mockHand(state, roster, { ...base, players });
      obligations = roster.map((s, i) =>
        ob(s, ObligationKind.HoleShares, { cardMask: indicesToMask(holeIndices(n, 1 - i)), fulfilled: i === 0 }),
      );
      break;
    case HandState.Bet:
      hand = mockHand(state, roster, { ...base, players: players.map((p) => ({ ...p, raiseOpen: true })), toAct: 0 });
      obligations = [ob(0, ObligationKind.Action)];
      break;
    case HandState.Reveal:
      hand = mockHand(state, roster, {
        ...base,
        street: Street.Flop,
        pot: 4n,
        players: players.map((p) => ({ ...p, contribution: 2n, streetAmount: 0n, acted: true })),
      });
      obligations = roster.map((s) => ob(s, ObligationKind.StreetShares, { cardMask: indicesToMask(streetIndices(n, 1)) }));
      break;
    case HandState.Runout:
      hand = mockHand(state, roster, {
        ...base,
        street: Street.Flop,
        board: board(3),
        runoutStep: 1,
        pot: 400n,
        players: players.map((p) => ({ ...p, contribution: 200n, allIn: true })),
      });
      // Step 1 (PROTOCOL §6.7): the rest of the board; the hole cards follow in step 2.
      obligations = roster.map((s) => ob(s, ObligationKind.RunoutShares, { cardMask: indicesToMask(communityIndices(n).slice(3)) }));
      break;
    case HandState.Showdown:
      hand = mockHand(state, roster, {
        ...base,
        street: Street.River,
        board: board(5),
        pot: 20n,
        players: players.map((p) => ({ ...p, contribution: 10n, acted: true })),
      });
      obligations = roster.map((s, i) =>
        ob(s, ObligationKind.ShowdownReveal, { cardMask: indicesToMask(holeIndices(n, i)) }),
      );
      break;
    case HandState.Settle:
    default:
      hand = mockHand(HandState.Settle, roster, { ...base, street: Street.River, board: board(5), pot: 20n, players });
      break;
  }
  return { tableId: 1n, table, hand, obligations, blockNumber: 100n, timestamp: now };
}

/** Mock source: one heads-up table whose hand state the developer picks in the UI. */
export class MockSource implements SnapshotSource {
  readonly kind = 'mock' as const;

  constructor(
    private readonly owners: readonly [Address, Address],
    private readonly getState: () => HandState,
  ) {}

  private now(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
  }

  async listTables(): Promise<TableSummary[]> {
    const s = mockScenario(this.getState(), this.owners, this.now());
    return [{ tableId: 1n, table: s.table, handState: s.hand.state }];
  }

  async readSnapshot(tableId: bigint): Promise<Snapshot> {
    if (tableId !== 1n) throw new Error(`mock: table ${tableId} does not exist (only table 1)`);
    return mockScenario(this.getState(), this.owners, this.now());
  }

  async readCard(): Promise<CardSnapshot> {
    throw new Error('mock: no ciphertexts without a deployed core');
  }

  async readHandEvents(): Promise<Log[]> {
    return [];
  }
}
