// SPDX-License-Identifier: MIT OR Apache-2.0
// docs/TEST_UI.md §10, rows 1–9, automated against a real local deployment with real proofs
// (Σ-protocols and Bayer–Groth shuffles on BLS12-381): two identities
// (Player 1 = seat 0, Player 2 = seat 1), the planner/executor/chain code of the UI, LocalProver
// instead of the Web Worker.
//
// Run with `npm run test:e2e` (scripts/e2e.sh: anvil + Deploy.s.sol + this file), or against
// a running deployment: E2E_DEPLOYMENT=public/deployment.json npx vitest run --project e2e
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDeployment } from '../chain/deployment';
import { readOpenTables, readTableInfos } from '../chain/lobby';
import type { Snapshot } from '../chain/source';
import { Action, HandOutcome, HandState, SeatStatus, Street } from '../chain/types';
import { communityIndices, holeIndices, isCardId } from '../protocol/cards';
import { getCrypto } from '../protocol/crypto';
import { Driver, passive, type DecodedEvent, type DriverPlayer } from './driver';
import { LocalProver } from '../prover/local';

const DEPLOYMENT = process.env.E2E_DEPLOYMENT;
const BUY_IN = 1000n;

if (!DEPLOYMENT) console.warn('[e2e] SKIPPED: set E2E_DEPLOYMENT (npm run test:e2e starts anvil and deploys)');

describe.skipIf(!DEPLOYMENT)('test UI checklist (TEST_UI §10 rows 1–9), heads-up, real proofs', () => {
  let d: Driver;
  let prover: LocalProver;
  let A: DriverPlayer;
  let B: DriverPlayer;
  const timings: string[] = [];

  beforeAll(async () => {
    const parsed = parseDeployment(JSON.parse(fs.readFileSync(DEPLOYMENT!, 'utf8')));
    if (parsed.kind !== 'deployed') throw new Error(`${DEPLOYMENT}: not a deployed core`);
    const crypto = await getCrypto();
    prover = new LocalProver();
    d = new Driver(parsed.file, crypto, prover);
  });

  afterAll(async () => {
    for (const job of ['shufflePrep', 'shuffle', 'shares'] as const) {
      const rs = prover?.history.filter((r) => r.job === job) ?? [];
      if (rs.length) timings.push(`${job}: ${rs.length} jobs, avg ${(rs.reduce((a, r) => a + r.totalMs, 0) / rs.length).toFixed(0)} ms`);
    }
    console.info(`[e2e] ${timings.join('\n[e2e] ')}`);
  });

  /** Fresh public heads-up table (SB 5 / BB 10, bond 100) with A in seat 0, B in seat 1. */
  async function freshTable(): Promise<bigint> {
    A = await d.player(1);
    B = await d.player(2);
    const t = await d.createTable(A);
    await d.join(A, t, 0, BUY_IN);
    await d.join(B, t, 1, BUY_IN);
    return t;
  }

  // Stacks + bonds. A penalty is shared at the end of its hand among the players not penalized
  // (PROTOCOL §10.4), so it stays at the table: a hand with one offender ends with `before`.
  const chipsOnTable = (s: Snapshot) => s.table.seats.reduce((a, x) => a + x.stack + x.bond, 0n);
  const handEvents = async (t: bigint, s: Snapshot) => (await d.events(t, s.hand.startBlock)).filter((e) => e.args.handId === s.hand.handId);
  const named = (evs: DecodedEvent[], name: string) => evs.filter((e) => e.name === name);
  const holeReveals = (evs: DecodedEvent[], n: number) =>
    named(evs, 'CardRevealed').filter((e) => Number(e.args.deckIndex) < 2 * n);

  async function settle(t: bigint): Promise<Snapshot> {
    const s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Settle);
    await d.send(A, 'settle', [t]);
    const after = await d.snapshot(t);
    expect(after.hand.state).toBe(HandState.Idle);
    return after;
  }

  async function timeoutBy(t: bigint, who: DriverPlayer) {
    await d.passDeadline(t);
    await d.send(who, 'timeout', [t]);
  }

  it('rows 1 + 3: full hand to showdown (T6); reload mid-hand recovers hole cards; chips add up', async () => {
    const t = await freshTable();
    const before = chipsOnTable(await d.snapshot(t));
    const t0 = performance.now();
    await d.send(A, 'startHand', [t]);
    // Row 3: at the first betting round, a "reloaded" tab (fresh master derivation, no memory)
    // recomputes its hole cards from card() + sk.
    let s = await d.run(t, [A, B], { until: (x) => x.hand.state === HandState.Bet });
    const reloadA = await d.player(1);
    const reloadB = await d.player(2);
    const cardsA = await d.ownCards(reloadA, s);
    const cardsB = await d.ownCards(reloadB, s);
    expect([...cardsA, ...cardsB].every(isCardId)).toBe(true);
    expect(new Set([...cardsA, ...cardsB]).size).toBe(4);
    s = await d.run(t, [A, B], { bet: passive, until: (x) => x.hand.state === HandState.Settle });
    expect(s.hand.board.every(isCardId)).toBe(true);
    const done = await settle(t);
    timings.push(`row 1 hand (start → settle): ${((performance.now() - t0) / 1000).toFixed(0)} s`);
    const evs = await handEvents(t, done);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    expect(named(evs, 'PotAwarded').length).toBeGreaterThan(0);
    // Hole cards revealed at settlement equal what each owner computed privately.
    const shown = new Map(holeReveals(evs, 2).map((e) => [Number(e.args.deckIndex), Number(e.args.cardId)]));
    expect(holeIndices(2, 0).map((i) => shown.get(i))).toEqual(cardsA);
    expect(holeIndices(2, 1).map((i) => shown.get(i))).toEqual(cardsB);
    expect(chipsOnTable(done)).toBe(before);
  });

  it('lobby views (PROTOCOL §4.6): the table is listed with its owners from the first join to the last leave; its summary', async () => {
    A = await d.player(1);
    B = await d.player(2);
    const pc = d.clients.publicClient;
    const t = await d.createTable(A, { name: 'e2e lobby', chat: true });
    const listed = async () => (await readOpenTables(pc, d.core, 1n)).tables.filter((x) => x.tableId === t);
    expect(await listed()).toHaveLength(0);
    await d.join(A, t, 0, BUY_IN);
    await d.join(B, t, 1, BUY_IN);
    const [rec] = await listed();
    expect(rec!.seats.slice(0, 2).map((s) => s.owner)).toEqual([A.id.owner.address, B.id.owner.address]);
    expect([rec!.state, rec!.chat, rec!.isPrivate]).toEqual([HandState.Idle, true, false]);
    // Pages of one record each, read at one block, still list every open table once.
    const all = (await readOpenTables(pc, d.core, 1n)).tables.map((x) => x.tableId);
    expect(new Set(all).size).toBe(all.length);
    const [info] = await readTableInfos(pc, d.core, [t]);
    expect(info!.name).toBe('e2e lobby');
    expect(info!.maxSeats).toBe(2);
    expect(info!.createdBlock).toBeGreaterThan(0n);
    expect(info!.host).toBe(A.id.owner.address);
    await d.send(A, 'leaveTable', [t]);
    expect(await listed()).toHaveLength(1);
    await d.send(B, 'leaveTable', [t]);
    expect(await listed()).toHaveLength(0);
  });

  it('row 2: fold preflop with release shares; winner\'s cards never shown (B8)', async () => {
    const t = await freshTable();
    const before = chipsOnTable(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B], { until: (x) => x.hand.state === HandState.Bet });
    // Heads-up preflop: seat 0 (button / SB) acts first and folds, carrying release shares.
    await d.act(A, s, { action: Action.Fold });
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Settle);
    expect(s.hand.players[0]!.released).toBe(true);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expect(holeReveals(evs, 2)).toHaveLength(0);
    expect(named(evs, 'PotAwarded').every((e) => (e.args.winners as number[]).join() === '1')).toBe(true);
    expect(chipsOnTable(done)).toBe(before);
    expect(done.table.seats[1]!.stack).toBe(BUY_IN + 5n);
  });

  it('row 4: missed KeyGen → timeout cancels, P_pre, offender sits out (F1)', async () => {
    const t = await freshTable();
    B.switches.autoProtocol = false;
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B]);
    expect(s.hand.state).toBe(HandState.KeyGen);
    await timeoutBy(t, A);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Idle);
    const evs = await handEvents(t, s);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.CancelledPreDeal);
    const pen = named(evs, 'OffenderPenalized');
    expect(pen.map((e) => [Number(e.args.seat), e.args.penalty])).toEqual([[1, 10n]]);
    expect(named(evs, 'PenaltiesShared').map((e) => [e.args.amount, (e.args.seats as number[]).map(Number)])).toEqual([[10n, [0]]]);
    expect(s.table.seats[0]!.stack).toBe(BUY_IN + 10n); // blinds returned, and B's P_pre as A's share
    expect(s.table.seats[1]!.status).toBe(SeatStatus.SittingOut);
    expect(s.table.seats[1]!.bond).toBe(90n); // P_pre taken from the bond
  });

  it('row 5a: missed shuffle round → cancel, P_pre (F2)', async () => {
    const t = await freshTable();
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B], { until: (x) => x.hand.state === HandState.Shuffle });
    B.switches.autoProtocol = false;
    s = await d.run(t, [A, B]); // A proves round 0; B (round 1) does nothing
    expect([s.hand.state, s.hand.shuffleRound]).toEqual([HandState.Shuffle, 1]);
    await timeoutBy(t, A);
    s = await d.snapshot(t);
    const evs = await handEvents(t, s);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.CancelledPreDeal);
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty])).toEqual([[1, 10n]]);
  });

  it('row 5b: missed DealHole → cancel, P_deal (F5)', async () => {
    const t = await freshTable();
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B], { until: (x) => x.hand.state === HandState.DealHole });
    B.switches.autoProtocol = false;
    s = await d.run(t, [A, B]);
    expect(s.hand.state).toBe(HandState.DealHole);
    await timeoutBy(t, A);
    s = await d.snapshot(t);
    const evs = await handEvents(t, s);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.CancelledPreDeal);
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty])).toEqual([[1, 20n]]);
  });

  it('row 6: Offline on the flop reveal → opponent calls timeout and wins the pot (D1)', async () => {
    const t = await freshTable();
    const before = chipsOnTable(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B], { bet: passive, until: (x) => x.hand.state === HandState.Reveal });
    expect(s.hand.street).toBe(Street.Flop);
    B.switches.offline = true;
    s = await d.run(t, [A, B], { bet: passive });
    expect(s.hand.state).toBe(HandState.Reveal);
    await timeoutBy(t, A);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Settle);
    // PROTOCOL §8.6: the offender folds; one player left, it wins without revealing.
    expect(s.hand.players[1]!.folded && s.hand.players[1]!.penalized).toBe(true);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty, e.args.folded])).toEqual([[1, 50n, true]]);
    expect(named(evs, 'PotAwarded').every((e) => (e.args.winners as number[]).join() === '0')).toBe(true);
    expect(named(evs, 'PenaltiesShared').map((e) => [e.args.amount, (e.args.seats as number[]).map(Number)])).toEqual([[50n, [0]]]);
    expect(done.table.seats[0]!.stack).toBe(BUY_IN + 10n + 50n); // won B's big blind, and B's P_mid as A's share
    expect(chipsOnTable(done)).toBe(before); // the penalty stayed at the table
  });

  it('row 7: both all-in preflop → runout, every card shown (B11)', async () => {
    const t = await freshTable();
    const before = chipsOnTable(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    const shove = (s: Snapshot, p: DriverPlayer) => {
      const me = s.hand.players[s.hand.toAct]!;
      const stack = s.table.seats[me.seat]!.stack;
      return p === A ? { action: Action.RaiseTo, raiseTo: me.streetAmount + stack } : { action: Action.Call };
    };
    let s = await d.run(t, [A, B], { bet: shove, until: (x) => x.hand.state === HandState.Settle });
    expect(s.hand.players.every((p) => p.allIn)).toBe(true);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    const revealed = new Set(named(evs, 'CardRevealed').map((e) => Number(e.args.deckIndex)));
    for (const i of [...communityIndices(2), ...holeIndices(2, 0), ...holeIndices(2, 1)]) expect(revealed.has(i), `deck ${i}`).toBe(true);
    expect(named(evs, 'StateChanged').some((e) => e.args.state === HandState.Runout)).toBe(true);
    expect(chipsOnTable(done)).toBe(before);
  });

  it('row 8: muck at showdown → the other player wins without revealing (T5)', async () => {
    const t = await freshTable();
    A.switches.autoReveal = false;
    B.switches.autoReveal = false;
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B], { bet: passive, until: (x) => x.hand.state === HandState.Showdown });
    await d.send(B, 'muck', [t, s.hand.handId]);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Settle);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expect(named(evs, 'Mucked').map((e) => [Number(e.args.seat), e.args.forced])).toEqual([[1, false]]);
    expect(holeReveals(evs, 2)).toHaveLength(0);
    expect(named(evs, 'PotAwarded').every((e) => (e.args.winners as number[]).join() === '0')).toBe(true);
  });

  it('row 9a: action clock expires facing a bet → fold, sitOutNext, no penalty (B9)', async () => {
    const t = await freshTable();
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B], { until: (x) => x.hand.state === HandState.Bet });
    expect(s.hand.toAct).toBe(0); // SB facing the big blind
    await timeoutBy(t, B);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Settle);
    const evs = await handEvents(t, s);
    expect(named(evs, 'ActionTaken').map((e) => [Number(e.args.seat), e.args.action, e.args.timedOut])).toEqual([[0, Action.Fold, true]]);
    expect(named(evs, 'OffenderPenalized')).toHaveLength(0);
    const done = await settle(t);
    expect(done.table.seats[0]!.status).toBe(SeatStatus.SittingOut);
  });

  it('row 9b: action clock expires with check available → check (B10)', async () => {
    const t = await freshTable();
    await d.send(A, 'startHand', [t]);
    // Preflop passive; on the flop B (big blind) acts first and lets the clock run.
    let s = await d.run(t, [A, B], { bet: passive, until: (x) => x.hand.state === HandState.Bet && x.hand.street === Street.Flop });
    expect(s.hand.toAct).toBe(1);
    await timeoutBy(t, A);
    s = await d.snapshot(t);
    const evs = await handEvents(t, s);
    const timedOut = named(evs, 'ActionTaken').filter((e) => e.args.timedOut);
    expect(timedOut.map((e) => [Number(e.args.seat), e.args.action])).toEqual([[1, Action.Check]]);
    expect([s.hand.state, s.hand.toAct]).toEqual([HandState.Bet, 0]);
    s = await d.run(t, [A, B], { bet: passive, until: (x) => x.hand.state === HandState.Settle });
    await settle(t);
  });
});
