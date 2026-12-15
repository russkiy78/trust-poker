// SPDX-License-Identifier: MIT OR Apache-2.0
// Preparing the next hand on the client (PROTOCOL §6.10, docs/CLIENT.md §5b): the planner
// (planNext, predictNextRoster), the preparation's deck check, the next hand's prepared rounds, the
// low-priority prover queue and the executor's submitNextKey / submitNextShuffle calls.
import { encodeAbiParameters, encodeEventTopics, type Address, type Log } from 'viem';
import { describe, expect, it } from 'vitest';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import { defaultParams, idleHand, mockHand, mockTable as mockTableOf } from '../chain/mock';
import { HandState, SeatStatus, TableMode, ZERO_POINT, type ChainPoint, type HandView, type NextHandView, type TableView } from '../chain/types';
import { D0 } from '../protocol/constants';
import { crypto, toChainPoint } from '../protocol/crypto';
import { proofContext } from '../protocol/ctx';
import { deckToChain, initialDeck } from '../protocol/deck';
import { checkKeyProof, type ChainKeyProof } from '../protocol/keyproof';
import { checkShuffle, deckHashOfChain, prepareShuffle, proveShuffle } from '../protocol/shuffle';
import { randomScalar } from '../protocol/random';
import { LocalProver } from '../prover/local';
import { PriorityProver } from '../prover/priority';
import type { JobKind, ProofTimings, ProveOptions, Prover, ProverJob } from '../prover/types';
import { BlockedActionError, buildCall, isBenignRace, type ExecutorContext } from './executor';
import { currentHandKeys, nextHandKeys, preparedDeck, previousDeck, rosterFingerprint, shuffleRoundEvents } from './local';
import { boardKeyPair, handKeyPair, participantsFingerprint, type HandKeySet } from '../protocol/keys';
import { ShufflePrecomputer, nextRoundKeyFor, prepareRounds } from './precompute';
import { DEFAULT_SWITCHES, designatedTrigger, isPreparation, planNext, predictNextRoster, preparationWindow, triggerWaitMs, type LocalSecrets } from './planner';

/** Tables of 6 seats (the mock default has 2). */
const mockTable = (owners: readonly (Address | undefined)[], over: Partial<TableView> = {}) => mockTableOf(owners, over, defaultParams({ maxSeats: 6 }));

const c = crypto();

const A: Address = '0x00000000000000000000000000000000000000a1';
const B: Address = '0x00000000000000000000000000000000000000b2';
const C: Address = '0x00000000000000000000000000000000000000c3';
const D: Address = '0x00000000000000000000000000000000000000d4';

const LOCAL: LocalSecrets = {
  masterReady: true,
  handKeyMatchesChain: true,
  previousDeck: 'valid',
  nextDeck: 'valid',
  pending: new Set(),
  paused: new Set(),
};

/** Hand 5 of a 3-seat table in `state`; the big blind of the hand is seat 2. */
const hand3 = (state: HandState, over: Partial<HandView> = {}) => mockHand(state, [0, 1, 2], { handId: 5n, bbSeat: 2, sbSeat: 1, buttonSeat: 0, ...over });

function next(over: Partial<NextHandView> = {}): NextHandView {
  return {
    handId: 6n,
    startBlock: 100n,
    n: 3,
    keyMask: 0,
    round: 0,
    ready: false,
    fingerprintMatches: true,
    roster: [0, 1, 2],
    J: ZERO_POINT,
    deckChain: D0,
    resilient: false,
    ...over,
  };
}

function input(hand: HandView, nx: NextHandView | undefined, over: { owner?: Address; table?: TableView; local?: Partial<LocalSecrets>; prepareNext?: boolean } = {}) {
  return {
    tableId: 7n,
    hand,
    table: over.table ?? mockTable([A, B, C], { hasHistory: true, lastBBSeat: 2 }),
    obligations: [],
    identity: { owner: over.owner ?? A },
    switches: { ...DEFAULT_SWITCHES, ...(over.prepareNext === undefined ? {} : { prepareNext: over.prepareNext }) },
    local: { ...LOCAL, ...over.local },
    next: nx,
  };
}

describe('planNext (PROTOCOL §6.10)', () => {
  it('prepares only in the window: Bet, Reveal, Runout, Showdown, Redeal, Settle, Idle after a hand', () => {
    for (const s of [HandState.KeyGen, HandState.Shuffle, HandState.DealHole]) {
      expect(preparationWindow(hand3(s))).toBe(false);
      expect(planNext(input(hand3(s), next({ handId: 0n }))).action).toBeNull();
    }
    for (const s of [HandState.Bet, HandState.Reveal, HandState.Runout, HandState.Showdown, HandState.Redeal, HandState.Settle]) {
      expect(preparationWindow(hand3(s))).toBe(true);
      expect(planNext(input(hand3(s), next({ handId: 0n }))).action?.type).toBe('submitNextKey');
    }
    expect(preparationWindow(idleHand(0n))).toBe(false);
    expect(preparationWindow({ ...hand3(HandState.Idle) })).toBe(true);
  });

  it('first its own key, with the next hand id and whether the preparation is resilient', () => {
    const r = planNext(input(hand3(HandState.Bet), next({ handId: 0n })));
    expect(r.action).toMatchObject({ type: 'submitNextKey', seat: 0, nextHandId: 6n, handId: 5n, resilient: false, key: 't7/h6/nextKey/0' });
    expect(isPreparation(r.action!)).toBe(true);
    // Not open yet: a resilient table with three or more participants; open: the preparation says.
    const resilientTable = mockTableOf([A, B, C], { hasHistory: true, lastBBSeat: 2 }, defaultParams({ maxSeats: 6, mode: TableMode.Resilient }));
    expect(planNext(input(hand3(HandState.Bet), next({ handId: 0n }), { table: resilientTable })).action).toMatchObject({ resilient: true });
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 2, resilient: true }))).action).toMatchObject({ resilient: true });
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 2 }), { table: resilientTable })).action).toMatchObject({ resilient: false });
  });

  it('a wrong prepared escrow share: complain first, then nothing once the preparation is discarded', () => {
    const bad = [{ handId: 6n, dealerSeat: 1, prepared: true }];
    const r = planNext(input(hand3(HandState.Bet), next({ keyMask: 2, resilient: true }), { local: { badEscrows: bad } }));
    expect(r.action).toMatchObject({ type: 'complainEscrow', seat: 0, dealerSeat: 1, complaintHandId: 6n, prepared: true, key: 't7/h6/complain/1' });
    expect(isPreparation(r.action!)).toBe(true);
    // Not about the open preparation (another hand id): ignored.
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 2, resilient: true }), { local: { badEscrows: [{ ...bad[0]!, handId: 7n }] } })).action?.type).toBe('submitNextKey');
    expect(planNext(input(hand3(HandState.Bet), next({ handId: 0n }), { local: { nextDiscarded: true } })).action).toBeNull();
  });

  it('a key again after the participants changed (the next key opens it again)', () => {
    const r = planNext(input(hand3(HandState.Idle), next({ keyMask: 7, fingerprintMatches: false })));
    expect(r.action?.type).toBe('submitNextKey');
  });

  it('then waits for the other keys, then shuffles its round in roster order', () => {
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 1 }))).waiting).toEqual(['next hand: waiting for the other keys']);
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 7 }))).action).toMatchObject({ type: 'submitNextShuffle', round: 0, last: false });
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 7 }), { owner: B })).waiting).toEqual(['next hand: waiting for prepared round 0']);
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 7, round: 1 }), { owner: B })).action).toMatchObject({ round: 1, last: false });
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 7, round: 2 }), { owner: C })).action).toMatchObject({ round: 2, last: true, key: 't7/h6/nextShuffle/2' });
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 7, round: 2 }))).action).toBeNull(); // A's round is done
    expect(planNext(input(hand3(HandState.Bet), next({ keyMask: 7, round: 3, ready: true }), { owner: C })).action).toBeNull();
  });

  it('builds on the previous prepared deck only when it matches the commitment', () => {
    const at = (nextDeck: LocalSecrets['nextDeck']) => planNext(input(hand3(HandState.Bet), next({ keyMask: 7, round: 1 }), { owner: B, local: { nextDeck } }));
    expect(at('loading').action).toBeNull();
    expect(at('unavailable').action).toBeNull();
    expect(at('mismatch').waiting[0]).toMatch(/matches the deck chain/);
    expect(at('valid').action?.type).toBe('submitNextShuffle');
  });

  it('nothing offline, with Auto protocol off, with prepareNext off, outside the roster, or with a step pending/paused', () => {
    const h = hand3(HandState.Bet);
    expect(planNext({ ...input(h, next()), switches: { ...DEFAULT_SWITCHES, offline: true } }).action).toBeNull();
    expect(planNext({ ...input(h, next()), switches: { ...DEFAULT_SWITCHES, autoProtocol: false } }).action).toBeNull();
    expect(planNext(input(h, next(), { prepareNext: false })).action).toBeNull();
    expect(planNext(input(h, undefined)).action).toBeNull(); // a core without nextHand()
    expect(planNext(input(h, next(), { owner: D })).action).toBeNull();
    expect(planNext(input(h, next(), { local: { pending: new Set(['t7/h6/nextKey/0']) } })).action).toBeNull();
    expect(planNext(input(h, next(), { local: { paused: new Set(['t7/h6/nextKey/0']) } })).action).toBeNull();
  });

  it('does not prepare when other participants are expected', () => {
    const t = mockTable([A, B, C], { hasHistory: true, lastBBSeat: 2 });
    const leaving = { ...t, seats: t.seats.map((s, i) => (i === 1 ? { ...s, leaveRequested: true } : s)) };
    expect(planNext(input(hand3(HandState.Bet), next(), { table: leaving })).waiting).toEqual(['next hand: other players expected, not prepared']);
  });
});

describe('predictNextRoster (PROTOCOL §5 as HandLib)', () => {
  const base = () => mockTable([A, B, C], { hasHistory: true, lastBBSeat: 2 });
  const withSeat = (t: TableView, i: number, over: Partial<TableView['seats'][number]>) => ({ ...t, seats: t.seats.map((s, k) => (k === i ? { ...s, ...over } : s)) });

  it('the same seats when nothing changes', () => {
    expect(predictNextRoster(hand3(HandState.Bet), base())).toEqual([0, 1, 2]);
    expect(predictNextRoster(hand3(HandState.Idle), base())).toEqual([0, 1, 2]);
  });

  it('without seats that leave, sit out next, lack bond, or may bust all-in', () => {
    expect(predictNextRoster(hand3(HandState.Bet), withSeat(base(), 1, { leaveRequested: true }))).toEqual([0, 2]);
    expect(predictNextRoster(hand3(HandState.Bet), withSeat(base(), 1, { sitOutNext: true }))).toEqual([0, 2]);
    expect(predictNextRoster(hand3(HandState.Bet), withSeat(base(), 1, { bond: 1n }))).toEqual([0, 2]);
    const allIn = hand3(HandState.Bet, { players: hand3(HandState.Bet).players.map((p) => (p.seat === 1 ? { ...p, allIn: true } : p)) });
    expect(predictNextRoster(allIn, withSeat(base(), 1, { stack: 0n }))).toEqual([0, 2]);
  });

  it('a new player joins only when the big blind reaches it (rule 2)', () => {
    const t4 = mockTable([A, B, C, D], { hasHistory: true });
    const fresh = withSeat(t4, 3, { established: false });
    // The hand's big blind is seat 2: the next big blind is seat 3, the new player plays.
    expect(predictNextRoster(hand3(HandState.Bet), fresh)).toEqual([0, 1, 2, 3]);
    // Big blind on seat 0 now: the next is seat 1; seat 3 waits.
    expect(predictNextRoster(hand3(HandState.Bet, { bbSeat: 0 }), fresh)).toEqual([0, 1, 2]);
  });

  it('first hand of a table: every ready seat', () => {
    const t = { ...mockTable([A, B, undefined, D]), hasHistory: false };
    expect(predictNextRoster(idleHand(0n), t)).toEqual([0, 1, 3]);
    expect(predictNextRoster(idleHand(0n), withSeat(mockTable([A]), 0, {}))).toEqual([]);
  });

  it('sitting-out seats do not play', () => {
    expect(predictNextRoster(hand3(HandState.Idle), withSeat(base(), 2, { status: SeatStatus.SittingOut }))).toEqual([0, 1]);
  });

  it('a new player that posts to enter plays at once, but not on the small-blind or button seat (rule 5a)', () => {
    const t5 = mockTable([A, B, C, undefined, D], { hasHistory: true });
    const poster = withSeat(t5, 4, { established: false, postToEnter: true });
    // Hand: button 0, SB 1, BB 2. Next: BB 3 is empty, so BB 4 — the newcomer is the big blind anyway.
    expect(predictNextRoster(hand3(HandState.Bet), poster)).toEqual([0, 1, 2, 4]);
    // Big blind on seat 0 now (button 1, SB 2 positional): next BB 1, SB 0, button 2; seat 4 posts.
    const h = hand3(HandState.Bet, { bbSeat: 0, sbSeat: 2, buttonSeat: 1 });
    expect(predictNextRoster(h, poster)).toEqual([0, 1, 2, 4]);
    expect(predictNextRoster(h, withSeat(t5, 4, { established: false }))).toEqual([0, 1, 2]);
    // Not with strikes, nor with less than BB + SB (mock blinds 1/2).
    expect(predictNextRoster(h, withSeat(poster, 4, { strikes: 1 }))).toEqual([0, 1, 2]);
    expect(predictNextRoster(h, withSeat(poster, 4, { stack: 2n }))).toEqual([0, 1, 2]);
    // Idle, the last small blind's seat (1) taken by a newcomer: it is the next button seat, so it waits.
    const idle = withSeat(mockTable([A, B, C, undefined, D], { hasHistory: true, lastBBSeat: 2, lastSBSeat: 1 }), 1, { established: false, postToEnter: true });
    expect(predictNextRoster(hand3(HandState.Idle), idle)).toEqual([0, 2, 4]);
  });
});

describe('the preparation\'s decks and prepared rounds', () => {
  function shuffleLog(handId: bigint, round: number, deck: ChainPoint[]): Log {
    const topics = encodeEventTopics({ abi: iTrustPokerAbi, eventName: 'ShuffleRound', args: { tableId: 1n, handId, round } });
    const data = encodeAbiParameters(
      [{ type: 'tuple[104]', components: [{ name: 'xHi', type: 'uint256' }, { name: 'xLo', type: 'uint256' }, { name: 'yHi', type: 'uint256' }, { name: 'yLo', type: 'uint256' }] }],
      [deck as never],
    );
    return { topics, data } as unknown as Log;
  }

  it('preparedDeck takes the deck of round r − 1 of the next hand that hashes to its deck chain', () => {
    const J = c.mulG(randomScalar());
    const ctx0 = `0x${'00'.repeat(32)}` as const;
    const stale = proveShuffle(ctx0, deckToChain(initialDeck(c)), prepareShuffle(J)).deck;
    const d1 = proveShuffle(ctx0, deckToChain(initialDeck(c)), prepareShuffle(J)).deck;
    const chain = deckHashOfChain(d1);
    const events = shuffleRoundEvents([
      shuffleLog(6n, 0, d1),
      shuffleLog(6n, 0, stale), // a later event of an earlier-discarded preparation of hand 6
      shuffleLog(5n, 0, stale), // the current hand
    ]);
    expect(preparedDeck(next({ keyMask: 7, round: 1, deckChain: chain }), events)).toEqual({ status: 'valid', deck: d1 });
    expect(preparedDeck(next({ keyMask: 7, round: 1, deckChain: D0 }), events).status).toBe('mismatch');
    expect(preparedDeck(next({ keyMask: 7, round: 2, deckChain: chain }), events).status).toBe('unavailable');
    expect(preparedDeck(next({ round: 0 }), events).status).toBe('valid');
    expect(preparedDeck(undefined, events).status).toBe('valid');
    // The adopted hand's own previous deck.
    const adopted = mockHand(HandState.Shuffle, [0, 1, 2], { handId: 6n, shuffleRound: 1, deckChain: chain });
    expect(previousDeck(adopted, events)).toEqual({ status: 'valid', deck: d1 });
  });

  it('next-hand round keys: low priority, only once J_next is set, kept beside the current hand\'s rounds', () => {
    const h = hand3(HandState.Bet);
    const J = toChainPoint(c.mulG(5n));
    expect(nextRoundKeyFor(h, next({ keyMask: 3, J }), 7n, 0)).toBeNull();
    expect(nextRoundKeyFor(h, next({ keyMask: 7, J }), 7n, 1)).toEqual({ tableId: 7n, handId: 6n, seat: 1, J, priority: 'low' });
    expect(nextRoundKeyFor(h, next({ keyMask: 7, J, round: 2 }), 7n, 1)).toBeNull();
    expect(nextRoundKeyFor(h, next({ keyMask: 7, J, fingerprintMatches: false }), 7n, 1)).toBeNull();
    expect(nextRoundKeyFor(h, next({ keyMask: 7, J, ready: true, round: 3 }), 7n, 2)).toBeNull();
    expect(nextRoundKeyFor(h, next({ keyMask: 7, J, handId: 9n }), 7n, 1)).toBeNull();

    const priorities: (string | undefined)[] = [];
    const prover: Prover = {
      run: (_job, opts) => {
        priorities.push(opts?.priority);
        return new Promise(() => {}); // never finishes: the job stays prepared
      },
    };
    const rounds = new ShufflePrecomputer(prover);
    const key = { tableId: 7n, handId: 6n, seat: 1, J, priority: 'low' as const };
    rounds.prepare(key);
    expect(priorities).toEqual(['low']);
    prepareRounds(rounds, h, 7n, [1], next({ keyMask: 7, J }));
    expect(rounds.has(key)).toBe(true);
    prepareRounds(rounds, h, 7n, [1]);
    expect(rounds.has(key)).toBe(false);
  });
});

const timing = (job: JobKind): ProofTimings => ({ job, totalMs: 0 });

describe('PriorityProver', () => {
  it('one job at a time; waiting normal jobs go before waiting low ones', async () => {
    const order: string[] = [];
    const release: (() => void)[] = [];
    const names = new Map<ProverJob, string>();
    const inner: Prover = {
      run: (job) =>
        new Promise((resolve) => {
          order.push(names.get(job)!);
          release.push(() => resolve({ result: null as never, timings: timing(job.kind) }));
        }),
    };
    const p = new PriorityProver(inner);
    const done: string[] = [];
    const run = (name: string, low: boolean) => {
      const job: ProverJob = { kind: 'warmup' };
      names.set(job, name);
      return p.run(job, low ? { priority: 'low' } : undefined).then(() => done.push(name));
    };
    const jobs = [run('low1', true), run('low2', true), run('normal1', false), run('normal2', false)];
    await Promise.resolve();
    expect(order).toEqual(['low1']); // already running: never interrupted
    expect(p.waiting).toEqual({ normal: 2, low: 1 });
    for (let k = 0; k < 4; k++) {
      release[k]!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(jobs);
    expect(order).toEqual(['low1', 'normal1', 'normal2', 'low2']);
    expect(done).toEqual(['low1', 'normal1', 'normal2', 'low2']);
  });
});

describe('PriorityProver: promotion and failures', () => {
  it('a queued low job whose priority is raised runs before the other low ones', async () => {
    const order: string[] = [];
    const release: (() => void)[] = [];
    const names = new Map<ProverJob, string>();
    const inner: Prover = {
      run: (job) => new Promise((r) => (order.push(names.get(job)!), release.push(() => r({ result: null as never, timings: timing(job.kind) })))),
    };
    const p = new PriorityProver(inner);
    const lowOpts = { priority: 'low' as const };
    const queue = (name: string, opts: ProveOptions) => {
      const job: ProverJob = { kind: 'warmup' };
      names.set(job, name);
      return p.run(job, opts);
    };
    const jobs = [queue('running', { priority: 'low' }), queue('stale1', { priority: 'low' }), queue('stale2', { priority: 'low' }), queue('round', lowOpts)];
    await new Promise((r) => setTimeout(r, 0));
    (lowOpts as { priority: 'low' | 'normal' }).priority = 'normal'; // a round now needs it
    for (let k = 0; k < 4; k++) {
      release[k]!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(jobs);
    expect(order).toEqual(['running', 'round', 'stale1', 'stale2']);
  });

  it('a prover that throws synchronously does not block the queue', async () => {
    let first = true;
    const inner: Prover = {
      run: (job) => {
        if (first) {
          first = false;
          throw new Error('sync failure');
        }
        return Promise.resolve({ result: null as never, timings: timing(job.kind) });
      },
    };
    const p = new PriorityProver(inner);
    await expect(p.run({ kind: 'warmup' })).rejects.toThrow('sync failure');
    await expect(p.run({ kind: 'warmup' })).resolves.toMatchObject({ timings: { job: 'warmup' } });
  });

  it('taking a next-hand round for a turn raises its job to normal priority', async () => {
    const seen: (ProveOptions | undefined)[] = [];
    const prover: Prover = { run: (_job, opts) => (seen.push(opts), new Promise(() => {})) };
    const rounds = new ShufflePrecomputer(prover);
    const key = { tableId: 7n, handId: 6n, seat: 1, J: toChainPoint(c.G) };
    rounds.prepare({ ...key, priority: 'low' });
    expect(seen[0]?.priority).toBe('low');
    void rounds.take(key); // the adopted hand's round (normal priority)
    expect(seen[0]?.priority).toBe('normal');
  });
});

describe('executor: submitNextKey and submitNextShuffle', () => {
  /** The in-thread prover, recording each job's kind and priority. */
  function recProver() {
    const local = new LocalProver();
    const calls: [JobKind, string | undefined][] = [];
    const prover: Prover = {
      run: (job, opts) => {
        calls.push([job.kind, opts?.priority]);
        return local.run(job);
      },
    };
    return { prover, calls };
  }

  const table = { chainId: 31337n, core: '0x00000000000000000000000000000000000000cc' as Address, owner: A };
  const FP = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;
  /** Prepared keys: hand key 11, board key 12 (or none, in a strict preparation). */
  const prepared = (board = true): HandKeySet & { fingerprint: typeof FP } => ({
    hand: { sk: 11n, pk: c.mulG(11n) },
    board: board ? { sk: 12n, pk: c.mulG(12n) } : null,
    fingerprint: FP,
  });
  type KeysArg = { pk: ChainPoint; pkProof: ChainKeyProof; bpk: ChainPoint; bpkProof: ChainKeyProof; escrow: { A: unknown[]; ct: unknown[] } };
  const tv3 = () => {
    const t = mockTable([A, B, C]);
    const enc = [c.mulG(21n), c.mulG(22n), c.mulG(23n)];
    return { ...t, seats: t.seats.map((s, i) => (i < 3 ? { ...s, encPk: toChainPoint(enc[i]!) } : s)) };
  };

  it('strict: submitNextKey(tableId, handId, participants, keys) with pk, its hand-domain proof of hand h+1, bpk = O, no escrow, no prover job', async () => {
    const { prover, calls } = recProver();
    const pk = c.mulG(11n);
    const ctx: ExecutorContext = { crypto: c, prover, hand: hand3(HandState.Bet), table, nextHandKeys: prepared(false) };
    const call = await buildCall(ctx, { type: 'submitNextKey', seat: 0, nextHandId: 6n, resilient: false, tableId: 7n, handId: 5n, key: 'k', reason: '' });
    expect(call.functionName).toBe('submitNextKey');
    expect(call.args).toHaveLength(4);
    expect(call.args.slice(0, 3)).toEqual([7n, 6n, FP]);
    const keys = call.args[3] as KeysArg;
    expect([keys.pk, keys.bpk, keys.escrow]).toEqual([toChainPoint(pk), ZERO_POINT, { A: [], ct: [] }]);
    expect(checkKeyProof(proofContext({ domain: 'hand', ...table, tableId: 7n, handId: 6n, seat: 0 }), pk, keys.pkProof)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('resilient: an escrow to the roster\'s other seats, confirmed by the quorum, at low priority', async () => {
    const { prover, calls } = recProver();
    const confirmed: unknown[] = [];
    const ctx: ExecutorContext = {
      crypto: c,
      prover,
      hand: hand3(HandState.Reveal, { resilient: true }),
      table,
      tableView: tv3(),
      nextHandKeys: prepared(),
      confirmInputs: async (x) => void confirmed.push(x),
    };
    const call = await buildCall(ctx, { type: 'submitNextKey', seat: 0, nextHandId: 6n, resilient: true, tableId: 7n, handId: 5n, key: 'k', reason: '' });
    expect(call.functionName).toBe('submitNextKey');
    expect(call.args[2]).toBe(FP);
    const keys = call.args[3] as KeysArg;
    expect([keys.pk, keys.bpk]).toEqual([toChainPoint(c.mulG(11n)), toChainPoint(c.mulG(12n))]);
    expect([keys.escrow.A.length, keys.escrow.ct.length]).toEqual([1, 2]);
    expect(checkKeyProof(proofContext({ domain: 'hand', ...table, tableId: 7n, handId: 6n, seat: 0 }), c.mulG(11n), keys.pkProof)).toBe(true);
    expect(checkKeyProof(proofContext({ domain: 'escrow', ...table, tableId: 7n, handId: 6n, seat: 0 }), c.mulG(12n), keys.bpkProof)).toBe(true);
    expect(calls).toEqual([['escrow', 'low']]);
    expect(confirmed).toHaveLength(1);
    expect((confirmed[0] as { recipients: { seat: number }[] }).recipients.map((r) => r.seat)).toEqual([1, 2]);
    expect((confirmed[0] as { obligation?: unknown }).obligation).toBeUndefined();
    expect((confirmed[0] as { rosterOnly?: boolean }).rosterOnly).toBe(true);
  });

  it('refused outside the window or for another hand', async () => {
    const { prover } = recProver();
    const a = { type: 'submitNextKey' as const, seat: 0, nextHandId: 6n, resilient: false, tableId: 7n, handId: 5n, key: 'k', reason: '' };
    const ctx = (hand: HandView): ExecutorContext => ({ crypto: c, prover, hand, table, nextHandKeys: prepared(false) });
    await expect(buildCall(ctx(hand3(HandState.Shuffle)), a)).rejects.toThrow(BlockedActionError);
    await expect(buildCall(ctx(hand3(HandState.Bet, { handId: 6n })), a)).rejects.toThrow(BlockedActionError);
    await expect(buildCall({ ...ctx(hand3(HandState.Bet)), nextHandKeys: undefined }, a)).rejects.toThrow(BlockedActionError);
    // A resilient preparation needs the prepared board key.
    await expect(buildCall({ ...ctx(hand3(HandState.Bet, { resilient: true })), tableView: tv3() }, { ...a, resilient: true })).rejects.toThrow(/board key/);
  });

  it('prepared round 0 from deck_0 and round 2 (last) from the preparation\'s deck, with J_next, at low priority', async () => {
    const { prover, calls } = recProver();
    const J = c.mulG(randomScalar());
    const nx = next({ keyMask: 7, J: toChainPoint(J) });
    const rounds = new ShufflePrecomputer(prover);
    const tableView = tv3();
    const base = { crypto: c, prover, hand: hand3(HandState.Bet), rounds, table, tableView };
    const r0 = await buildCall({ ...base, next: nx }, { type: 'submitNextShuffle', seat: 0, nextHandId: 6n, round: 0, last: false, tableId: 7n, handId: 5n, key: 'k', reason: '' });
    expect(r0.functionName).toBe('submitNextShuffle');
    expect(r0.args[1]).toBe(6n);
    const ctx0 = proofContext({ domain: 'shuffle', chainId: table.chainId, core: table.core, tableId: 7n, handId: 6n, seat: 0, owner: A });
    expect(checkShuffle(ctx0, J, r0.args[2] as ChainPoint[], r0.args[3] as ChainPoint[], r0.args[4] as `0x${string}`)).toBe(true);
    expect(calls).toEqual([
      ['shufflePrep', 'low'],
      ['shuffle', 'low'],
    ]);
    const d1 = r0.args[3] as ChainPoint[];
    const prepared = next({ keyMask: 7, J: toChainPoint(J), round: 2, deckChain: deckHashOfChain(d1) });
    const r2 = await buildCall({ ...base, next: prepared, nextDeck: d1 }, { type: 'submitNextShuffle', seat: 2, nextHandId: 6n, round: 2, last: true, tableId: 7n, handId: 5n, key: 'k2', reason: '' });
    expect(r2.functionName).toBe('submitNextShuffleLast');
    expect(r2.args.slice(0, 3)).toEqual([7n, 6n, d1]);
    // A deck that is not the preparation's chain is never shuffled.
    await expect(
      buildCall({ ...base, next: { ...prepared, deckChain: D0 }, nextDeck: d1 }, { type: 'submitNextShuffle', seat: 2, nextHandId: 6n, round: 2, last: true, tableId: 7n, handId: 5n, key: 'k3', reason: '' }),
    ).rejects.toThrow(/deck chain/);
    // Not due: round already made, or the deck is final.
    await expect(
      buildCall({ ...base, next: { ...prepared, round: 3, ready: true } }, { type: 'submitNextShuffle', seat: 2, nextHandId: 6n, round: 2, last: true, tableId: 7n, handId: 5n, key: 'k4', reason: '' }),
    ).rejects.toThrow(BlockedActionError);
  });

  it('a closed window or a changed preparation is a benign race', () => {
    const a = { type: 'submitNextShuffle' as const, seat: 0, nextHandId: 6n, round: 0, last: false, tableId: 7n, handId: 5n, key: 'k', reason: '' };
    for (const e of ['WrongState', 'StaleAction', 'AlreadyFulfilled', 'NotYourTurn']) expect(isBenignRace(a, e)).toBe(true);
    expect(isBenignRace(a, 'InvalidProof')).toBe(false);
    expect(isPreparation({ type: 'submitRedeal', seat: 0, deckGen: 1, round: 0, tableId: 7n, handId: 5n, key: 'k', reason: '' })).toBe(false);
  });
});

describe('prepared hand keys (§6.10, §11)', () => {
  const master = new Uint8Array(32).fill(7);
  const params = { chainId: 31337n, core: '0x00000000000000000000000000000000000000cc' as Address, tableId: 7n, handId: 5n, seat: 0, owner: A };
  /** Seat keys of a mock table: valid points (the fingerprint decodes them). */
  const keyed = (t: TableView) => ({ ...t, seats: t.seats.map((s, i) => ({ ...s, encPk: toChainPoint(c.mulG(BigInt(31 + i))) })) });
  const seatsOf = (t: TableView, seats: number[]) => seats.map((s) => ({ seat: s, owner: t.seats[s]!.owner, encPk: c.mulG(BigInt(31 + s)) }));

  it('differ from the hand\'s keys and from keys prepared for other participants; stable otherwise', () => {
    const t = keyed(mockTable([A, B, C]));
    const h = hand3(HandState.Bet);
    const normal = handKeyPair(c, master, { ...params, handId: 6n });
    const prepared = nextHandKeys(c, master, params, h, t);
    expect(prepared.fingerprint).toBe(rosterFingerprint(h, t));
    expect(prepared.hand.sk).not.toBe(normal.sk);
    expect(prepared.board!.sk).not.toBe(boardKeyPair(c, master, { ...params, handId: 6n }).sk);
    // BOARD_KEY.md L6: the board key is a separate derivation, never the hand key.
    expect(prepared.board!.sk).not.toBe(prepared.hand.sk);
    expect(nextHandKeys(c, master, params, h, t).hand.sk).toBe(prepared.hand.sk);
    expect(nextHandKeys(c, master, params, h, t).board!.sk).toBe(prepared.board!.sk);
    const otherOwner = { ...t, seats: t.seats.map((s, i) => (i === 2 ? { ...s, owner: D } : s)) };
    expect(nextHandKeys(c, master, params, h, otherOwner).hand.sk).not.toBe(prepared.hand.sk);
    expect(nextHandKeys(c, master, params, h, otherOwner).board!.sk).not.toBe(prepared.board!.sk);
    const otherSeatKey = { ...t, seats: t.seats.map((s, i) => (i === 1 ? { ...s, encPk: toChainPoint(c.mulG(99n)) } : s)) };
    expect(nextHandKeys(c, master, params, h, otherSeatKey).hand.sk).not.toBe(prepared.hand.sk);
    // PROTOCOL §6.10: F covers (seat, owner, encPk) of every participant, nothing else of the seat.
    const otherStack = { ...t, seats: t.seats.map((s, i) => (i === 1 ? { ...s, stack: s.stack + 1n } : s)) };
    expect(nextHandKeys(c, master, params, h, otherStack).hand.sk).toBe(prepared.hand.sk);
    expect(rosterFingerprint(h, t)).toBe(participantsFingerprint(seatsOf(t, [0, 1, 2])));
  });

  it('the keys the chain holds: the adopted prepared keys, else the hand\'s own; a board key only in a resilient hand', () => {
    const t = keyed(mockTable([A, B, C]));
    const prepared = nextHandKeys(c, master, params, hand3(HandState.Bet), t);
    const at = { ...params, handId: 6n };
    const normal = handKeyPair(c, master, at);
    const normalBoard = boardKeyPair(c, master, at);
    const h6 = (pk: ChainPoint | null, resilient = false) =>
      hand3(HandState.DealHole, { handId: 6n, resilient, players: hand3(HandState.Bet).players.map((p) => (p.seat === 0 && pk ? { ...p, pk } : p)) });
    const adopted = currentHandKeys(c, master, at, h6(toChainPoint(prepared.hand.pk)), t);
    expect([adopted.hand.sk, adopted.board]).toEqual([prepared.hand.sk, null]);
    const adoptedR = currentHandKeys(c, master, at, h6(toChainPoint(prepared.hand.pk), true), t);
    expect([adoptedR.hand.sk, adoptedR.board!.sk]).toEqual([prepared.hand.sk, prepared.board!.sk]);
    expect(currentHandKeys(c, master, at, h6(toChainPoint(normal.pk)), t).hand.sk).toBe(normal.sk);
    const ownR = currentHandKeys(c, master, at, h6(toChainPoint(normal.pk), true), t);
    expect([ownR.hand.sk, ownR.board!.sk]).toEqual([normal.sk, normalBoard.sk]);
    expect(currentHandKeys(c, master, at, h6(ZERO_POINT), t).hand.sk).toBe(normal.sk); // KeyGen: nothing on chain yet
    expect(currentHandKeys(c, master, at, h6(toChainPoint(c.mulG(5n))), t).hand.sk).toBe(normal.sk); // a stale key: the hand key
  });
});

describe('designated trigger sender (CLIENT §4)', () => {
  it('one roster seat per hand sends settle / startHand at once, the others wait 1–3 s', () => {
    const h = hand3(HandState.Settle); // hand 5, roster [0, 1, 2]: index 5 mod 3 = 2
    expect([0, 1, 2].map((s) => designatedTrigger(h, s))).toEqual([false, false, true]);
    expect(designatedTrigger(h, null)).toBe(false);
    expect(designatedTrigger(idleHand(0n), 0)).toBe(false);
    const settle = { type: 'settle' as const, tableId: 7n, handId: 5n, key: 'k', reason: '' };
    expect(triggerWaitMs(settle, h, 2)).toBe(0);
    for (let k = 0; k < 20; k++) {
      const w = triggerWaitMs(settle, h, 0);
      expect(w).toBeGreaterThanOrEqual(1000);
      expect(w).toBeLessThanOrEqual(3000);
    }
    const timeout = { type: 'timeout' as const, tableId: 7n, handId: 5n, key: 'k', reason: '' };
    expect(triggerWaitMs(timeout, h, 2)).toBeLessThanOrEqual(3000);
  });
});
