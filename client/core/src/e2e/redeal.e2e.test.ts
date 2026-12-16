// SPDX-License-Identifier: MIT OR Apache-2.0
// A new deck after a community failure end to end (PROTOCOL §9, scenarios R1, R12 and R13 of
// §15.10) with real proofs, on strict tables (a resilient table recovers a first failure, §8.10).
//
// R1: three players reach the flop, where the contenders' shares wait for the designated
// contender's draw (§6.11); one player goes offline and misses its flop shares; the timeout folds
// it with P_mid and starts `Redeal`. The two players left make the new deck through the client's
// planner and executor (submitReencrypt, submitRedeal, submitBlinds, submitOpenings), the flop
// comes from the new deck, betting goes on and the first deck's hole cards decide at the showdown.
//
// R12: four players; one folds before the flop, then an active player misses its flop shares. The
// folded client takes part in the new deck on its own: it re-encrypts its hole cards, does not
// shuffle, blinds and opens, and releases the new deck's cards in the phase A after the exclusion;
// its hole cards never come on the board.
//
// R13: as R12, but the folded holder is offline and misses the re-encryption: P_mid, it stays
// folded, and a second new deck among the two players left completes the hand.
//
// Run with `npm run test:e2e` (scripts/e2e.sh) or E2E_DEPLOYMENT=<deployment.json> npx vitest run --project e2e
import fs from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseDeployment } from '../chain/deployment';
import type { Snapshot } from '../chain/source';
import { Action, HandOutcome, HandState, Street, TableMode } from '../chain/types';
import { holeIndices, isCardId } from '../protocol/cards';
import { getCrypto } from '../protocol/crypto';
import { LocalProver } from '../prover/local';
import { Driver, passive, type BetPolicy, type DecodedEvent, type DriverPlayer } from './driver';

const DEPLOYMENT = process.env.E2E_DEPLOYMENT;
const BUY_IN = 1000n;

describe.skipIf(!DEPLOYMENT)('new deck after a community failure (R1), real proofs', () => {
  let d: Driver;
  let A: DriverPlayer;
  let B: DriverPlayer;
  let C: DriverPlayer;

  beforeAll(async () => {
    const parsed = parseDeployment(JSON.parse(fs.readFileSync(DEPLOYMENT!, 'utf8')));
    if (parsed.kind !== 'deployed') throw new Error(`${DEPLOYMENT}: not a deployed core`);
    d = new Driver(parsed.file, await getCrypto(), new LocalProver());
  });

  const chips = (s: Snapshot) => s.table.seats.reduce((a, x) => a + x.stack + x.bond, 0n);
  const handEvents = async (t: bigint, s: Snapshot) => (await d.events(t, s.hand.startBlock)).filter((e) => e.args.handId === s.hand.handId);
  const named = (evs: DecodedEvent[], name: string) => evs.filter((e) => e.name === name);

  it('R1: n=3, an active player misses its flop shares → folded, P_mid; Redeal among the two left; the hand completes', async () => {
    A = await d.player(4);
    B = await d.player(5);
    C = await d.player(6);
    const t = await d.createTable(A, { maxSeats: 3, mode: TableMode.Strict });
    await d.join(A, t, 0, BUY_IN);
    await d.join(B, t, 1, BUY_IN);
    await d.join(C, t, 2, BUY_IN);
    const before = chips(await d.snapshot(t));
    await d.send(A, 'startHand', [t]);

    let s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Reveal });
    expect(s.hand.street).toBe(Street.Flop);
    // §6.11: three contenders at a community reveal have a designated contender.
    expect(s.hand.designating).toBe(true);
    const cardsA = await d.ownCards(A, s);
    const cardsB = await d.ownCards(B, s);
    expect([...cardsA, ...cardsB].every(isCardId)).toBe(true);

    // C goes offline: A and B deliver what their phase allows, then the reveal stalls.
    C.switches.offline = true;
    s = await d.run(t, [A, B, C], { bet: passive });
    expect(s.hand.state).toBe(HandState.Reveal);
    expect(s.hand.designatedSeat).not.toBe(0xff);
    await d.passDeadline(t);
    await d.send(A, 'timeout', [t]);

    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Redeal);
    expect(s.hand.deckGen).toBe(1);
    const ci = s.hand.players.findIndex((p) => p.seat === 2);
    expect(s.hand.players.map((p) => [p.folded, p.holder])).toEqual(
      s.hand.players.map((_, i) => (i === ci ? [true, false] : [false, true])),
    );
    expect(s.hand.players[ci]!.penalized).toBe(true);

    // A and B: one round each, then the exclusion; then the flop of the new deck and the rest.
    s = await d.run(t, [A, B, C], { bet: passive, until: (x) => x.hand.state === HandState.Settle, maxSteps: 400 });
    expect(s.hand.state).toBe(HandState.Settle);
    const board = [...s.hand.board];
    expect(board.every(isCardId)).toBe(true);
    // §9.3: the new deck holds no card that is on the board or in a remaining player's hand.
    expect(new Set([...board, ...cardsA, ...cardsB]).size).toBe(9);

    await d.send(A, 'settle', [t]);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Idle);
    const evs = await handEvents(t, s);
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty, e.args.folded])).toEqual([[2, 50n, true]]);
    const started = named(evs, 'RedealStarted');
    expect(started.map((e) => [Number(e.args.deckGen), (e.args.holders as number[]).map(Number)])).toEqual([[1, [0, 1]]]);
    // §9.2: both holders re-encrypt their hole cards first, then each shuffles one round.
    expect(new Set(named(evs, 'HolesReencrypted').map((e) => Number(e.args.seat)))).toEqual(new Set([0, 1]));
    expect(named(evs, 'RedealRound').map((e) => Number(e.args.round))).toEqual([0, 1]);
    const passes = named(evs, 'PassTested');
    expect(passes.length).toBeGreaterThanOrEqual(1);
    for (const name of ['Blinded', 'Opened']) {
      // Every holder covered every pass (2 holders × passes, at least).
      expect(new Set(named(evs, name).map((e) => Number(e.args.seat)))).toEqual(new Set([0, 1]));
    }
    expect(named(evs, 'Designated')).toHaveLength(1); // the flop of the first deck only: two contenders after it
    // At the showdown the first deck's hole cards decide: shown as each owner computed them.
    const shown = new Map(named(evs, 'CardRevealed').map((e) => [Number(e.args.deckIndex), Number(e.args.cardId)]));
    const n = 3;
    expect(holeIndices(n, 0).map((i) => shown.get(i))).toEqual(cardsA);
    expect(holeIndices(n, 1).map((i) => shown.get(i))).toEqual(cardsB);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    // C's P_mid is shared by A and B at the end of the hand (§10.4): it stays at the table.
    expect(named(evs, 'PenaltiesShared').map((e) => [e.args.amount, (e.args.seats as number[]).map(Number).sort()])).toEqual([[50n, [0, 1]]]);
    expect(chips(s)).toBe(before);
    C.switches.offline = false;
  });
  /**
   * Four players at one table (seats 0 to 3 = A, B, C, D); D folds preflop (its fold releases the
   * first deck's community cards); at the flop C goes offline and misses its shares; the timeout
   * folds C with P_mid and starts a new deck held by A, B and the folded D. Returns the snapshot in
   * `Redeal` and the hole cards of A, B and D.
   */
  async function foldThenFail(D: DriverPlayer, players: DriverPlayer[], opts: { dOfflineInRedeal?: boolean } = {}) {
    const [a, b, c] = players as [DriverPlayer, DriverPlayer, DriverPlayer];
    const t = await d.createTable(a, { maxSeats: 4, mode: TableMode.Strict });
    for (const [i, p] of [a, b, c, D].entries()) await d.join(p, t, i, BUY_IN);
    const before = chips(await d.snapshot(t));
    await d.send(a, 'startHand', [t]);
    const dFolds: BetPolicy = (snap, p, me) => (p === D && snap.hand.street === Street.Preflop ? { action: Action.Fold } : passive(snap, p, me));
    const all = [a, b, c, D];
    let s = await d.run(t, all, { bet: dFolds, until: (x) => x.hand.state === HandState.Reveal });
    expect(s.hand.street).toBe(Street.Flop);
    const di = s.hand.players.findIndex((p) => p.seat === 3);
    expect(s.hand.players[di]).toMatchObject({ folded: true, released: true, holder: true });
    // §6.11: three contenders at the flop have a designated contender.
    expect(s.hand.designating).toBe(true);
    const cards = { A: await d.ownCards(a, s), B: await d.ownCards(b, s), D: await d.ownCards(D, s) };
    expect([...cards.A, ...cards.B, ...cards.D].every(isCardId)).toBe(true);

    c.switches.offline = true;
    s = await d.run(t, all, { bet: dFolds });
    expect(s.hand.state).toBe(HandState.Reveal);
    if (opts.dOfflineInRedeal) D.switches.offline = true;
    await d.passDeadline(t);
    await d.send(a, 'timeout', [t]);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Redeal);
    expect(s.hand.deckGen).toBe(1);
    // §9.1: the folded D still holds the new deck; the offender C does not.
    expect(s.hand.players.map((p) => [p.seat, p.folded, p.holder])).toEqual([
      [0, false, true],
      [1, false, true],
      [2, true, false],
      [3, true, true],
    ]);
    return { t, s, before, cards, dFolds, all };
  }

  it('R12: n=4, a player folds preflop, an active player misses its flop shares → the folded client holds the new deck', async () => {
    A = await d.player(4);
    B = await d.player(5);
    C = await d.player(6);
    const D = await d.player(7);
    const { t, before, cards, dFolds, all } = await foldThenFail(D, [A, B, C]);

    // A, B and D re-encrypt at once, all three shuffle (§9.2) and blind and open; D releases the new
    // flop in phase A, then A and B share it, betting goes on to the showdown.
    let s = await d.run(t, all, { bet: dFolds, until: (x) => x.hand.state === HandState.Settle, maxSteps: 500 });
    expect(s.hand.state).toBe(HandState.Settle);
    const board = [...s.hand.board];
    expect(board.every(isCardId)).toBe(true);
    // §9.3: the new deck holds no card on the board or in a hand that has not failed, the folded one included.
    expect(new Set([...board, ...cards.A, ...cards.B, ...cards.D]).size).toBe(11);
    expect(board.some((x) => cards.D.includes(x))).toBe(false);

    await d.send(A, 'settle', [t]);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Idle);
    const evs = await handEvents(t, s);
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty, e.args.folded])).toEqual([[2, 50n, true]]);
    expect(named(evs, 'RedealStarted').map((e) => [Number(e.args.deckGen), (e.args.holders as number[]).map(Number)])).toEqual([[1, [0, 1, 3]]]);
    expect(new Set(named(evs, 'HolesReencrypted').map((e) => Number(e.args.seat)))).toEqual(new Set([0, 1, 3]));
    // Every holder shuffles, the folded one too, in roster order.
    expect(named(evs, 'RedealRound').map((e) => Number(e.args.round))).toEqual([0, 1, 2]);
    for (const name of ['Blinded', 'Opened']) {
      expect(new Set(named(evs, name).map((e) => Number(e.args.seat)))).toEqual(new Set([0, 1, 3]));
    }
    // D's shares: the release carried by its fold, then the release of the new deck's five cards.
    const n = 4;
    const community = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
    const cardsOf = (e: DecodedEvent) => (e.args.cards as number[]).map(Number).sort((x, y) => x - y);
    const dShares = named(evs, 'SharesSubmitted').filter((e) => Number(e.args.seat) === 3 && cardsOf(e).some((i) => i >= 2 * n));
    expect(dShares.map(cardsOf)).toEqual([community, community]);
    const redealBlock = named(evs, 'RedealStarted')[0]!.block;
    expect(dShares[1]!.block).toBeGreaterThan(redealBlock);
    // D's hole cards are never opened; A's and B's decide at the showdown.
    const shown = new Map(named(evs, 'CardRevealed').map((e) => [Number(e.args.deckIndex), Number(e.args.cardId)]));
    expect(holeIndices(n, 3).some((i) => shown.has(i))).toBe(false);
    expect(holeIndices(n, 0).map((i) => shown.get(i))).toEqual(cards.A);
    expect(holeIndices(n, 1).map((i) => shown.get(i))).toEqual(cards.B);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    // C's P_mid goes to A, B and D: D failed nothing.
    expect(named(evs, 'PenaltiesShared').map((e) => [e.args.amount, (e.args.seats as number[]).map(Number).sort()])).toEqual([[50n, [0, 1, 3]]]);
    expect(chips(s)).toBe(before);
    C.switches.offline = false;
  });

  it('R13: the folded holder misses the re-encryption → P_mid, stays folded; a second new deck among the two left', async () => {
    A = await d.player(4);
    B = await d.player(5);
    C = await d.player(6);
    const D = await d.player(7);
    const { t, before, cards, dFolds, all } = await foldThenFail(D, [A, B, C], { dOfflineInRedeal: true });

    // A and B re-encrypt; D does not: the step stalls until its deadline.
    let s = await d.run(t, all, { bet: dFolds });
    expect(s.hand.state).toBe(HandState.Redeal);
    expect(s.obligations.filter((o) => !o.fulfilled).map((o) => o.seat)).toEqual([3]);
    await d.passDeadline(t);
    await d.send(A, 'timeout', [t]);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Redeal);
    expect(s.hand.deckGen).toBe(2);
    expect(s.hand.players.map((p) => [p.seat, p.folded, p.holder])).toEqual([
      [0, false, true],
      [1, false, true],
      [2, true, false],
      [3, true, false],
    ]);

    s = await d.run(t, all, { bet: dFolds, until: (x) => x.hand.state === HandState.Settle, maxSteps: 500 });
    expect(s.hand.state).toBe(HandState.Settle);
    const board = [...s.hand.board];
    expect(board.every(isCardId)).toBe(true);
    // The offenders' cards (C's, D's) cannot be excluded; A's and B's and the board never repeat.
    expect(new Set([...board, ...cards.A, ...cards.B]).size).toBe(9);
    await d.send(A, 'settle', [t]);
    s = await d.snapshot(t);
    const evs = await handEvents(t, s);
    // D was folded already: OffenderPenalized.folded is false for it (§8.6).
    expect(named(evs, 'OffenderPenalized').map((e) => [Number(e.args.seat), e.args.penalty, e.args.folded])).toEqual([
      [2, 50n, true],
      [3, 50n, false],
    ]);
    expect(named(evs, 'RedealStarted').map((e) => [Number(e.args.deckGen), (e.args.holders as number[]).map(Number)])).toEqual([
      [1, [0, 1, 3]],
      [2, [0, 1]],
    ]);
    const reenc = named(evs, 'HolesReencrypted').map((e) => [Number(e.args.deckGen), Number(e.args.seat)]);
    expect(new Set(reenc.map(String))).toEqual(new Set(['1,0', '1,1', '2,0', '2,1']));
    // Nothing was shuffled for generation 1.
    expect(named(evs, 'RedealRound').map((e) => [Number(e.args.deckGen), Number(e.args.round)])).toEqual([
      [2, 0],
      [2, 1],
    ]);
    expect(named(evs, 'HandEnded')[0]?.args.outcome).toBe(HandOutcome.Settled);
    expect(named(evs, 'PenaltiesShared').map((e) => [e.args.amount, (e.args.seats as number[]).map(Number).sort()])).toEqual([[100n, [0, 1]]]);
    expect(chips(s)).toBe(before);
    C.switches.offline = false;
    D.switches.offline = false;
  });
});
