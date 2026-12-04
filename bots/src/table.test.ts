// SPDX-License-Identifier: UNLICENSED
// When the table runner reads the hand's events: only for the input deck of a shuffle round r ≥ 1
// a bot owes, of the hand's deck or of a new deck (PROTOCOL §9.2), or of a prepared round of
// the next hand (§6.10).
import { describe, expect, it } from 'vitest';
import { HandState, ObligationKind, RedealStep, ZERO_POINT, type HandView, type NextHandView, type Obligation, type Snapshot } from '@trust-poker/core';
import { handEventsNeeded } from './table';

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

  it('nothing between hands', () => {
    expect(handEventsNeeded(snap({ state: HandState.Idle, shuffleRound: 1, obligations: [ob(1, ObligationKind.ShuffleRound)] }), new Set([1]))).toBe(false);
  });
});
