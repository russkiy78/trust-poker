// SPDX-License-Identifier: MIT OR Apache-2.0
// Resilient tables end to end (PROTOCOL §6.13, §8.10, §8.11; scenarios V1, V2, V11 and E1 of §15)
// with real proofs: three identities on a 3-seat resilient table, escrows at KeyGen, one failed
// seat whose shares the two others supply (share proofs for P = λ_j·P_ij), the hand completes on its
// own deck; and a dealer whose escrow share is wrong, complained about by the recipient's automation.
//
// Run with `npm run test:e2e` (scripts/e2e.sh) or E2E_DEPLOYMENT=<deployment.json> npx vitest run --project e2e
import fs from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseDeployment } from '../chain/deployment';
import type { Snapshot } from '../chain/source';
import { Action, HandOutcome, HandState, NONE, ObligationKind, Street, TableMode } from '../chain/types';
import { holeIndices, isCardId } from '../protocol/cards';
import { R } from '../protocol/constants';
import { fromChainPoint, getCrypto, toChainPoint } from '../protocol/crypto';
import { proofContext } from '../protocol/ctx';
import { buildKeyEscrow, escrowRecipients, rosterIndexToSlot } from '../protocol/escrow';
import { keyProof } from '../protocol/keyproof';
import { LocalProver } from '../prover/local';
import { Driver, passive, type BetPolicy, type DecodedEvent, type DriverPlayer } from './driver';

const DEPLOYMENT = process.env.E2E_DEPLOYMENT;

describe.skipIf(!DEPLOYMENT)('resilient table, 3 players, one failed seat recovered (V1, V2, V11, V14, E1), real proofs', () => {
  let d: Driver;
  let prover: LocalProver;
  let A: DriverPlayer;
  let B: DriverPlayer;
  let C: DriverPlayer;

  beforeAll(async () => {
    const parsed = parseDeployment(JSON.parse(fs.readFileSync(DEPLOYMENT!, 'utf8')));
    if (parsed.kind !== 'deployed') throw new Error(`${DEPLOYMENT}: not a deployed core`);
    prover = new LocalProver();
    d = new Driver(parsed.file, await getCrypto(), prover);
  });

  // A scenario that kept a client offline must not leave it offline for the next one.
  afterEach(() => {
    for (const p of [A, B, C]) if (p) p.switches.offline = false;
  });

  afterAll(() => {
    const rs = prover?.history.filter((r) => r.job === 'escrow') ?? [];
    console.info(`[e2e resilient] escrows: ${rs.length}, avg ${(rs.reduce((a, r) => a + r.totalMs, 0) / Math.max(rs.length, 1)).toFixed(0)} ms`);
  });

  /** Seats 0, 1, 2 = Players 4, 5, 6 (A, B, C); first hand: A button, B small blind, C big blind. */
  async function freshTable(buyIns: [bigint, bigint, bigint] = [1000n, 1000n, 1000n]): Promise<bigint> {
    A = await d.player(4);
    B = await d.player(5);
    C = await d.player(6);
    // The default mode; named so the scenario does not depend on it.
    const t = await d.createTable(A, { maxSeats: 3, mode: TableMode.Resilient });
    await d.join(A, t, 0, buyIns[0]);
    await d.join(B, t, 1, buyIns[1]);
    await d.join(C, t, 2, buyIns[2]);
    return t;
  }

  // Stacks + bonds: the offender's P_mid is shared by the other two at the end of the hand
  // (PROTOCOL §10.4), so it stays at the table.
  const chips = (s: Snapshot) => s.table.seats.reduce((a, x) => a + x.stack + x.bond, 0n);
  const handEvents = async (t: bigint, s: Snapshot) => (await d.events(t, s.hand.startBlock)).filter((e) => e.args.handId === s.hand.handId);
  const named = (evs: DecodedEvent[], name: string) => evs.filter((e) => e.name === name);

  async function settle(t: bigint): Promise<Snapshot> {
    expect((await d.snapshot(t)).hand.state).toBe(HandState.Settle);
    await d.send(A, 'settle', [t]);
    return d.snapshot(t);
  }

  /** Every helper's copy of the recovered seat's escrow hashes to the core's escrow hash. */
  async function checkEscrowHash(t: bigint, recovered: number, helpers: DriverPlayer[]) {
    const snap = await d.snapshot(t);
    const logs = await d.source.readHandEvents(t, snap.hand.startBlock);
    const onChain = snap.hand.players.find((p) => p.seat === recovered)!.escrowHash;
    for (const h of helpers) expect(d.escrowShares(h, snap, logs).shares.get(recovered)?.hash).toBe(onChain);
  }

  /**
   * `offline` stops; the others deliver what their phase allows; `caller` times the reveal out. The
   * offline client stays away for the rest of the hand unless `back`: a client that comes back
   * while its recovery runs sends its own shares late and ends the recovery (§8.11).
   */
  async function failAtTimeout(t: bigint, offline: DriverPlayer, caller: DriverPlayer, bet: BetPolicy, state: HandState, back = false): Promise<Snapshot> {
    offline.switches.offline = true;
    const stalled = await d.run(t, [A, B, C], { bet });
    expect(stalled.hand.state).toBe(state);
    await d.passDeadline(t);
    await d.send(caller, 'timeout', [t]);
    offline.switches.offline = !back;
    return d.snapshot(t);
  }

  /**
   * The common end of a recovered hand: one offender with P_mid, shared by the two others.
   * `foldedNow`: the failure folded the offender (false when it had folded before, §8.6).
   */
  function expectRecovered(evs: DecodedEvent[], recovered: number, helpers: number[], foldedNow: boolean) {
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty, e.args.folded])).toEqual([[recovered, 50n, foldedNow]]);
    expect(named(evs, 'RecoveryStarted').map((e) => Number(e.args.recoveredSeat))).toEqual([recovered]);
    expect(named(evs, 'RecoverySharesSubmitted').map((e) => [Number(e.args.seat), Number(e.args.recoveredSeat)]).sort()).toEqual(helpers.map((h) => [h, recovered]));
    expect(named(evs, 'RedealStarted')).toEqual([]); // the hand's own deck
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    expect(named(evs, 'PenaltiesShared').map((e) => [e.args.amount, (e.args.seats as number[]).map(Number).sort()])).toEqual([[50n, helpers]]);
  }

  it('V1: a folded unreleased player misses its release → recovered seat, the flop opens from the first deck', async () => {
    const t = await freshTable();
    const before = chips(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Bet });
    expect(s.hand.resilient).toBe(true);
    expect(s.hand.players.every((p) => p.escrowHash !== `0x${'0'.repeat(64)}`)).toBe(true);
    expect(s.hand.toAct).toBe(0); // A (button) first preflop with three players
    // A lets its action clock run out: a timed-out fold carries no release shares (§7.6).
    await d.passDeadline(t);
    await d.send(B, 'timeout', [t]);
    s = await d.snapshot(t);
    expect([s.hand.players[0]!.folded, s.hand.players[0]!.released, s.hand.players[0]!.penalized]).toEqual([true, false, false]);
    s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Reveal });
    const cardsB = await d.ownCards(B, s);
    const cardsC = await d.ownCards(C, s);
    s = await failAtTimeout(t, A, B, passive, HandState.Reveal);
    expect(s.hand.recoveredSeat).toBe(0);
    expect(s.hand.deckGen).toBe(0);
    expect(s.hand.designating).toBe(false); // two contenders
    await checkEscrowHash(t, 0, [B, C]);
    s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Settle });
    expect(s.hand.board.every(isCardId)).toBe(true);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expectRecovered(evs, 0, [1, 2], false);
    // The turn and the river needed no recovery shares: one recovery transaction per helper.
    expect(named(evs, 'RecoverySharesSubmitted')).toHaveLength(2);
    const shown = new Map(named(evs, 'CardRevealed').map((e) => [Number(e.args.deckIndex), Number(e.args.cardId)]));
    expect(holeIndices(3, 1).map((i) => shown.get(i))).toEqual(cardsB);
    expect(holeIndices(3, 2).map((i) => shown.get(i))).toEqual(cardsC);
    for (const i of holeIndices(3, 0)) expect(shown.has(i)).toBe(false); // the recovered seat's cards stay hidden
    expect(chips(done)).toBe(before);
  });

  it('V2: an active player misses its flop shares → folded, P_mid; its shares recovered, the hand goes on heads-up', async () => {
    const t = await freshTable();
    const before = chips(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Reveal });
    expect(s.hand.street).toBe(Street.Flop);
    expect(s.hand.designating).toBe(true); // three contenders
    const cardsA = await d.ownCards(A, s);
    const cardsB = await d.ownCards(B, s);
    s = await failAtTimeout(t, C, A, passive, HandState.Reveal);
    const c = s.hand.players[2]!;
    expect([c.folded, c.penalized]).toEqual([true, true]);
    expect([s.hand.recoveredSeat, s.hand.deckGen]).toEqual([2, 0]);
    expect([s.hand.designating, s.hand.designatedSeat]).toEqual([false, NONE]); // the designation lapses
    await checkEscrowHash(t, 2, [A, B]);
    s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Settle });
    const board = [...s.hand.board];
    expect(board.every(isCardId)).toBe(true);
    expect(new Set([...board, ...cardsA, ...cardsB]).size).toBe(9);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expectRecovered(evs, 2, [0, 1], true);
    for (const e of named(evs, 'PotAwarded')) expect((e.args.winners as number[]).every((w) => w === 0 || w === 1)).toBe(true);
    const shown = new Map(named(evs, 'CardRevealed').map((e) => [Number(e.args.deckIndex), Number(e.args.cardId)]));
    expect(holeIndices(3, 0).map((i) => shown.get(i))).toEqual(cardsA);
    expect(holeIndices(3, 1).map((i) => shown.get(i))).toEqual(cardsB);
    expect(chips(done)).toBe(before);
  });

  it('V14 (e2e): the recovered seat comes back while its recovery runs and sends its own shares late; the recovery ends', async () => {
    const t = await freshTable();
    const before = chips(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    let s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Reveal });
    expect(s.hand.street).toBe(Street.Flop);
    s = await failAtTimeout(t, C, A, passive, HandState.Reveal, true);
    expect([s.hand.recoveredSeat, s.hand.deckGen]).toEqual([2, 0]);
    // C's client alone: its late shares end the recovery before any helper sends one.
    s = await d.run(t, [C], { bet: passive, until: (x) => x.obligations.every((o) => o.kind !== ObligationKind.Recovery) });
    expect(s.obligations.some((o) => o.kind === ObligationKind.Recovery)).toBe(false);
    expect(s.hand.recoveredSeat).toBe(2); // kept for the rest of the hand
    s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Settle });
    expect(s.hand.board.every(isCardId)).toBe(true);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty, e.args.folded])).toEqual([[2, 50n, true]]);
    expect(named(evs, 'RecoveryStarted').map((e) => Number(e.args.recoveredSeat))).toEqual([2]);
    expect(named(evs, 'RecoverySharesSubmitted')).toEqual([]);
    expect(named(evs, 'RedealStarted')).toEqual([]); // the first deck
    // C's late shares: every community card of the first deck, after the failure.
    const n = 3;
    const community = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
    const late = named(evs, 'SharesSubmitted').filter((e) => Number(e.args.seat) === 2 && e.block > named(evs, 'RecoveryStarted')[0]!.block);
    expect(late.map((e) => (e.args.cards as number[]).map(Number).sort((x, y) => x - y))).toEqual([community]);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    expect(chips(done)).toBe(before);
  });

  it('V11: Runout with three all-in players; one misses its board shares → recovered, the board completes, the hands are shown', async () => {
    const t = await freshTable([100n, 100n, 100n]);
    const before = chips(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);
    const shove: BetPolicy = (snap, p, me) => {
      const stack = snap.table.seats[me.seat]!.stack;
      return p === A ? { action: Action.RaiseTo, raiseTo: me.streetAmount + stack } : { action: Action.Call };
    };
    let s = await d.run(t, [A, B, C], { bet: shove, until: (x) => x.hand.state === HandState.Runout });
    expect(s.hand.runoutStep).toBe(1);
    expect(s.hand.players.every((p) => p.allIn)).toBe(true);
    s = await failAtTimeout(t, B, C, shove, HandState.Runout);
    expect([s.hand.state, s.hand.runoutStep, s.hand.recoveredSeat]).toEqual([HandState.Runout, 1, 1]);
    expect(s.hand.players[1]!.folded).toBe(true); // it forfeits its claim; its chips stay in the pot
    await checkEscrowHash(t, 1, [A, C]);
    const steps: number[] = [];
    s = await d.run(t, [A, B, C], {
      bet: shove,
      until: (x) => {
        if (x.hand.state === HandState.Runout && !steps.includes(x.hand.runoutStep)) steps.push(x.hand.runoutStep);
        return x.hand.state === HandState.Settle;
      },
    });
    expect(steps).toContain(2);
    expect(s.hand.board.every(isCardId)).toBe(true);
    const done = await settle(t);
    const evs = await handEvents(t, done);
    expectRecovered(evs, 1, [0, 2], true);
    const revealed = new Set(named(evs, 'CardRevealed').map((e) => Number(e.args.deckIndex)));
    for (const i of [...holeIndices(3, 0), ...holeIndices(3, 2)]) expect(revealed.has(i), `deck ${i}`).toBe(true);
    for (const i of holeIndices(3, 1)) expect(revealed.has(i), `deck ${i}`).toBe(false);
    expect(chips(done)).toBe(before);
  });

  it('E1 (e2e): a wrong escrow share is complained about by its recipient; the dealer pays P_pre, the hand is cancelled', async () => {
    const t = await freshTable();
    await d.send(A, 'startHand', [t]);
    let s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.KeyGen);
    // A (seat 0, roster 0) escrows its board key with a wrong share for B (roster 1), as a cheating client would.
    const keys = d.handKeys(A, s)!;
    const board = keys.board!;
    const encPks = escrowRecipients(3, 0).map((r) => fromChainPoint(s.table.seats[s.hand.players[r.rosterIndex]!.seat]!.encPk));
    const at = { chainId: d.chainId, core: d.core, tableId: t, handId: s.hand.handId, seat: 0, owner: A.id.owner.address };
    const ctxDealer = proofContext({ domain: 'escrow', ...at });
    const w = buildKeyEscrow(d.crypto, { ctxDealer, sk: board.sk, n: 3, selfIndex: 0, encPks });
    const slot = rosterIndexToSlot(1, 0);
    const escrow = { ...w.escrow, ct: w.escrow.ct.map((x, k) => (k === slot ? (x + 1n) % R : x)) };
    await d.send(A, 'submitKey', [
      t,
      {
        pk: toChainPoint(keys.hand.pk),
        pkProof: keyProof(proofContext({ domain: 'hand', ...at }), keys.hand.sk),
        bpk: toChainPoint(board.pk),
        bpkProof: keyProof(ctxDealer, board.sk),
        escrow,
      },
    ]);
    const bondA = s.table.seats[0]!.bond;
    // Everyone's automation from here: B checks A's escrow, finds its share wrong and complains
    // before anything else (C's share of the same escrow is fine).
    s = await d.run(t, [A, B, C], { until: (x) => x.hand.state === HandState.Idle });
    expect(s.hand.state).toBe(HandState.Idle);
    const evs = await d.events(t, 0n);
    const complaints = named(evs, 'EscrowComplaint');
    expect(complaints).toHaveLength(1);
    expect(complaints[0]!.args).toMatchObject({ dealerSeat: 0, complainerSeat: 1, prepared: false });
    expect(named(evs, 'HandEnded').at(-1)!.args.outcome).toBe(HandOutcome.CancelledPreDeal);
    expect(s.table.seats[0]!.bond).toBe(bondA - s.table.params.penalties.pre);
    expect(s.table.seats[0]!.strikes).toBe(1);
    expect(s.table.seats[1]!.strikes + s.table.seats[2]!.strikes).toBe(0);
  });
});
