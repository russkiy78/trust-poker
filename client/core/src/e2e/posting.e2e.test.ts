// SPDX-License-Identifier: MIT OR Apache-2.0
// Posting to enter end to end (PROTOCOL §5 rule 5a, scenarios P13 and P10 of §15.1) with real
// proofs: a heads-up table, a third player joins and turns on `postToEnter`; the next hand deals it
// in with the big blind live and the small blind dead, the client automation plays the hand of
// three, and the chips add up with the dead blind in the pot.
//
// Run with `npm run test:e2e` (scripts/e2e.sh) or E2E_DEPLOYMENT=<deployment.json> npx vitest run --project e2e
import fs from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseDeployment } from '../chain/deployment';
import type { Snapshot } from '../chain/source';
import { HandState } from '../chain/types';
import { isCardId } from '../protocol/cards';
import { getCrypto } from '../protocol/crypto';
import { LocalProver } from '../prover/local';
import { Driver, passive, type DriverPlayer } from './driver';

const DEPLOYMENT = process.env.E2E_DEPLOYMENT;

describe.skipIf(!DEPLOYMENT)('posting to enter (P10, P13), real proofs', () => {
  let d: Driver;

  beforeAll(async () => {
    const parsed = parseDeployment(JSON.parse(fs.readFileSync(DEPLOYMENT!, 'utf8')));
    if (parsed.kind !== 'deployed') throw new Error(`${DEPLOYMENT}: not a deployed core`);
    d = new Driver(parsed.file, await getCrypto(), new LocalProver());
  });

  const chips = (s: Snapshot) => s.table.seats.reduce((a, x) => a + x.stack + x.bond, 0n);

  async function finish(t: bigint, players: DriverPlayer[]): Promise<Snapshot> {
    const s = await d.run(t, players, { bet: passive, until: (x) => x.hand.state === HandState.Settle || x.hand.state === HandState.Idle });
    if (s.hand.state === HandState.Settle) await d.send(players[0]!, 'settle', [t]);
    return d.snapshot(t);
  }

  it('P13: heads-up plus a poster → a hand of three with the heads-up positions; both blinds paid, chips add up', async () => {
    const A = await d.player(4);
    const B = await d.player(5);
    const C = await d.player(6);
    const t = await d.createTable(A, { maxSeats: 4 });
    await d.join(A, t, 0, 1000n);
    await d.join(B, t, 2, 1000n);
    // Hand 1: button/SB 0, BB 2.
    await d.send(A, 'startHand', [t]);
    let s = await finish(t, [A, B]);
    expect(s.hand.state).toBe(HandState.Idle);

    // C sits between them; the big blind goes to seat 0 next, so C would wait without posting.
    await d.join(C, t, 1, 1000n);
    await d.send(C, 'postToEnter', [t, true]);
    s = await d.snapshot(t);
    expect(s.table.seats[1]!.postToEnter).toBe(true);
    const before = chips(s);
    const { smallBlind: sb, bigBlind: bb } = s.table.params;

    await d.send(B, 'startHand', [t]);
    s = await d.snapshot(t);
    expect(s.hand.players.map((p) => p.seat)).toEqual([0, 1, 2]);
    expect([s.hand.bbSeat, s.hand.sbSeat, s.hand.buttonSeat]).toEqual([0, 2, 2]);
    const poster = s.hand.players.find((p) => p.seat === 1)!;
    expect(poster.posted).toBe(true);
    expect(poster.contribution).toBe(bb);
    expect(s.hand.pot).toBe(sb + bb + bb + sb);
    expect(s.table.seats[1]!.established).toBe(true);
    expect(s.table.seats[1]!.postToEnter).toBe(false);

    s = await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Bet });
    for (const p of [A, B, C]) expect((await d.ownCards(p, s)).every(isCardId)).toBe(true);
    s = await finish(t, [A, B, C]);
    expect(s.hand.state).toBe(HandState.Idle);
    expect(chips(s)).toBe(before);

    // Hand 3 rotates from the heads-up positions: BB 1 (the former poster), SB 0, button 2; nobody posts.
    await d.send(A, 'startHand', [t]);
    s = await d.snapshot(t);
    expect([s.hand.bbSeat, s.hand.sbSeat, s.hand.buttonSeat]).toEqual([1, 0, 2]);
    expect(s.hand.players.some((p) => p.posted)).toBe(false);
    expect(s.hand.pot).toBe(sb + bb);
    s = await finish(t, [A, B, C]);
    expect(chips(s)).toBe(before);
  });
});
