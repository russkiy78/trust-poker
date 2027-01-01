// SPDX-License-Identifier: MIT OR Apache-2.0
// One table, live, for every bot of this process seated there. Each tick (≥ the poll interval):
// one snapshot (Multicall3), then per bot the core planner with Auto protocol always on (own
// obligations: keys with their escrows, shuffles, shares, releases, recovery shares for a seat that
// left a resilient hand, escrow complaints, a new deck after a community failure; reveal at
// showdown), the betting strategy as soon as it is the bot's turn (an optional pause, --think),
// and between hands the seat upkeep (top-up, bond, sit in). One bot (the lowest seat) runs the
// permissionless triggers (settle, timeout, evict; CLIENT §4 trigger rule: a short random wait,
// none for the designated seat of settle and startHand, then re-read and simulate). It starts a
// hand only while a human is seated and ready, never at a bots-only table. Bots leave when no
// human has been seated for the idle time; if the human leaves mid-hand they leave at that hand's
// end, and a bot that leaves mid-hand keeps fulfilling its obligations until the hand is over.
import type { Log } from 'viem';
import {
  Action,
  BlockedActionError,
  DEFAULT_SWITCHES,
  QuorumError,
  actArgs,
  HandState,
  ObligationKind,
  SeatStatus,
  TxRevertedError,
  buildCall,
  buildFoldCall,
  enumName,
  currentHandKeys,
  fromChainPoint,
  fullKey,
  handKeyCheck,
  nextHandKeys,
  holeIndices,
  isBenignRace,
  isPreparation,
  isTrigger,
  isZeroPoint,
  keySubmittedEvents,
  mySeat,
  plan,
  planNext,
  preparationWindow,
  prepareRounds,
  preparedDeck,
  previousDeck,
  readySeatCount,
  readyForOwner,
  receivedEscrowShares,
  preparationDiscarded,
  recoverOwnCard,
  redealRoundEvents,
  rosterIndexOf,
  sameAddress,
  seatKeyPair,
  shuffleRoundEvents,
  triggerWaitMs,
  type BadEscrow,
  type ExecutorContext,
  type HandView,
  type HandKeySet,
  type KeyPair,
  type KeySubmittedEvent,
  type LocalSecrets,
  type PlannedAction,
  type Point,
  type ReceivedEscrowShare,
  type SeatView,
  type TableView,
  type Snapshot,
  type Switches,
} from '@trust-poker/core';
import type { Bot, Engine } from './engine';
import { LOW_FUNDS_RETRY_MS, LOW_FUNDS_WARN_MS, LowFundsError, OnChainRevertError } from './errors';
import { isLegal } from './policy/legal';
import { decide, describe, holeText, situationOf, strategyKind, type BotKind } from './policy/strategy';
import { actionsFromLogs, handHeader } from './handlog';
import type { HandRecord } from './policy/history';
import { declaredOf, isPersonSeat, kindLimit } from './fill';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (e: unknown) => ((e as Error)?.message ?? String(e)).split('\n')[0]!.slice(0, 200);

/**
 * PROTOCOL §4.3: the host of a private table may lower a bot limit below the bots seated.
 * The core keeps them; ours leave by themselves, the excess of each kind, highest seats first.
 * Returns the owners (lower case) of our bots that should leave.
 */
export function overLimitBots(table: TableView, ours: readonly { owner: string; kind: BotKind }[]): Set<string> {
  const out = new Set<string>();
  for (const kind of ['medium', 'strong'] as const) {
    const excess = declaredOf(table, kind) - kindLimit(table, kind);
    if (excess <= 0) continue;
    const mine = ours
      .filter((b) => b.kind === kind)
      .map((b) => ({ owner: b.owner.toLowerCase(), seat: table.seats.findIndex((s) => s.status !== SeatStatus.Empty && s.owner.toLowerCase() === b.owner.toLowerCase()) }))
      .filter((b) => b.seat >= 0)
      .sort((x, y) => y.seat - x.seat);
    for (const b of mine.slice(0, excess)) out.add(b.owner);
  }
  return out;
}

/** Why a seated bot leaves (its leave takes effect at the end of a hand it plays in), or null. */
export type LeaveReason = 'noHuman' | 'overLimit' | 'lowGas' | 'asked' | 'stopping';

/**
 * Whether a seated bot leaves now: no human left (or none for the idle time), over a bot limit the
 * host lowered, low on gas (it leaves while it still holds the gas to finish its hand: an empty
 * session key stalls the hand to the deadline and costs a penalty), asked to (`leave`, fill
 * plan) or shutting down. The first reason that applies; the reasons a bot finds itself come
 * before the requests, so they are logged when a request is not pending yet.
 */
export function leaveReason(o: { noHuman: boolean; overLimit: boolean; lowGas: boolean; asked: boolean; stopping: boolean }): LeaveReason | null {
  if (o.noHuman) return 'noHuman';
  if (o.overLimit) return 'overLimit';
  if (o.lowGas) return 'lowGas';
  if (o.asked) return 'asked';
  if (o.stopping) return 'stopping';
  return null;
}

/**
 * A human who will still be seated after this hand. Seat owners that are not bots of this roster
 * are humans (names do not matter), unless the seat declared itself a bot (PROTOCOL §4.2: another
 * roster's bot keeps no table alive).
 */
export function humanPresent(seats: readonly SeatView[], maxSeats: number, botOwners: ReadonlySet<string>): boolean {
  return seats.slice(0, maxSeats).some((s) => isPersonSeat(s, botOwners) && !s.leaveRequested);
}

/** §4.2 ready: Ready, stack > 0, full bond (and not leaving). */
export function humanReady(seats: readonly SeatView[], maxSeats: number, bond: bigint, botOwners: ReadonlySet<string>): boolean {
  return seats
    .slice(0, maxSeats)
    .some((s) => isPersonSeat(s, botOwners) && !s.leaveRequested && s.status === SeatStatus.Ready && s.stack > 0n && s.bond >= bond);
}

/**
 * Whether the bots at `seats` need the hand's events: the input deck of a shuffle round r ≥ 1 they
 * owe, of the hand's deck (ShuffleRound events) or of a new deck (RedealRound events of its
 * holders, PROTOCOL §9.2 step 2), the recovered seat's escrow for recovery shares they owe
 * (KeySubmitted, §8.11), or a prepared round r ≥ 1 of the next hand (§6.10). The other steps of a
 * new deck (re-encryption, blinds, openings, a folded holder's release) read the snapshot only.
 * The escrow recipient check reads them too (`escrowsToCheck`).
 */
export function handEventsNeeded(snap: Snapshot, seats: ReadonlySet<number>): boolean {
  const { hand, next } = snap;
  if (hand.state === HandState.Idle) return false;
  const owed = snap.obligations.some(
    (o) =>
      seats.has(o.seat) &&
      !o.fulfilled &&
      ((o.kind === ObligationKind.ShuffleRound && hand.shuffleRound >= 1) ||
        (o.kind === ObligationKind.RedealShuffle && hand.redealRound >= 1) ||
        o.kind === ObligationKind.Recovery),
  );
  const prepRound = !!next && next.handId === hand.handId + 1n && next.round >= 1 && !next.ready && seats.has(next.roster[next.round] ?? -1);
  return owed || prepRound;
}

/** An escrow to a bot whose KeySubmitted event must be read for the recipient check (§6.13). */
export interface EscrowToCheck {
  handId: bigint;
  dealerSeat: number;
  /** Its event is at or after this block (the hand's start, or the preparation's first key). */
  fromBlock: bigint;
  /** An escrow of the open preparation of the next hand (§6.10), not of the running hand. */
  prepared: boolean;
}

/**
 * The bookkeeping key of a set of escrows checked once (TableRunner.escrowsChecked). A preparation
 * that startHand adopts keeps its hand id, dealers and first block, so `prepared` is part of the
 * key: the running hand's check, which gates its hole shares (§6.13), is a new one. Without it the
 * bots would skip their hole shares in every resilient hand started from a preparation.
 */
export function escrowCheckKey(escrows: readonly EscrowToCheck[]): string {
  return escrows.map((x) => `${x.prepared ? 'p' : 'h'}${x.handId}/${x.dealerSeat}/${x.fromBlock}`).join(',');
}

/**
 * Whether a complaint discarded the preparation of the hand after `handId` (§6.10), remembered in
 * `memo`: a tick without logs (a failed or skipped read) keeps the answer instead of forgetting it,
 * so the bots do not start preparing the discarded hand again.
 */
export function rememberDiscarded(memo: Set<bigint>, handId: bigint, logs: readonly Log[] | null): boolean {
  if (memo.has(handId)) return true;
  if (!logs || !preparationDiscarded(logs, handId + 1n)) return false;
  if (memo.size > 64) memo.clear();
  memo.add(handId);
  return true;
}

/**
 * PROTOCOL §6.13: the escrows addressed to `seats` (bots in the roster) whose recipient check can
 * still lead to a complaint: the current resilient hand's in KeyGen, Shuffle and DealHole, and
 * those of an open resilient preparation of the next hand (§6.10); only dealers whose key is in.
 */
export function escrowsToCheck(snap: Snapshot, seats: readonly number[]): EscrowToCheck[] {
  const { hand, next } = snap;
  const out: EscrowToCheck[] = [];
  const mine = seats.filter((s) => rosterIndexOf(hand, s) !== null);
  if (mine.length === 0 || hand.n < 3) return out;
  const forOthers = (dealer: number) => mine.some((s) => s !== dealer);
  if (hand.resilient && (hand.state === HandState.KeyGen || hand.state === HandState.Shuffle || hand.state === HandState.DealHole)) {
    for (const p of hand.players) if (!isZeroPoint(p.pk) && forOthers(p.seat)) out.push({ handId: hand.handId, dealerSeat: p.seat, fromBlock: hand.startBlock, prepared: false });
  }
  if (next && next.resilient && next.handId === hand.handId + 1n && next.fingerprintMatches) {
    next.roster.forEach((seat, i) => {
      if ((next.keyMask & (1 << i)) !== 0 && forOthers(seat)) out.push({ handId: next.handId, dealerSeat: seat, fromBlock: next.startBlock, prepared: true });
    });
  }
  return out;
}

/** KeySubmitted events of a read, decoded once per read. */
const keyEventCache = new WeakMap<readonly Log[], KeySubmittedEvent[]>();
function keyEvents(logs: readonly Log[]): KeySubmittedEvent[] {
  let out = keyEventCache.get(logs);
  if (!out) {
    out = keySubmittedEvents(logs);
    keyEventCache.set(logs, out);
  }
  return out;
}

/** The events hold `x`'s KeySubmitted (at or after its block). */
function hasKeyEvent(logs: readonly Log[], x: EscrowToCheck): boolean {
  return keyEvents(logs).some((ev) => (ev.block ?? 0n) >= x.fromBlock && ev.handId === x.handId && ev.seat === x.dealerSeat);
}

/**
 * A failed escrow still worth a complaint: of the current hand, or of the open preparation while
 * its dealer's prepared key is in (a discarded preparation leaves old events behind).
 */
function stillComplainable(snap: Snapshot, x: BadEscrow): boolean {
  if (!x.prepared) return x.handId === snap.hand.handId;
  const next = snap.next;
  if (!next || next.handId !== x.handId || !next.fingerprintMatches) return false;
  const i = next.roster.indexOf(x.dealerSeat);
  return i >= 0 && (next.keyMask & (1 << i)) !== 0;
}

interface Failure {
  n: number;
  until: number;
}

export class TableRunner {
  /** Bots of this process that sit (or are joining) here. */
  readonly bots = new Set<Bot>();
  /** Bots asked to leave (fill plan, `leave`, shutdown). */
  readonly leaving = new Set<Bot>();
  snap: Snapshot | null = null;
  private fetchedAt = 0;
  private minBlock = 0n;
  private inflight = new Set<string>();
  private failures = new Map<string, Failure>();
  private holes = new Map<string, [number, number]>();
  /** c1 of each bot's own hole cards, recorded when the final deck is first read (THREAT_MODEL §4.5). */
  private ownC1 = new Map<string, Point[]>();
  /**
   * c1 of the used cards per hand and deck generation, shared by the table's bots: fixed once the
   * deck is final (DealHole on; a new deck after a community failure, PROTOCOL §9, gets new
   * community cards), so each card is read once per deck instead of once per bot and obligation.
   * The quorum check still reads every c1 from two endpoints before a share is computed.
   */
  private c1Cache = new Map<string, Promise<Point>>();

  private c1(hand: HandView, idx: number): Promise<Point> {
    const key = `${hand.handId}/${hand.deckGen}/${idx}`;
    let p = this.c1Cache.get(key);
    if (!p) {
      if (this.c1Cache.size > 256) this.c1Cache.clear();
      // fromChainPoint checks the point (PROTOCOL §2.7): an invalid one rejects and is not kept.
      p = this.engine.reader.source.readCard(this.tableId, idx).then((c) => fromChainPoint(c.c1));
      // A failed read is not kept: the next caller reads again.
      p.catch(() => this.c1Cache.delete(key));
      this.c1Cache.set(key, p);
    }
    return p;
  }
  private handKeys = new Map<string, HandKeySet>();
  private seatKeys = new Map<string, KeyPair>();
  /**
   * PROTOCOL §6.13 recipient check: the escrows (escrowsToCheck) whose KeySubmitted events were all
   * read once, so the hand's events are not read again for them; the failed escrows per bot (owner)
   * found then, kept until the hand moves on (the planner turns them into complaints).
   */
  private escrowsChecked = '';
  private badEscrows = new Map<string, BadEscrow[]>();
  private escrowMemo = new WeakMap<readonly Log[], Map<string, { shares: Map<number, ReceivedEscrowShare>; bad: BadEscrow[]; complete: boolean }>>();
  /** Per owner and hand: every escrow addressed to the bot was read and judged (§6.13 window). */
  private escrowComplete = new Map<string, boolean>();
  /**
   * Hands whose next-hand preparation a complaint discarded (§6.10), sticky like escrowComplete:
   * a tick without logs must not forget it and start preparing the discarded hand again.
   */
  private discardedFor = new Set<bigint>();
  private badWarned = new Set<string>();
  private turn: { key: string; at: number } | null = null;
  /** The running hand's participants (for the learning strategies), observed when it is over. */
  private openHand: { record: HandRecord; handId: bigint; startBlock: bigint } | null = null;
  private idleSince: number | null = null;
  private humanSeenAt: number;
  private leaveSent = new Map<string, number>();
  private upkeepAt = new Map<string, number>();
  private fundsWarnedAt = new Map<string, number>();
  private done: Promise<void> | null = null;

  constructor(
    readonly tableId: bigint,
    readonly engine: Engine,
  ) {
    this.humanSeenAt = Date.now();
  }

  private get log() {
    return this.engine.log;
  }

  start(): Promise<void> {
    this.done ??= this.loop();
    return this.done;
  }

  /** Chain time now: snapshot timestamp plus the wall-clock time since it was read. */
  private chainNow(): bigint {
    return (this.snap?.timestamp ?? 0n) + BigInt(Math.floor((Date.now() - this.fetchedAt) / 1000));
  }

  private async loop(): Promise<void> {
    for (;;) {
      let delay = this.engine.opts.pollMs;
      try {
        // The running hand's reads, obligations and turns go first (rpc.ts lanes); the runner may
        // have been started from the lobby loop's low lane.
        delay = await this.engine.limiter.withPriority('high', () => this.tick());
      } catch (e) {
        this.log.warn(`t#${this.tableId}: ${short(e)}`);
        delay = Math.max(this.engine.opts.pollMs * 3, 3000);
      }
      if (!this.bots.size) break;
      await sleep(delay);
    }
    this.engine.runnerDone(this);
  }

  /** A snapshot at or after our last receipt (load-balanced RPC nodes may lag). */
  async fresh(): Promise<Snapshot> {
    for (let i = 0; ; i++) {
      const s = await this.engine.reader.snapshot(this.tableId);
      if (s.blockNumber >= this.minBlock || i >= 8) {
        if (!this.snap || s.blockNumber >= this.snap.blockNumber) {
          this.snap = s;
          this.fetchedAt = Date.now();
        }
        return s;
      }
      await sleep(400 + 200 * i);
    }
  }

  noteBlock(b: bigint): void {
    if (b > this.minBlock) this.minBlock = b;
  }

  /** One pass; returns the delay before the next one. */
  async tick(): Promise<number> {
    const opts = this.engine.opts;
    const snap = await this.fresh();
    const { table, hand } = snap;
    const maxSeats = table.params.maxSeats;
    const owners = this.engine.botOwners;

    // Bots that no longer sit here (left, evicted, or a join that failed) are released.
    for (const b of [...this.bots]) {
      if (mySeat(table, b.owner.address) === null && !this.engine.isJoining(b, this.tableId)) {
        this.bots.delete(b);
        this.leaving.delete(b);
        this.engine.detach(b, this.tableId);
      }
    }
    if (!this.bots.size) return 0;
    const seated = [...this.bots].filter((b) => mySeat(table, b.owner.address) !== null);
    // At most once a minute per bot; sets lowGas, which makes the bot leave below.
    for (const b of seated) void this.engine.checkGas(b);

    await this.trackHand(snap, seated);

    const now = Date.now();
    const present = humanPresent(table.seats, maxSeats, owners);
    if (present) this.humanSeenAt = now;
    if (hand.state === HandState.Idle) this.idleSince ??= now;
    else this.idleSince = null;

    // Leaving (leaveReason): a running hand is finished first (leave takes effect at its end).
    const over = overLimitBots(table, seated.map((b) => ({ owner: b.owner.address, kind: strategyKind(b.strategy) })));
    for (const b of seated) {
      const seat = table.seats[mySeat(table, b.owner.address)!]!;
      if (seat.leaveRequested) continue;
      const inHand = hand.state !== HandState.Idle && rosterIndexOf(hand, mySeat(table, b.owner.address)!) !== null;
      const why = leaveReason({
        noHuman: !present && (inHand || now - this.humanSeenAt >= opts.idleLeaveMs),
        overLimit: over.has(b.owner.address.toLowerCase()),
        lowGas: b.lowGas,
        asked: this.leaving.has(b),
        stopping: this.engine.stopping,
      });
      if (!why) continue;
      if (!this.leaving.has(b)) {
        const after = inHand ? ' after this hand' : '';
        if (why === 'noHuman') this.log.event(b.label, inHand ? 'no human left: leaving after this hand' : `no human for ${Math.round((now - this.humanSeenAt) / 1000)} s: leaving`, { table: this.tableId });
        else if (why === 'overLimit') this.log.event(b.label, `the host lowered the ${strategyKind(b.strategy)} bot limit: leaving${after}`, { table: this.tableId });
        else if (why === 'lowGas') this.log.event(b.label, `low on gas: leaving${after}`, { table: this.tableId });
      }
      this.leaving.add(b);
      await this.leave(b, seat);
    }

    // Protocol obligations and triggers.
    const leader = seated.map((b) => ({ b, s: mySeat(table, b.owner.address)! })).sort((x, y) => x.s - y.s)[0]?.b;
    const startOk =
      !this.engine.stopping &&
      hand.state === HandState.Idle &&
      this.idleSince !== null &&
      now - this.idleSince >= opts.handPauseMs &&
      humanReady(table.seats, maxSeats, table.params.bond, owners) &&
      readySeatCount(table) >= 2 &&
      // a bot on its way to this table plays the next hand too
      ![...this.bots].some((b) => this.engine.isJoining(b, this.tableId));
    let busy = false;
    for (const b of seated) await this.recordOwnC1(b, snap);
    const logs = await this.eventsIfNeeded(snap, seated);
    // CLIENT §5a: the seated bots' shuffle rounds are prepared as soon as J is known (one prover job
    // at a time), also the next hand's prepared rounds (§6.10, low priority).
    prepareRounds(this.engine.rounds, hand, this.tableId, seated.map((b) => mySeat(table, b.owner.address)!), snap.next, { startNext: !this.engine.stopping });
    const results = await Promise.all(
      seated.map(async (b) => {
        const sw: Switches = {
          ...DEFAULT_SWITCHES,
          autoProtocol: true,
          autoReveal: true,
          autoSettle: b === leader,
          autoTimeout: b === leader,
          autoEvict: b === leader,
          autoStart: false,
          offline: false,
        };
        const { local } = this.context(b, snap, logs);
        const r = plan({ tableId: this.tableId, hand, table, obligations: snap.obligations, identity: { owner: b.owner.address }, switches: sw, local, now: this.chainNow() });
        if (!r.action) return false;
        await this.execute(b, r.action, sw, logs);
        return true;
      }),
    );
    busy = results.some(Boolean);
    if (busy) return 0;

    // PROTOCOL §6.10: bots that owe nothing prepare the next hand in the background (low
    // prover priority; the loop goes on with betting meanwhile). Not while the bots are stopping
    // or leaving: their seats will not play it.
    if (!this.engine.stopping) {
      for (const b of seated) {
        const seat = mySeat(table, b.owner.address)!;
        if (this.leaving.has(b) || snap.obligations.some((o) => o.seat === seat && !o.fulfilled)) continue;
        const sw: Switches = { ...DEFAULT_SWITCHES, autoProtocol: true, offline: false };
        const { local } = this.context(b, snap, logs);
        const r = planNext({ tableId: this.tableId, hand, table, obligations: snap.obligations, identity: { owner: b.owner.address }, switches: sw, local, next: snap.next });
        // Optional work: its reads wait behind the running hand's (its transaction, once sent, does not).
        const action = r.action;
        if (action && !this.inflight.has(action.key)) void this.engine.limiter.withPriority('low', () => this.execute(b, action, sw, logs));
      }
    }

    // Betting.
    const turnDelay = await this.bet(snap, seated);
    if (turnDelay !== null) return turnDelay;

    // Between hands: upkeep, then (leader) start the next hand.
    if (hand.state === HandState.Idle && present) {
      for (const b of seated) if (!this.leaving.has(b) && (await this.upkeep(b, snap))) busy = true;
      if (busy) return 0;
    }
    if (startOk && leader && !this.leaving.has(leader)) {
      const a: PlannedAction = { type: 'startHand', tableId: this.tableId, handId: table.handId, key: `t${this.tableId}/h${table.handId}/startHand`, reason: 'human ready: startHand()' };
      if (!this.paused(a.key)) {
        await this.execute(leader, a, { ...DEFAULT_SWITCHES, autoStart: true, offline: false }, null);
        return 0;
      }
    }
    // Every poll interval while a human sits here (a human's action is seen at once), slower at an
    // empty table.
    if (hand.state === HandState.Idle) return Math.max(opts.pollMs, present ? 1000 : 3000);
    return opts.pollMs;
  }

  /**
   * For the learning strategies (strong): remember a running hand's participants while a bot of
   * this process plays it; once it is over, read its actions from the events and hand the record
   * to the engine (opponent book). Failures only skip that hand.
   */
  private async trackHand(snap: Snapshot, seated: readonly Bot[]): Promise<void> {
    const { hand, table } = snap;
    const open = this.openHand;
    if (open && (hand.handId !== open.handId || hand.state === HandState.Idle)) {
      this.openHand = null;
      try {
        const logs = await this.engine.reader.source.readHandEvents(this.tableId, open.startBlock);
        this.engine.observeHand({ ...open.record, actions: actionsFromLogs(logs, open.handId) });
      } catch (e) {
        this.log.debug(`t#${this.tableId}: hand ${open.handId} not observed: ${short(e)}`);
      }
    }
    if (!this.openHand && this.engine.needsHistory && hand.state !== HandState.Idle && seated.some((b) => rosterIndexOf(hand, mySeat(table, b.owner.address)!) !== null)) {
      this.openHand = { record: handHeader(this.tableId, hand, table), handId: hand.handId, startBlock: hand.startBlock };
    }
  }

  private paused(key: string): boolean {
    const f = this.failures.get(key);
    return !!f && f.until > Date.now();
  }

  private fail(b: Bot, key: string, what: string, e: unknown): void {
    const f = this.failures.get(key) ?? { n: 0, until: 0 };
    f.n++;
    f.until = Date.now() + Math.min(60_000, 2000 * 2 ** (f.n - 1));
    this.failures.set(key, f);
    if (this.failures.size > 500) this.failures.clear();
    this.log.warn(`${b.label} t#${this.tableId} ${what} failed (${f.n}x, retry in ${Math.round((f.until - Date.now()) / 1000)} s): ${short(e)}`);
  }

  /**
   * The executor refused or could not confirm its inputs yet (BlockedActionError: a local guard or
   * missing data; QuorumError: endpoints did not agree): not a failure, wait briefly and retry.
   */
  private wait(b: Bot, key: string, what: string, e: Error): void {
    const f = this.failures.get(key) ?? { n: 0, until: 0 };
    f.n++;
    f.until = Date.now() + Math.min(10_000, 1000 * 2 ** Math.min(f.n - 1, 4));
    this.failures.set(key, f);
    if (f.n >= 5 && f.n % 5 === 0) this.log.warn(`${b.label} t#${this.tableId} ${what}: still waiting (${f.n}x): ${short(e)}`);
    else this.log.debug(`${b.label} t#${this.tableId} ${what}: waiting: ${short(e)}`);
  }

  /** Waits instead of failing for refused / unconfirmed inputs and for a turn that moved on. */
  private isWait(e: unknown): e is Error {
    return e instanceof BlockedActionError || e instanceof QuorumError;
  }

  /**
   * c1 of the bot's own hole cards in this hand, read once the deck is final (DealHole or later,
   * a new deck's making included: the hole cards stay those of the first deck) and kept for the
   * hand: shares for these points are refused outside the showdown, whatever deck index a (forged)
   * obligation names (executor `ownHoleC1`).
   */
  private async recordOwnC1(b: Bot, snap: Snapshot): Promise<void> {
    const { hand, table } = snap;
    if (hand.state < HandState.DealHole || (hand.state > HandState.Showdown && hand.state !== HandState.Redeal)) return;
    const seat = mySeat(table, b.owner.address);
    const ri = seat === null ? null : rosterIndexOf(hand, seat);
    const id = `${b.owner.address}/${hand.handId}`;
    if (ri === null || this.ownC1.has(id)) return;
    const pts = await Promise.all(holeIndices(hand.n, ri).map((idx) => this.c1(hand, idx)));
    if (this.ownC1.size > 64) this.ownC1.clear();
    this.ownC1.set(id, pts);
  }

  /**
   * Events of the current hand, only when a bot here needs them (`handEventsNeeded`), or for the
   * recipient check of escrows to the bots not done yet (§6.13).
   */
  private async eventsIfNeeded(snap: Snapshot, bots: readonly Bot[]): Promise<Log[] | null> {
    const seats = new Set(bots.map((b) => mySeat(snap.table, b.owner.address)).filter((x): x is number => x !== null));
    const escrows = escrowsToCheck(snap, [...seats]);
    const escrowKey = escrowCheckKey(escrows);
    const checkEscrows = escrows.length > 0 && escrowKey !== this.escrowsChecked;
    if (!handEventsNeeded(snap, seats) && !checkEscrows) return null;
    const logs = await this.engine.reader.source.readHandEvents(this.tableId, snap.hand.startBlock);
    // Done once every escrow's event is in (a lagging node may not have the newest yet).
    if (checkEscrows && escrows.every((x) => hasKeyEvent(logs, x))) this.escrowsChecked = escrowKey;
    return logs;
  }

  private seatKey(b: Bot, seat: number): KeyPair {
    const id = `${b.owner.address}/${seat}`;
    let k = this.seatKeys.get(id);
    if (!k) {
      const e = this.engine;
      k = seatKeyPair(e.crypto, b.master, { chainId: e.chainId, core: e.core, tableId: this.tableId, seat, owner: b.owner.address });
      if (this.seatKeys.size > 64) this.seatKeys.clear();
      this.seatKeys.set(id, k);
    }
    return k;
  }

  /**
   * Escrow shares the bot received (recovery, §8.11) and the escrows to it that fail the recipient
   * check (complaints, §6.13), from the hand's events; without events, the failed escrows found at
   * the last read that still apply.
   */
  private escrow(b: Bot, snap: Snapshot, logs: Log[] | null): { shares: Map<number, ReceivedEscrowShare>; bad: BadEscrow[]; complete: boolean } {
    const owner = b.owner.address;
    const seat = mySeat(snap.table, owner);
    if (!logs || seat === null) {
      return {
        shares: new Map(),
        bad: (this.badEscrows.get(owner) ?? []).filter((x) => stillComplainable(snap, x)),
        complete: this.escrowComplete.get(`${owner}/${snap.hand.handId}`) ?? !snap.hand.resilient,
      };
    }
    let memo = this.escrowMemo.get(logs);
    if (!memo) {
      memo = new Map();
      this.escrowMemo.set(logs, memo);
    }
    let r = memo.get(owner);
    if (!r) {
      const e = this.engine;
      const all = receivedEscrowShares(e.crypto, {
        hand: snap.hand,
        ...(snap.next ? { next: snap.next } : {}),
        mySeat: seat,
        skEnc: this.seatKey(b, seat).sk,
        events: keyEvents(logs),
        ctx: { chainId: e.chainId, core: e.core, tableId: this.tableId, table: snap.table },
      });
      r = { shares: all.shares, bad: all.bad.filter((x) => stillComplainable(snap, x)), complete: all.complete };
      memo.set(owner, r);
      if (this.escrowComplete.size > 256) this.escrowComplete.clear();
      this.escrowComplete.set(`${owner}/${snap.hand.handId}`, all.complete);
      this.badEscrows.set(owner, r.bad);
      for (const x of r.bad) {
        const tag = `${owner}/${x.handId}/${x.dealerSeat}/${x.hash}`;
        if (this.badWarned.has(tag)) continue;
        if (this.badWarned.size > 256) this.badWarned.clear();
        this.badWarned.add(tag);
        this.log.warn(`${b.label} t#${this.tableId}: ${x.prepared ? 'prepared ' : ''}hand ${x.handId}: the escrow share from seat ${x.dealerSeat} fails the recipient check: complaining (PROTOCOL §6.13)`);
      }
    }
    return r;
  }

  /** The bot's keys in the current hand (§6.1): the hand key, in a resilient hand the board key. */
  private keysOf(b: Bot, snap: Snapshot): HandKeySet | null {
    const seat = mySeat(snap.table, b.owner.address);
    if (seat === null || snap.hand.state === HandState.Idle || rosterIndexOf(snap.hand, seat) === null) return null;
    // The key the chain holds decides between the hand's keys and adopted prepared ones (§6.10).
    const onChain = snap.hand.players.find((p) => p.seat === seat)?.pk;
    const id = `${b.owner.address}/${snap.hand.handId}/${seat}/${snap.hand.resilient ? 'r' : 's'}/${onChain?.xHi ?? 0n}:${onChain?.xLo ?? 0n}`;
    let k = this.handKeys.get(id);
    if (!k) {
      k = currentHandKeys(this.engine.crypto, b.master, { chainId: this.engine.chainId, core: this.engine.core, tableId: this.tableId, handId: snap.hand.handId, seat, owner: b.owner.address }, snap.hand, snap.table);
      if (this.handKeys.size > 64) this.handKeys.clear();
      this.handKeys.set(id, k);
    }
    return k;
  }

  private context(b: Bot, snap: Snapshot, logs: Log[] | null): { local: LocalSecrets; ctx: ExecutorContext } {
    const e = this.engine;
    const seat = mySeat(snap.table, b.owner.address);
    const ri = seat === null ? null : rosterIndexOf(snap.hand, seat);
    const handKeys = this.keysOf(b, snap);
    const rounds = logs ? shuffleRoundEvents(logs) : [];
    const prev = previousDeck(snap.hand, rounds, logs ? redealRoundEvents(logs) : []);
    const prepared = preparedDeck(snap.next, rounds);
    const nextKeys =
      seat !== null && preparationWindow(snap.hand) && ri !== null
        ? nextHandKeys(e.crypto, b.master, { chainId: e.chainId, core: e.core, tableId: this.tableId, handId: snap.hand.handId, seat, owner: b.owner.address }, snap.hand, snap.table)
        : null;
    const { shares: escrow, bad, complete } = this.escrow(b, snap, logs);
    const seatKey = seat === null ? null : this.seatKey(b, seat);
    const paused = new Set([...this.failures].filter(([, f]) => f.until > Date.now()).map(([k]) => k));
    const local: LocalSecrets = {
      masterReady: true,
      handKeyMatchesChain: handKeyCheck(snap.hand, ri, handKeys),
      previousDeck: prev.status,
      nextDeck: logs ? prepared.status : 'loading',
      escrowSharesFor: new Set(escrow.keys()),
      badEscrows: bad.map((x) => ({ handId: x.handId, dealerSeat: x.dealerSeat, prepared: x.prepared })),
      // DealHole shares of a resilient hand wait until every escrow to the bot is checked (§6.13).
      escrowsChecked: complete,
      nextDiscarded: rememberDiscarded(this.discardedFor, snap.hand.handId, logs),
      pending: this.inflight,
      paused,
    };
    const ctx: ExecutorContext = {
      crypto: e.crypto,
      prover: e.scheduler,
      hand: snap.hand,
      ...(prev.deck ? { previousDeck: prev.deck } : {}),
      ...(handKeys ? { handKeys } : {}),
      ...(seatKey ? { seatKey } : {}),
      table: { chainId: e.chainId, core: e.core, owner: b.owner.address },
      readC1: (i) => this.c1(snap.hand, i),
      // PROTOCOL §9.2: a new deck's holders (folded ones too) re-encrypt their hole cards from
      // their ciphertexts and shares.
      readCard: (i) => e.reader.source.readCard(this.tableId, i),
      ...(snap.redeal ? { redeal: snap.redeal } : {}),
      tableView: snap.table,
      escrow,
      badEscrows: bad,
      ...(e.confirmInputs ? { confirmInputs: e.confirmInputs } : {}),
      rounds: e.rounds,
      ...(this.ownC1.has(`${b.owner.address}/${snap.hand.handId}`) ? { ownHoleC1: this.ownC1.get(`${b.owner.address}/${snap.hand.handId}`)! } : {}),
      ...(snap.next ? { next: snap.next } : {}),
      ...(prepared.deck ? { nextDeck: prepared.deck } : {}),
      ...(nextKeys ? { nextHandKeys: nextKeys } : {}),
    };
    return { local, ctx };
  }

  private async execute(b: Bot, a: PlannedAction, sw: Switches, logs: Log[] | null): Promise<void> {
    if (this.inflight.has(a.key)) return;
    this.inflight.add(a.key);
    const handId = this.snap?.hand.handId ?? null;
    try {
      let snap = this.snap!;
      if (isTrigger(a)) {
        // CLIENT §4: wait 0–3 s, re-read, re-plan; sendContractTx simulates before sending.
        // The designated seat sends settle / startHand at once, the others wait as backups.
        await sleep(triggerWaitMs(a, snap.hand, mySeat(snap.table, b.owner.address)));
        snap = await this.fresh();
        this.inflight.delete(a.key);
        const again =
          a.type === 'startHand'
            ? humanReady(snap.table.seats, snap.table.params.maxSeats, snap.table.params.bond, this.engine.botOwners) && snap.hand.state === HandState.Idle && readySeatCount(snap.table) >= 2
            : plan({ tableId: this.tableId, hand: snap.hand, table: snap.table, obligations: snap.obligations, identity: { owner: b.owner.address }, switches: sw, local: this.context(b, snap, logs).local, now: this.chainNow() }).action?.key === a.key;
        this.inflight.add(a.key);
        if (!again) return;
      }
      const { ctx } = this.context(b, snap, logs);
      const t0 = performance.now();
      const call = await buildCall(ctx, a);
      const provingMs = Math.round(performance.now() - t0);
      const r = await this.engine.sendGame(b, snap, call.functionName, call.args, { table: this.tableId, hand: a.type === 'startHand' ? null : snap.hand.handId, provingMs });
      this.noteBlock(r.blockNumber);
      this.failures.delete(a.key);
      this.log.event(b.label, actionText(a, snap), { table: this.tableId, hand: a.type === 'startHand' ? snap.table.handId + 1n : handId });
    } catch (e) {
      if (e instanceof TxRevertedError && isBenignRace(a, e.errorName)) return;
      // A trigger whose simulation passed but whose transaction reverted lost a race (the human's
      // client settled or started the hand in the same block): nothing to retry once a fresh
      // snapshot no longer asks for it.
      if (e instanceof OnChainRevertError && isTrigger(a) && (await this.stillPlanned(b, a, sw, logs)) === false) {
        this.log.debug(`${b.label} t#${this.tableId} ${a.reason}: lost the race (${e.hash})`);
        return;
      }
      if (this.isWait(e)) {
        this.wait(b, a.key, a.reason, e);
        return;
      }
      if (isPreparation(a)) {
        // §6.10: optional work; the hand starts the normal way. Not tried again in this hand.
        this.failures.set(a.key, { n: 1, until: Date.now() + 10 * 60_000 });
        this.log.warn(`${b.label} t#${this.tableId} ${a.reason} failed (not retried): ${short(e)}`);
        return;
      }
      this.fail(b, a.key, a.reason, e);
    } finally {
      this.inflight.delete(a.key);
    }
  }

  /** Whether a fresh snapshot still plans `a` for `b` (null: the snapshot could not be read). */
  private async stillPlanned(b: Bot, a: PlannedAction, sw: Switches, logs: Log[] | null): Promise<boolean | null> {
    try {
      const snap = await this.fresh();
      if (a.type === 'startHand') return snap.hand.state === HandState.Idle && snap.table.handId === a.handId;
      const r = plan({ tableId: this.tableId, hand: snap.hand, table: snap.table, obligations: snap.obligations, identity: { owner: b.owner.address }, switches: sw, local: this.context(b, snap, logs).local, now: this.chainNow() });
      return r.action?.key === a.key;
    } catch {
      return null;
    }
  }

  /** Own hole cards (M = c2 − acc − q·c1, q the full key, once every other share is in), cached per hand. */
  private async holeCards(b: Bot, snap: Snapshot): Promise<[number, number] | null> {
    const id = `${b.owner.address}/${snap.hand.handId}`;
    const hit = this.holes.get(id);
    if (hit) return hit;
    const seat = mySeat(snap.table, b.owner.address);
    const keys = this.keysOf(b, snap);
    if (seat === null || !keys) return null;
    const q = fullKey(this.engine.crypto, keys).sk;
    const ri = rosterIndexOf(snap.hand, seat)!;
    const e = this.engine;
    const out: number[] = [];
    // Both cards in one batch (Multicall3 where the chain has it).
    const idxs = holeIndices(snap.hand.n, ri);
    const reads = await Promise.all(idxs.map((idx) => e.reader.source.readCard(this.tableId, idx)));
    for (const s of reads) {
      if (!readyForOwner(s.mask, snap.hand.n, ri)) return null;
      const c = recoverOwnCard(e.crypto, e.cardTable, { c1: fromChainPoint(s.c1), c2: fromChainPoint(s.c2), acc: fromChainPoint(s.acc), mask: s.mask }, q).cardId;
      if (!c) return null;
      out.push(c);
    }
    const cards: [number, number] = [out[0]!, out[1]!];
    if (this.holes.size > 64) this.holes.clear();
    this.holes.set(id, cards);
    return cards;
  }

  /** The bot to act, after its pause if `--think` sets one; returns a delay while pausing, null if no bot acts. */
  private async bet(snap: Snapshot, seated: readonly Bot[]): Promise<number | null> {
    const { hand, table } = snap;
    if (hand.state !== HandState.Bet) {
      this.turn = null;
      return null;
    }
    const me = hand.players[hand.toAct];
    const b = me ? seated.find((x) => mySeat(table, x.owner.address) === me.seat) : undefined;
    if (!me || !b) return null;
    const key = `${hand.handId}/${hand.street}/${hand.toAct}/${hand.currentBet}/${me.streetAmount}/${hand.pot}`;
    if (this.paused(`bet/${key}`)) return 1000;
    const opts = this.engine.opts;
    if (this.turn?.key !== key) {
      // Optional pause (--think, none by default), never close to the action deadline.
      const leftMs = Number(hand.deadline - snap.timestamp) * 1000 - (Date.now() - this.fetchedAt);
      const [lo, hi] = opts.thinkMs;
      const want = lo + Math.random() * (hi - lo);
      const think = Math.max(0, Math.min(want, leftMs - 15_000));
      this.turn = { key, at: Date.now() + think };
      if (think > 0) return Math.min(think, 1000);
    }
    const wait = this.turn.at - Date.now();
    if (wait > 0) return Math.min(wait, 1000);
    const hole = await this.holeCards(b, snap);
    const strategy = this.engine.strategyOf(b);
    let record: HandRecord | undefined;
    if (hole && strategy.observe) {
      // The strong strategy reads the hand's actions so far; without them it plays `medium-loose`.
      try {
        const logs = await this.engine.reader.source.readHandEvents(this.tableId, hand.startBlock);
        record = { ...handHeader(this.tableId, hand, table), actions: actionsFromLogs(logs, hand.handId) };
      } catch (e) {
        this.log.debug(`${b.label} t#${this.tableId}: hand history unavailable: ${short(e)}`);
      }
    }
    const s = hole ? situationOf(hand, table, me.seat, hole, record) : null;
    const leftMs = Number(hand.deadline - snap.timestamp) * 1000 - (Date.now() - this.fetchedAt);
    // A lagging node may not show every hole share yet: read again, unless the deadline is near.
    if (!s && leftMs > 20_000) return 1000;
    let text: string;
    let decision;
    let why: string;
    if (!s) {
      // Cannot see the cards (should not happen once the deal is complete): check, else fold.
      decision = hand.currentBet === me.streetAmount ? { action: Action.Check } : { action: Action.Fold };
      why = 'hole cards unreadable';
      text = decision.action === Action.Check ? 'check' : 'fold';
    } else {
      ({ decision, why } = decide(strategy, s, this.engine.rng));
      if (!isLegal(decision, s.state)) {
        this.log.warn(`${b.label} t#${this.tableId}: strategy produced an illegal action ${JSON.stringify(decision, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}; folding/checking instead`);
        decision = s.state.me.streetAmount === s.state.currentBet ? { action: Action.Check } : { action: Action.Fold };
      }
      text = describe(decision, s.state);
    }
    try {
      const t0 = performance.now();
      let fn = 'act';
      // PROTOCOL §7.2: the action names the turn it answers (handId, street, currentBet of the
      // snapshot the decision was made on); a stale one reverts with StaleAction.
      let args: readonly unknown[] = actArgs(hand, this.tableId, decision.action, decision.raiseTo ?? 0n);
      if (decision.action === Action.Fold) {
        // A voluntary fold carries the release shares of the unrevealed board (PROTOCOL §6.5).
        const call = await buildFoldCall(this.context(b, snap, null).ctx, this.tableId, me.seat);
        fn = call.functionName;
        args = call.args;
      }
      const provingMs = Math.round(performance.now() - t0);
      const r = await this.engine.sendGame(b, snap, fn, args, { table: this.tableId, hand: hand.handId, provingMs });
      this.noteBlock(r.blockNumber);
      this.turn = null;
      const street = enumName({ Preflop: 0, Flop: 1, Turn: 2, River: 3 }, hand.street).toLowerCase();
      this.log.event(b.label, text, { table: this.tableId, hand: hand.handId }, { street, hole: hole ? holeText(hole) : null, board: s ? holeText(s.board) : null, why });
      this.log.debug(`${b.label} t#${this.tableId} h#${hand.handId} ${street} [${hole ? holeText(hole) : '??'}] ${why}`);
    } catch (e) {
      if (e instanceof TxRevertedError && e.errorName === 'StaleAction') {
        // The turn moved on (a timeout, or our view was behind): decide again on a fresh snapshot.
        this.log.debug(`${b.label} t#${this.tableId} h#${hand.handId}: ${text} is stale, the turn moved on`);
        this.turn = null;
        return 0;
      }
      if (this.isWait(e)) this.wait(b, `bet/${key}`, `bet ${text}`, e);
      else this.fail(b, `bet/${key}`, `bet ${text}`, e);
    }
    return 0;
  }

  /** Seat upkeep between hands: full bond, top-up below the threshold, sit back in. True if it sent something. */
  private async upkeep(b: Bot, snap: Snapshot): Promise<boolean> {
    const { table } = snap;
    const s = mySeat(table, b.owner.address);
    if (s === null) return false;
    const seat = table.seats[s]!;
    const p = table.params;
    const key = `${b.owner.address}/${table.handId}`;
    const fundsKey = `${b.owner.address}/funds`;
    if ((this.upkeepAt.get(key) ?? 0) > Date.now() || (this.upkeepAt.get(fundsKey) ?? 0) > Date.now()) return false;
    const opts = this.engine.opts;
    const target = this.engine.buyInFor(p);
    try {
      if (seat.bond < p.bond) {
        await this.engine.lockMore(b, this, seat, 'topUpBond', [this.tableId], p.bond - seat.bond);
        this.log.event(b.label, `bond restored to ${p.bond}`, { table: this.tableId });
        return true;
      }
      if (seat.stack < BigInt(opts.topUpBelowBB) * p.bigBlind && seat.stack < target) {
        const add = (target < p.maxBuyIn ? target : p.maxBuyIn) - seat.stack;
        if (add > 0n) {
          await this.engine.lockMore(b, this, seat, 'topUp', [this.tableId, add], add);
          this.log.event(b.label, `${seat.stack === 0n ? 'rebuy' : 'top-up'} +${add} (stack ${seat.stack + add})`, { table: this.tableId });
          return true;
        }
      }
      if (seat.status === SeatStatus.SittingOut && seat.stack > 0n && seat.bond >= p.bond && !seat.leaveRequested) {
        const r = await this.engine.sendGame(b, snap, 'sitIn', [this.tableId], { table: this.tableId, hand: null, provingMs: 0 });
        this.noteBlock(r.blockNumber);
        this.log.event(b.label, 'sat in', { table: this.tableId });
        return true;
      }
    } catch (e) {
      if (e instanceof LowFundsError) {
        // The owner must be funded by hand: try again in 10 minutes, say so once per half hour.
        this.upkeepAt.set(fundsKey, Date.now() + LOW_FUNDS_RETRY_MS);
        const warned = this.fundsWarnedAt.get(b.owner.address) ?? 0;
        if (Date.now() - warned >= LOW_FUNDS_WARN_MS) {
          this.fundsWarnedAt.set(b.owner.address, Date.now());
          this.log.warn(`${b.label} t#${this.tableId} upkeep: ${short(e)}`);
        }
        return false;
      }
      this.upkeepAt.set(key, Date.now() + 30_000);
      this.log.warn(`${b.label} t#${this.tableId} upkeep failed (retry in 30 s): ${short(e)}`);
    }
    return false;
  }

  private async leave(b: Bot, seat: SeatView): Promise<void> {
    const last = this.leaveSent.get(b.owner.address) ?? 0;
    if (Date.now() - last < 15_000) return;
    this.leaveSent.set(b.owner.address, Date.now());
    try {
      const asOwner = !sameAddress(seat.operator, b.session.address);
      const r = await this.engine.send(b, asOwner ? 'owner' : 'session', 'leaveTable', [this.tableId], { table: this.tableId, hand: null, provingMs: 0 });
      this.noteBlock(r.blockNumber);
      const s = this.snap?.hand;
      const deferred = !!s && s.state !== HandState.Idle && s.players.some((p) => sameAddress(this.snap!.table.seats[p.seat]?.owner, b.owner.address));
      this.log.event(b.label, deferred ? 'leaving at the end of this hand' : `left (stack ${seat.stack} + bond ${seat.bond} back to the owner)`, { table: this.tableId });
    } catch (e) {
      this.log.warn(`${b.label} t#${this.tableId} leave failed: ${short(e)}`);
    }
  }
}

const SHARE_KIND: Partial<Record<number, string>> = {
  [ObligationKind.HoleShares]: 'hole shares',
  [ObligationKind.StreetShares]: 'board shares',
  [ObligationKind.Release]: 'release shares',
  [ObligationKind.RunoutShares]: 'runout shares',
  [ObligationKind.ShowdownReveal]: 'showdown reveal',
};

function actionText(a: PlannedAction, snap: Snapshot): string {
  switch (a.type) {
    case 'startHand':
      return 'started a hand';
    case 'submitKey':
      return snap.hand.resilient ? 'key with escrow' : 'key';
    case 'submitShuffle':
      return `shuffle ${a.round + 1}/${snap.hand.n}`;
    case 'submitShares':
      return `${SHARE_KIND[a.kind] ?? enumName(ObligationKind, a.kind)} (${a.cards.length} card${a.cards.length === 1 ? '' : 's'})`;
    case 'submitRecoveryShares':
      return `recovery shares for seat ${snap.hand.recoveredSeat} (${a.cards.length} card${a.cards.length === 1 ? '' : 's'})`;
    case 'complainEscrow':
      return `${a.prepared ? `next hand ${a.complaintHandId}: ` : ''}complained about the escrow of seat ${a.dealerSeat}`;
    case 'submitReencrypt':
      return `new deck ${a.deckGen}: hole cards re-encrypted`;
    case 'submitRedeal':
      // PROTOCOL §9.2: every holder shuffles, folded or not.
      return `new deck ${a.deckGen}: shuffle ${a.round + 1}/${snap.hand.players.filter((p) => p.holder).length}`;
    case 'submitBlinds':
      return `new deck ${a.deckGen}: blinds (candidate${a.candidates.length === 1 ? '' : 's'} ${a.candidates.join(', ')})`;
    case 'submitOpenings':
      return `new deck ${a.deckGen}: openings (candidate${a.candidates.length === 1 ? '' : 's'} ${a.candidates.join(', ')})`;
    case 'timeout':
      return `timeout() in ${enumName(HandState, snap.hand.state)}`;
    case 'evict':
      return `evicted seat ${a.seat}`;
    case 'settle':
      return 'settled';
    case 'submitNextKey':
      return `next hand ${a.nextHandId}: ${a.resilient ? 'key with escrow' : 'key'}`;
    case 'submitNextShuffle':
      return `next hand ${a.nextHandId}: shuffle ${a.round + 1}/${snap.hand.n}`;
    case 'submitLateShares':
      return `own board shares late (${a.cards.length} card${a.cards.length === 1 ? '' : 's'})`;
    case 'designate':
      return 'fixed the designated contender';
  }
}
