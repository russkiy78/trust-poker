// SPDX-License-Identifier: MIT OR Apache-2.0
// Preparing the next hand end to end (PROTOCOL §6.10, scenarios N1 and N2 of §15.8) with
// real proofs: while hand 1 is in `Bet`, the players prepare the keys and the shuffle of hand 2
// through the client's planner and executor (planNext, buildNextKeyCall, buildNextShuffleCall,
// low-priority proofs, the preparation's masks); `startHand` adopts the preparation and hand 2
// starts with the deal.
//
// Run with `npm run test:e2e` (scripts/e2e.sh) or E2E_DEPLOYMENT=<deployment.json> npx vitest run --project e2e
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDeployment } from '../chain/deployment';
import type { Snapshot } from '../chain/source';
import { HandOutcome, HandState } from '../chain/types';
import { isCardId } from '../protocol/cards';
import { getCrypto } from '../protocol/crypto';
import { LocalProver } from '../prover/local';
import { deckHashOfChain } from '../protocol/shuffle';
import type { ChainPoint } from '../chain/types';
import { PriorityProver } from '../prover/priority';
import { Driver, passive, type DecodedEvent, type DriverPlayer } from './driver';

const DEPLOYMENT = process.env.E2E_DEPLOYMENT;

describe.skipIf(!DEPLOYMENT)('preparing the next hand (N1, N2), real proofs', () => {
  let d: Driver;
  let prover: LocalProver;
  let A: DriverPlayer;
  let B: DriverPlayer;
  let C: DriverPlayer;

  beforeAll(async () => {
    const parsed = parseDeployment(JSON.parse(fs.readFileSync(DEPLOYMENT!, 'utf8')));
    if (parsed.kind !== 'deployed') throw new Error(`${DEPLOYMENT}: not a deployed core`);
    prover = new LocalProver();
    const crypto = await getCrypto();
    d = new Driver(parsed.file, crypto, new PriorityProver(prover));
    d.prepareNext = true;
  });

  afterAll(async () => {
  });

  /** Seats 0, 1, 2 = Players 7, 8, 9 (A, B, C). */
  async function freshTable(): Promise<bigint> {
    A = await d.player(7);
    B = await d.player(8);
    C = await d.player(9);
    const t = await d.createTable(A, { maxSeats: 3 });
    await d.join(A, t, 0, 1000n);
    await d.join(B, t, 1, 1000n);
    await d.join(C, t, 2, 1000n);
    return t;
  }

  const chips = (s: Snapshot) => s.table.seats.reduce((a, x) => a + x.stack + x.bond, 0n);
  const handEvents = async (t: bigint, s: Snapshot) => (await d.events(t, s.hand.startBlock)).filter((e) => e.args.handId === s.hand.handId);
  const named = (evs: DecodedEvent[], name: string) => evs.filter((e) => e.name === name);

  /** Preparation steps (planNext) until none is left; returns the steps taken by type. */
  async function prepareAll(t: bigint): Promise<string[]> {
    const steps: string[] = [];
    for (let k = 0; k < 20; k++) {
      const r = await d.prepareStep(t, [A, B, C]);
      if (!r) return steps;
      steps.push(r.action.type);
    }
    throw new Error('prepareAll: step limit');
  }

  async function finish(t: bigint): Promise<Snapshot> {
    const s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Settle || x.hand.state === HandState.Idle });
    if (s.hand.state === HandState.Settle) await d.send(A, 'settle', [t]);
    return d.snapshot(t);
  }

  it('N1: hand 2 prepared during hand 1 starts with the deal; cards decode as dealt', async () => {
    const t = await freshTable();
    const before = chips(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Bet });
    const deadline = s.hand.deadline;
    expect(await prepareAll(t)).toEqual(['submitNextKey', 'submitNextKey', 'submitNextKey', 'submitNextShuffle', 'submitNextShuffle', 'submitNextShuffle']);
    s = await d.snapshot(t);
    expect(s.next?.handId).toBe(2n);
    expect(s.next?.ready).toBe(true);
    // Inv. 15: hand 1 is untouched.
    expect([s.hand.state, s.hand.deadline, s.hand.handId]).toEqual([HandState.Bet, deadline, 1n]);
    const prepBlock = s.next!.startBlock;

    s = await finish(t);
    expect(s.hand.state).toBe(HandState.Idle);
    await d.send(B, 'startHand', [t]);
    s = await d.snapshot(t);
    expect(s.hand.handId).toBe(2n);
    expect(s.hand.state).toBe(HandState.DealHole);
    expect(s.hand.startBlock).toBe(prepBlock);
    expect(s.next?.handId ?? 0n).toBe(0n);
    const evs = await handEvents(t, s);
    expect(named(evs, 'KeySubmitted')).toHaveLength(3);
    expect(named(evs, 'ShuffleRound')).toHaveLength(2);
    expect(named(evs, 'DeckFinal')).toHaveLength(1);

    s = await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Bet });
    for (const p of [A, B, C]) {
      const cards = await d.ownCards(p, s);
      expect(cards.every(isCardId), `${p.label}: ${cards}`).toBe(true);
    }
    s = await finish(t);
    expect(s.hand.state).toBe(HandState.Idle);
    const done = await handEvents(t, s);
    expect(named(done, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    expect(s.hand.board.every(isCardId)).toBe(true);
    expect(chips(s)).toBe(before);
  });

  it('N2: keys and round 0 prepared → hand 2 starts in Shuffle[1] and runs as usual', async () => {
    const t = await freshTable();
    await d.send(A, 'startHand', [t]);
    await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Bet });
    // Only A's prepared round: B and C prepare their keys, then nobody else shuffles.
    for (let k = 0; k < 4; k++) await d.prepareStep(t, [A, B, C]);
    let s = await d.snapshot(t);
    expect([s.next?.keyMask, s.next?.round]).toEqual([7, 1]);
    // Hand 1 ends without further preparation: the designated contender's draw at every reveal
    // (PROTOCOL §6.11) leaves the driver idle for a moment, in which B and C would prepare.
    d.prepareNext = false;
    try {
      s = await finish(t);
    } finally {
      d.prepareNext = true;
    }
    await d.send(C, 'startHand', [t]);
    s = await d.snapshot(t);
    expect([s.hand.state, s.hand.shuffleRound]).toEqual([HandState.Shuffle, 1]);
    const lastRound = (await handEvents(t, s)).filter((e) => e.name === 'ShuffleRound').at(-1)?.args.deck as ChainPoint[];
    expect(s.hand.deckChain).toBe(deckHashOfChain(lastRound));
    s = await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Bet });
    for (const p of [A, B, C]) expect((await d.ownCards(p, s)).every(isCardId)).toBe(true);
    s = await finish(t);
    expect(s.hand.state).toBe(HandState.Idle);
  });
});
