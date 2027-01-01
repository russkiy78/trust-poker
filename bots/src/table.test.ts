// SPDX-License-Identifier: MIT OR Apache-2.0
// When the table runner reads the hand's events: for the input deck of a shuffle round r ≥ 1 a
// bot owes, of the hand's deck or of a new deck (PROTOCOL §9.2), for recovery shares a bot owes
// (§8.11), or for a prepared round of the next hand (§6.10); and which escrows to the bots still
// need their KeySubmitted events read for the recipient check (§6.13).
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, type Log } from 'viem';
import { G, HandState, ObligationKind, RedealStep, ZERO_POINT, iTrustPokerAbi, toChainPoint, type ChainPoint, type HandView, type NextHandView, type Obligation, type Snapshot } from '@trust-poker/core';
import { escrowCheckKey, escrowsToCheck, handEventsNeeded, leaveReason, rememberDiscarded } from './table';

function snap(o: { state: HandState; shuffleRound?: number; redealStep?: RedealStep; redealRound?: number; obligations?: Obligation[]; next?: Partial<NextHandView> }): Snapshot {
  const hand = {
    handId: 7n,
    startBlock: 100n,
    state: o.state,
    shuffleRound: o.shuffleRound ?? 0,
    redealStep: o.redealStep ?? (o.state === HandState.Redeal ? RedealStep.Shuffle : RedealStep.None),
    redealRound: o.redealRound ?? 0,
    deckGen: o.state === HandState.Redeal ? 1 : 0,
    n: 3,
    players: [],
  } as unknown as HandView;
  const next: NextHandView | undefined = o.next && {
    handId: 8n,
    startBlock: 150n,
    n: 3,
    resilient: false,
    keyMask: 0b111,
    round: 0,
    ready: false,
    fingerprintMatches: true,
    roster: [0, 1, 2],
    J: ZERO_POINT,
    deckChain: '0x',
    ...o.next,
  };
  return { tableId: 1n, table: {} as never, hand, obligations: o.obligations ?? [], blockNumber: 200n, timestamp: 0n, ...(next ? { next } : {}) };
}

const ob = (seat: number, kind: ObligationKind, fulfilled = false): Obligation => ({ seat, kind, cardMask: 0n, fulfilled });

describe('handEventsNeeded', () => {
  it('a shuffle round r ≥ 1 of the hand owed by a bot here', () => {
    const owed = [ob(1, ObligationKind.ShuffleRound)];
    expect(handEventsNeeded(snap({ state: HandState.Shuffle, shuffleRound: 1, obligations: owed }), new Set([1]))).toBe(true);
    expect(handEventsNeeded(snap({ state: HandState.Shuffle, shuffleRound: 0, obligations: owed }), new Set([1]))).toBe(false);
    expect(handEventsNeeded(snap({ state: HandState.Shuffle, shuffleRound: 1, obligations: owed }), new Set([2]))).toBe(false);
    expect(handEventsNeeded(snap({ state: HandState.Shuffle, shuffleRound: 1, obligations: [ob(1, ObligationKind.ShuffleRound, true)] }), new Set([1]))).toBe(false);
  });

  it('a new deck (§9.2): shuffle round r ≥ 1 builds on the RedealRound event of round r − 1', () => {
    const owed = [ob(2, ObligationKind.RedealShuffle)];
    expect(handEventsNeeded(snap({ state: HandState.Redeal, redealRound: 1, obligations: owed }), new Set([2]))).toBe(true);
    expect(handEventsNeeded(snap({ state: HandState.Redeal, redealRound: 0, obligations: owed }), new Set([2]))).toBe(false);
    // The re-encryption (§9.2 step 1, folded holders too), blinds and openings take their inputs
    // from card() and redealView, not from events.
    expect(handEventsNeeded(snap({ state: HandState.Redeal, redealStep: RedealStep.Reencrypt, obligations: [ob(2, ObligationKind.Reencrypt)] }), new Set([2]))).toBe(false);
    for (const kind of [ObligationKind.Blind, ObligationKind.Open]) {
      expect(handEventsNeeded(snap({ state: HandState.Redeal, redealRound: 2, obligations: [ob(2, kind)] }), new Set([2]))).toBe(false);
    }
  });

  it('a prepared round r ≥ 1 of the next hand whose turn is a bot here (§6.10)', () => {
    expect(handEventsNeeded(snap({ state: HandState.Bet, next: { round: 1 } }), new Set([1]))).toBe(true);
    expect(handEventsNeeded(snap({ state: HandState.Bet, next: { round: 1 } }), new Set([0]))).toBe(false);
    expect(handEventsNeeded(snap({ state: HandState.Bet, next: { round: 0 } }), new Set([0]))).toBe(false);
    expect(handEventsNeeded(snap({ state: HandState.Bet, next: { round: 1, ready: true } }), new Set([1]))).toBe(false);
    expect(handEventsNeeded(snap({ state: HandState.Bet, next: { round: 1, handId: 9n } }), new Set([1]))).toBe(false);
  });

  it('recovery shares a bot owes need the recovered seat\'s escrow (§8.11)', () => {
    expect(handEventsNeeded(snap({ state: HandState.Reveal, obligations: [ob(1, ObligationKind.Recovery)] }), new Set([1]))).toBe(true);
    expect(handEventsNeeded(snap({ state: HandState.Reveal, obligations: [ob(1, ObligationKind.Recovery, true)] }), new Set([1]))).toBe(false);
    expect(handEventsNeeded(snap({ state: HandState.Reveal, obligations: [ob(2, ObligationKind.Recovery)] }), new Set([1]))).toBe(false);
  });

  it('nothing between hands', () => {
    expect(handEventsNeeded(snap({ state: HandState.Idle, shuffleRound: 1, obligations: [ob(1, ObligationKind.ShuffleRound)] }), new Set([1]))).toBe(false);
  });
});

const PK = toChainPoint(G);
const p = (seat: number, keyed: boolean) => ({ seat, pk: keyed ? PK : ZERO_POINT });

function escrowSnap(o: { resilient?: boolean; state?: HandState; handId?: bigint; startBlock?: bigint; players: { seat: number; pk: ChainPoint }[]; next?: Partial<NextHandView> }): Snapshot {
  const hand = {
    handId: o.handId ?? 7n,
    startBlock: o.startBlock ?? 100n,
    resilient: o.resilient ?? o.players.length >= 3,
    state: o.state ?? HandState.KeyGen,
    n: o.players.length,
    players: o.players,
  } as unknown as HandView;
  const next: NextHandView | undefined = o.next && {
    handId: 8n,
    startBlock: 150n,
    n: o.players.length,
    resilient: true,
    keyMask: 0,
    round: 0,
    ready: false,
    fingerprintMatches: true,
    roster: o.players.map((x) => x.seat),
    J: ZERO_POINT,
    deckChain: '0x',
    ...o.next,
  };
  return { tableId: 1n, table: {} as never, hand, obligations: [], blockNumber: 200n, timestamp: 0n, ...(next ? { next } : {}) };
}

const three = [p(0, true), p(1, true), p(2, false)];

describe('escrowsToCheck', () => {
  it('strict and heads-up hands carry no escrows', () => {
    expect(escrowsToCheck(escrowSnap({ resilient: false, players: three }), [1, 2])).toEqual([]);
    expect(escrowsToCheck(escrowSnap({ players: [p(0, true), p(1, true)] }), [1])).toEqual([]);
  });

  it('current hand: keys on chain whose escrow goes to another bot, while a complaint can be due', () => {
    expect(escrowsToCheck(escrowSnap({ players: three }), [1, 2])).toEqual([
      { handId: 7n, dealerSeat: 0, fromBlock: 100n, prepared: false },
      { handId: 7n, dealerSeat: 1, fromBlock: 100n, prepared: false },
    ]);
    // A bot's own escrow is addressed to the others only.
    expect(escrowsToCheck(escrowSnap({ players: three }), [1])).toEqual([{ handId: 7n, dealerSeat: 0, fromBlock: 100n, prepared: false }]);
    for (const state of [HandState.Shuffle, HandState.DealHole]) expect(escrowsToCheck(escrowSnap({ state, players: three }), [1])).toHaveLength(1);
    for (const state of [HandState.Bet, HandState.Showdown]) expect(escrowsToCheck(escrowSnap({ state, players: three }), [1])).toEqual([]);
  });

  it('open resilient preparation: the prepared keys in, from its first block', () => {
    const bet = { state: HandState.Bet, players: three };
    expect(escrowsToCheck(escrowSnap({ ...bet, next: { keyMask: 0b011 } }), [2])).toEqual([
      { handId: 8n, dealerSeat: 0, fromBlock: 150n, prepared: true },
      { handId: 8n, dealerSeat: 1, fromBlock: 150n, prepared: true },
    ]);
    expect(escrowsToCheck(escrowSnap({ ...bet, next: { keyMask: 0b011, fingerprintMatches: false } }), [2])).toEqual([]);
    expect(escrowsToCheck(escrowSnap({ ...bet, next: { keyMask: 0b011, resilient: false } }), [2])).toEqual([]);
    expect(escrowsToCheck(escrowSnap({ ...bet, next: { keyMask: 0b011, handId: 0n } }), [2])).toEqual([]);
  });

  // Regression: a hand started from an adopted preparation keeps the preparation's id, dealers and
  // first block (PrepLib: h.startBlock = p.startBlock); its escrows must count as a new check, or
  // the runner reads no events, never learns the check is complete, and holds its hole shares past
  // the deadline.
  it("a hand started from the preparation is checked again: its key differs from the preparation's", () => {
    const all = [p(0, true), p(1, true), p(2, true)];
    const preparing = escrowsToCheck(escrowSnap({ state: HandState.Bet, players: all, next: { keyMask: 0b111 } }), [1, 2]);
    const adopted = escrowsToCheck(escrowSnap({ state: HandState.DealHole, handId: 8n, startBlock: 150n, players: all }), [1, 2]);
    expect(adopted.map(({ handId, dealerSeat, fromBlock }) => ({ handId, dealerSeat, fromBlock }))).toEqual(
      preparing.map(({ handId, dealerSeat, fromBlock }) => ({ handId, dealerSeat, fromBlock })),
    );
    expect(escrowCheckKey(adopted)).not.toBe(escrowCheckKey(preparing));
    expect(escrowCheckKey(adopted)).toBe(escrowCheckKey(escrowsToCheck(escrowSnap({ state: HandState.DealHole, handId: 8n, startBlock: 150n, players: all }), [1, 2])));
  });

  it('bots outside the roster check nothing', () => {
    expect(escrowsToCheck(escrowSnap({ players: three, next: { keyMask: 0b111 } }), [5])).toEqual([]);
  });
});

// A tick without logs must not forget that a complaint discarded the preparation, or the bots
// would prepare the discarded hand again.
describe('rememberDiscarded', () => {
  const complaint = (handId: bigint, prepared: boolean): Log =>
    ({
      topics: encodeEventTopics({ abi: iTrustPokerAbi, eventName: 'EscrowComplaint', args: { tableId: 1n, handId, dealerSeat: 2 } }),
      data: encodeAbiParameters([{ type: 'uint8' }, { type: 'bool' }], [0, prepared]),
    }) as unknown as Log;

  it('remembers a discarded preparation per hand through ticks without logs', () => {
    const memo = new Set<bigint>();
    expect(rememberDiscarded(memo, 7n, null)).toBe(false);
    expect(rememberDiscarded(memo, 7n, [complaint(8n, false)])).toBe(false); // about hand 8 itself
    expect(rememberDiscarded(memo, 7n, [complaint(8n, true)])).toBe(true);
    expect(rememberDiscarded(memo, 7n, null)).toBe(true);
    expect(rememberDiscarded(memo, 7n, [])).toBe(true);
    expect(rememberDiscarded(memo, 8n, null)).toBe(false); // the next hand prepares again
  });
});

describe('leaveReason', () => {
  const none = { noHuman: false, overLimit: false, lowGas: false, asked: false, stopping: false };

  it('a seated bot low on gas leaves (regression: it played on until its session key was empty, stalled the hand and was penalized)', () => {
    expect(leaveReason({ ...none, lowGas: true })).toBe('lowGas');
  });

  it('stays without a reason', () => {
    expect(leaveReason(none)).toBeNull();
  });

  it('the reasons the bot finds itself come before a pending request, so they are logged', () => {
    expect(leaveReason({ ...none, noHuman: true, lowGas: true, asked: true, stopping: true })).toBe('noHuman');
    expect(leaveReason({ ...none, overLimit: true, lowGas: true, asked: true })).toBe('overLimit');
    expect(leaveReason({ ...none, lowGas: true, asked: true, stopping: true })).toBe('lowGas');
    expect(leaveReason({ ...none, asked: true, stopping: true })).toBe('asked');
    expect(leaveReason({ ...none, stopping: true })).toBe('stopping');
  });
});
