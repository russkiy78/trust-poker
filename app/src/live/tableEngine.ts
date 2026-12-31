// SPDX-License-Identifier: MIT OR Apache-2.0
// One table, live: polls the snapshot (tableView, handView, obligations at one block), reads the
// current hand's events incrementally, rebuilds the private state from the master secret (hand and
// seat keys, own hole cards, escrow shares), and runs the automation of client/core with Auto
// protocol always on (CLIENT §4): own obligations, plus the permissionless triggers startHand,
// settle, timeout and evict after a random 0–3 s wait, a fresh re-read and an eth_call simulation
// (sendContractTx simulates first). Betting is manual (act()), bound to the turn the player saw
// (PROTOCOL §7.2). Secret-dependent inputs are cross-checked against two endpoints where the
// config has them (THREAT_MODEL §4.5); timers run in a Worker so a hidden tab keeps its deadlines.
// When nothing is owed, the seat prepares the next hand (PROTOCOL §6.10): its key and its
// shuffle round of hand + 1, with low prover priority, never shown as work and never retried hard.
import type { Address, Log } from 'viem';
import {
  BlockedActionError,
  CardTable,
  DEFAULT_SWITCHES,
  HandState,
  QuorumError,
  TxRevertedError,
  actArgs,
  backgroundSleep,
  buildCall,
  buildFoldCall,
  clearBackgroundTimeout,
  currentHandKeys,
  fullKey,
  handKeyCheck,
  nextHandKeys,
  holeIndices,
  isBenignRace,
  isTrigger,
  keySubmittedEvents,
  mySeat,
  pagedContractEvents,
  isPreparation,
  plan,
  planNext,
  preparationDiscarded,
  preparationWindow,
  prepareRounds,
  fromChainPoint,
  preparedDeck,
  previousDeck,
  readyForOwner,
  receivedEscrowShares,
  recoverOwnCard,
  redealRoundEvents,
  rosterIndexOf,
  seatKeyPair,
  sendContractTx,
  setBackgroundTimeout,
  shuffleRoundEvents,
  triggerWaitMs,
  type BadEscrow,
  type ChainSource,
  type Clients,
  type ConfirmInputs,
  type Crypto,
  type ExecutorContext,
  type KeyPair,
  type LocalSecrets,
  type ShufflePrecomputer,
  type PlannedAction,
  type Point,
  type ReceivedEscrowShare,
  type Snapshot,
  type Switches,
  type TxResult,
} from '@trust-poker/core';
import { iTrustPokerAbi, mergeTableChat, readTableChat, type TableChatEvent } from '@trust-poker/core';
import type { Account, Chain, Transport, WalletClient } from 'viem';
import type { ActCall } from '../betting/betting';
import type { HandResult, LocalWork, PendingTx, TableSnapshot } from '../model/snapshot';
import { leaverFoldDue } from '../model/finishing';
import { rosterChange } from '../model/rosterChange';
import { Action } from '../model/types';
import type { ClientLog } from './diagnostics';
import { handResult, revealedHoles, roundActions, toPokerEvents } from './decode';
import type { ProgressProver } from './prover';
import { sendLockName, withLock } from './locks';
import { LOG_OVERLAP_BLOCKS, mergeLogs, serialized, type RpcPacer } from './rpc';

/** Beta client switches: Auto protocol always on, all permissionless triggers on (CLIENT §4). */
export const BETA_SWITCHES: Switches = { ...DEFAULT_SWITCHES, autoProtocol: true, autoReveal: true, autoStart: true, autoSettle: true, autoTimeout: true, autoEvict: true, offline: false };

/** A setting of this player's own seat on the table (PROTOCOL §4.2), as the seat view shows it. */
type SeatPatch = Partial<Snapshot['table']['seats'][number]>;
/** Settings that replace each other: a later sit in replaces a pending sit out, and the reverse. */
export type SeatChangeKey = 'postToEnter' | 'sitting';

/** Seat fields the player sets; a held hand-end view shows them live (`view`). */
const SEAT_SETTINGS = ['status', 'established', 'sitOutNext', 'postToEnter', 'leaveRequested'] as const;

export interface EngineDeps {
  tableId: bigint;
  clients: Clients;
  source: ChainSource;
  core: Address;
  chainId: bigint;
  crypto: Crypto;
  prover: ProgressProver;
  /** Shuffle rounds prepared ahead of the own turn (CLIENT §5a), shared by the tables of this client. */
  rounds?: ShufflePrecomputer;
  log: ClientLog;
  /** Owner address and master secret of the account (null: watching without automation). */
  owner: Address | null;
  master: Uint8Array | null;
  /** The session key's wallet: sends every game transaction. */
  sessionWallet: (() => WalletClient<Transport, Chain, Account>) | null;
  onChange: () => void;
  /** Ask the UI for gas when a send fails for lack of funds. */
  onError?: (message: string) => void;
  /** Shared rate-limit backoff of this client's poll loops (rpc.ts). */
  pacer?: RpcPacer;
  /**
   * THREAT_MODEL §4.5: confirms the chain data of a secret-dependent computation against two
   * independent endpoints (rpc.makeQuorum) before any share or proof is computed.
   */
  confirm?: ConfirmInputs;
  /** Sends a signed transaction to every endpoint (rpc.broadcastRaw; tx.ts re-broadcast). */
  broadcast?: (raw: `0x${string}`) => Promise<unknown>;
  /** Only one RPC endpoint is configured: chain data is not cross-checked (residual risk 13). */
  singleEndpoint?: boolean;
  /** The deployment's TableChat contract (CLIENT §4.4), or null: no table chat. */
  tableChat?: Address | null;
}

/** CLIENT §4.4: the table chat is read at most this often, and from this many blocks back at first. */
export const CHAT_REFRESH_MS = 3_000;
export const CHAT_BACKLOG_BLOCKS = 1_800n; // about half an hour at Plasma's ~1 s blocks

/**
 * Poll period while a hand this seat plays is in progress (CLIENT §5b): every step of the hand
 * waits for some client to notice the previous one, so a seated client looks twice per second
 * (Plasma makes about one block per second). Rate limits stretch it (pacer, at most 4×).
 */
export const HOT_POLL_MS = 500;

/** Without a snapshot change, logs are still re-read this often (safety net for stale backends). */
export const LOG_REFRESH_MS = 15_000;
/**
 * After a change the logs are read at once and once more this many blocks later: a lagging
 * backend may answer OK with logs missing the newest blocks (seen up to about 10).
 */
export const LOG_RECHECK_BLOCKS = 12n;

const asJson = (x: unknown): string => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

/**
 * Back-off of an own obligation after a failed attempt n (1, 2, …): 1, 2, 4, 8, 8 … s. An own
 * obligation is never paused for good (a missed deadline costs the seat), only delayed.
 */
export const retryDelayMs = (n: number): number => Math.min(1000 * 2 ** Math.max(0, n - 1), 8000);

/** The turn a betting action was decided on has passed (another action, street or hand). */
export function turnMoved(seen: Snapshot['hand'], now: Snapshot['hand']): boolean {
  return now.handId !== seen.handId || now.street !== seen.street || now.currentBet !== seen.currentBet || now.toAct !== seen.toAct || now.state !== seen.state;
}

/**
 * How long a finished hand stays on screen after HandEnded (cards vanished too
 * fast, later a little too long after a showdown). One second over the start pause.
 */
export const SHOWDOWN_HOLD_MS = 6000;
export const NO_SHOWDOWN_HOLD_MS = 3000;
/**
 * This client's automatic startHand waits after the previous hand ended, so players can see the
 * result; on top of the trigger rule's 0–3 s jitter (CLIENT §4 decisions):
 * 5 s when hole cards were shown, 3 s after a fold with board cards out, and no wait when no card
 * was turned face up (everyone folded preflop, or the hand ended before the flop): there is
 * nothing to look at.
 */
export const START_PAUSE_SHOWDOWN_S = 5;
export const START_PAUSE_FOLD_S = 3;

/** The pause before the next hand after `r` (null: the result is not known yet → the longest). */
export function startPauseS(r: Pick<HandResult, 'board' | 'shown'> | null): number {
  if (!r || Object.keys(r.shown).length > 0) return START_PAUSE_SHOWDOWN_S;
  return r.board.length > 0 ? START_PAUSE_FOLD_S : 0;
}

const WORK_OF: Partial<Record<PlannedAction['type'], LocalWork['kind']>> = {
  submitKey: 'key',
  submitShuffle: 'shuffle',
  submitShares: 'streetShares',
  submitRecoveryShares: 'recovery',
  complainEscrow: 'complaint',
  submitReencrypt: 'redealPrepare',
  submitRedeal: 'redeal',
  submitBlinds: 'redealCheck',
  submitOpenings: 'redealCheck',
};

export class TableEngine {
  snapshot: Snapshot | null = null;
  fetchedAt = 0;
  error: string | null = null;
  /** Raw logs of the table from the start of the current (or last) hand. */
  private logs: Log[] = [];
  private logsFrom = -1n;
  private logsTo = -1n;
  private logsReadAt = 0;
  /**
   * Results are shown only for hands that ended after this block (set at the first snapshot and
   * when the table view is opened): an old HandEnded in the logs belongs to History, not to a banner.
   */
  private resultsAfter: bigint | null = null;
  /** Per hand id, seen while it ran: the viewer's roster seat and the roster seats' owners. */
  private handSeats = new Map<string, { mySeat: number | null; owners: Record<number, string> }>();
  /** Table, hand and obligations of the last snapshot (JSON); logs to read since it changed. */
  private stateKey = '';
  private logsDirty = true;
  private recheckAt: bigint | null = null;
  private ownCards = new Map<string, number[]>();
  /** c1 of this seat's hole cards per hand id, read once the deck is final (executor ownHoleC1). */
  private ownC1 = new Map<string, Point[]>();
  /** Hole cards whose mask is complete but did not decode (logged once each). */
  private badCards = new Set<string>();
  private cardTable: CardTable | null = null;
  private inflight = new Map<string, bigint | null>();
  /** Failed attempts per action key (own obligations back off, triggers pause). */
  private reverts = new Map<string, number>();
  /** Own obligations waiting out their back-off: key → wall-clock time of the next attempt. */
  private retryAt = new Map<string, number>();
  /** Hand id the failure bookkeeping belongs to (cleared on a new hand). */
  private failuresHand: bigint | null = null;
  /** Permissionless triggers paused after repeated failures (never own obligations). */
  private paused = new Set<string>();
  private work: LocalWork | null = null;
  private pending: PendingTx | null = null;
  /**
   * Seat changes this player sent (`sendSeatChange`), shown on the own seat from the click until a
   * snapshot at or after the receipt's block (`block`) is read.
   */
  private seatChanges = new Map<SeatChangeKey, { patch: SeatPatch; block: bigint | null; id: number }>();
  private seatChangeId = 0;
  /** A betting action of this seat is being built or sent. */
  private acting = false;
  private timer: number | null = null;
  private stopped = false;
  private ticking = false;
  lastWaiting: string[] = [];

  constructor(
    readonly d: EngineDeps,
    private intervalMs = 1000,
  ) {}

  start(intervalMs = this.intervalMs): void {
    this.intervalMs = intervalMs;
    this.stopped = false;
    if (!this.timer) void this.loop();
  }

  stop(): void {
    this.stopped = true;
    clearBackgroundTimeout(this.timer);
    this.timer = null;
  }

  setInterval(ms: number): void {
    this.intervalMs = ms;
  }

  private async loop(): Promise<void> {
    await this.tick();
    // At most 4× slower under rate limits (1 s → 4 s for the open table). A Worker timer: a
    // hidden tab is not throttled to one poll a minute while obligations have 30–60 s deadlines.
    const base = this.hot ? Math.min(this.intervalMs, HOT_POLL_MS) : this.intervalMs;
    const delay = this.d.pacer ? this.d.pacer.delay(base, 4) : base;
    if (!this.stopped) this.timer = setBackgroundTimeout(() => void this.loop(), delay);
    else this.timer = null;
  }

  /** A hand this seat plays is in progress (or the seat prepares the next one): poll faster. */
  private get hot(): boolean {
    const s = this.snapshot;
    const seat = this.seat;
    if (!s || seat === null || !this.automation) return false;
    return (s.hand.state !== HandState.Idle || (s.next?.handId ?? 0n) > 0n) && rosterIndexOf(s.hand, seat) !== null;
  }

  /** Polls now (e.g. when the tab becomes visible again) unless a tick is running. */
  poke(): void {
    if (this.stopped || this.ticking || this.timer === null) return;
    clearBackgroundTimeout(this.timer);
    this.timer = null;
    void this.loop();
  }

  /** Session gas arrived: own obligations waiting out a back-off are tried again at once. */
  gasArrived(): void {
    if (!this.retryAt.size) return;
    this.retryAt.clear();
    this.reverts.clear();
    if (this.snapshot) this.automate(this.snapshot);
  }

  /** An obligation, trigger or betting action is being built or sent (never stop such an engine). */
  get busy(): boolean {
    return this.inflight.size > 0 || this.acting || this.work !== null;
  }

  /** The table view was opened: only hands ending from now on get a result banner. */
  markOpened(): void {
    this.resultsAfter = this.snapshot?.blockNumber ?? null;
  }

  private noteHandSeats(snap: Snapshot): void {
    if (snap.hand.state === HandState.Idle || !snap.hand.players.length) return;
    const owners: Record<number, string> = {};
    for (const p of snap.hand.players) owners[p.seat] = snap.table.seats[p.seat]?.owner ?? '';
    const seat = this.seat;
    this.handSeats.set(`${snap.hand.handId}`, { mySeat: seat !== null && rosterIndexOf(snap.hand, seat) !== null ? seat : null, owners });
  }

  /** Seats of the hand in the log, as seen while it ran (labels; see Center.useWho). */
  private logHandOf(events: ReturnType<typeof toPokerEvents>): Pick<TableSnapshot, 'logHand'> {
    const started = events.filter((e) => e.type === 'HandStarted').at(-1);
    const seen = started && started.type === 'HandStarted' ? this.handSeats.get(`${started.handId}`) : undefined;
    return seen ? { logHand: seen } : {};
  }

  /** The result of the hand that just ended, if it ended while this view was watching. */
  private liveResult(events: ReturnType<typeof toPokerEvents>): TableSnapshot['result'] {
    const ended = this.logs.filter((l) => (l as unknown as { eventName?: string }).eventName === 'HandEnded').at(-1);
    if (!ended || this.resultsAfter === null || (ended.blockNumber ?? 0n) <= this.resultsAfter) return null;
    const r = handResult(events);
    if (!r) return null;
    const seen = this.handSeats.get(`${r.handId}`);
    return { ...r, mySeat: seen?.mySeat ?? null, owners: seen?.owners ?? {} };
  }

  /** Chain time estimate: snapshot timestamp plus wall-clock time since it was read. */
  chainNow(): bigint {
    if (!this.snapshot) return 0n;
    return this.snapshot.timestamp + BigInt(Math.floor((Date.now() - this.fetchedAt) / 1000));
  }

  private get seat(): number | null {
    return this.snapshot && this.d.owner ? mySeat(this.snapshot.table, this.d.owner) : null;
  }

  /** The owner's seat in the last snapshot (null: not seated or watching). */
  ownSeat(): number | null {
    return this.seat;
  }

  /** Chips charged to `seat` as penalties in hand `handId`, from the logs read so far. */
  penaltyIn(handId: bigint, seat: number): bigint {
    let sum = 0n;
    for (const e of toPokerEvents(this.logs)) if (e.type === 'OffenderPenalized' && e.handId === handId && e.seat === seat) sum += e.penalty;
    return sum;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const snap = await this.d.source.readSnapshot(this.d.tableId);
      // A slow poll must not replace a newer snapshot (e.g. the one read right after an action).
      if (this.snapshot && snap.blockNumber < this.snapshot.blockNumber) return;
      this.snapshot = snap;
      this.fetchedAt = Date.now();
      this.resultsAfter ??= snap.blockNumber;
      this.noteHandSeats(snap);
      this.noteFailuresHand(snap);
      await this.readLogs(snap);
      await this.readChat(snap);
      // CLIENT §5a: as soon as J is known, prove the own round's masks in the background; also for
      // the next hand's prepared round (§6.10) while this seat owes nothing in the current one.
      if (this.d.rounds && this.automation && this.d.sessionWallet && this.seat !== null) {
        prepareRounds(this.d.rounds, snap.hand, this.d.tableId, [this.seat], snap.next, { startNext: this.owesNothing(snap) });
      }
      await this.recordOwnC1(snap);
      await this.readOwnCards(snap);
      await this.noteHandEnd(snap);
      this.error = null;
      this.automate(snap);
    } catch (e) {
      this.error = (e as Error).message.split('\n')[0] ?? 'error';
      const limited = this.d.pacer?.failure(e) ?? false;
      this.d.log.rpcError(`table ${this.d.tableId}: ${limited ? 'rate limited, backing off: ' : ''}${this.error}`);
    } finally {
      this.ticking = false;
      // Release action keys whose receipt block the snapshot now covers.
      const seen = this.snapshot?.blockNumber;
      if (seen !== undefined) for (const [k, b] of this.inflight) if (b !== null && seen >= b) this.inflight.delete(k);
      this.dropSeenSeatChanges();
      this.d.onChange();
    }
  }

  /**
   * Incremental log reading from the current hand's start block (≤ 9,999 blocks per request).
   * Logs are read when the table's state changed (table, hand or obligations), once more
   * LOG_RECHECK_BLOCKS later, and otherwise every LOG_REFRESH_MS — not on every poll (rate limits).
   * A lagging backend may answer with logs missing the newest blocks, so
   * every read goes LOG_OVERLAP_BLOCKS back and de-duplicates.
   */
  private async readLogs(snap: Snapshot): Promise<void> {
    const start = snap.hand.startBlock;
    if (start > 0n && start !== this.logsFrom) {
      this.logs = [];
      this.logsFrom = start;
      this.logsTo = start - 1n;
      this.logsDirty = true;
    }
    // The preparation of the next hand (§6.10) counts: its rounds' decks are read from the logs.
    const key = asJson([snap.table, snap.hand, snap.obligations, snap.next ?? null]);
    if (key !== this.stateKey) {
      this.stateKey = key;
      this.logsDirty = true;
      this.recheckAt = snap.blockNumber + LOG_RECHECK_BLOCKS;
    }
    if (this.logsFrom < 0n || snap.blockNumber <= this.logsTo) return;
    const recheck = this.recheckAt !== null && snap.blockNumber >= this.recheckAt;
    if (!this.logsDirty && !recheck && Date.now() - this.logsReadAt < LOG_REFRESH_MS) return;
    const back = this.logsTo + 1n - LOG_OVERLAP_BLOCKS;
    const fromBlock = back > this.logsFrom ? back : this.logsFrom;
    const fresh = await pagedContractEvents(this.d.clients.publicClient, { address: this.d.core, fromBlock, toBlock: snap.blockNumber });
    this.logs = mergeLogs(this.logs, fresh.filter((l) => (l as unknown as { args?: { tableId?: bigint } }).args?.tableId === this.d.tableId));
    this.logsTo = snap.blockNumber;
    this.logsReadAt = Date.now();
    this.logsDirty = false;
    if (recheck) this.recheckAt = null;
  }

  private chat: TableChatEvent[] = [];
  private chatTo = -1n;
  private chatReadAt = 0;

  /**
   * CLIENT §4.4: the table chat while the table's chat switch is on: the last half hour first, then
   * new events every CHAT_REFRESH_MS (LOG_OVERLAP_BLOCKS back, de-duplicated). A failed read only
   * delays the chat.
   */
  private async readChat(snap: Snapshot): Promise<void> {
    const address = this.d.tableChat;
    // Seated players and watchers read the chat; only seated players write (CLIENT §4.4).
    if (!address || !snap.table.params.chat) return;
    if (Date.now() - this.chatReadAt < CHAT_REFRESH_MS) return;
    const latest = snap.blockNumber;
    const from =
      this.chatTo < 0n
        ? latest > CHAT_BACKLOG_BLOCKS
          ? latest - CHAT_BACKLOG_BLOCKS
          : 0n
        : this.chatTo + 1n > LOG_OVERLAP_BLOCKS
          ? this.chatTo + 1n - LOG_OVERLAP_BLOCKS
          : 0n;
    this.chatReadAt = Date.now();
    try {
      const fresh = await readTableChat(this.d.clients.publicClient, { address, tableId: this.d.tableId, fromBlock: from, toBlock: latest });
      this.chat = mergeTableChat(this.chat, fresh);
      this.chatTo = latest;
    } catch (e) {
      this.d.log.add('info', `table ${this.d.tableId} chat: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  /** After an own chat message: read the chat at the next tick. */
  chatSent(): void {
    this.chatReadAt = 0;
    void this.tick();
  }

  /** This seat's keys in the current hand (PROTOCOL §6.1): the hand key, in a resilient hand the board key. */
  private handKeys(snap: Snapshot) {
    const seat = this.seat;
    if (!this.d.master || !this.d.owner || seat === null || snap.hand.state === HandState.Idle || rosterIndexOf(snap.hand, seat) === null) return null;
    return currentHandKeys(this.d.crypto, this.d.master, { chainId: this.d.chainId, core: this.d.core, tableId: this.d.tableId, handId: snap.hand.handId, seat, owner: this.d.owner }, snap.hand, snap.table);
  }

  /** Keys of this seat for the next hand (§6.10), while the current hand can prepare it. */
  private nextHandKeys(snap: Snapshot) {
    const seat = this.seat;
    if (!this.d.master || !this.d.owner || seat === null || !preparationWindow(snap.hand) || rosterIndexOf(snap.hand, seat) === null) return null;
    return nextHandKeys(this.d.crypto, this.d.master, { chainId: this.d.chainId, core: this.d.core, tableId: this.d.tableId, handId: snap.hand.handId, seat, owner: this.d.owner }, snap.hand, snap.table);
  }

  /** This seat's seat key (PROTOCOL §4.2, §11), or null while watching. */
  private seatKey(): KeyPair | null {
    const seat = this.seat;
    if (seat === null || !this.d.master || !this.d.owner) return null;
    return seatKeyPair(this.d.crypto, this.d.master, { chainId: this.d.chainId, core: this.d.core, tableId: this.d.tableId, seat, owner: this.d.owner });
  }

  /**
   * The escrow shares addressed to this seat (PROTOCOL §6.13 recipient check), and the escrows that
   * fail it: those become complaints (planner `complaintFor`, `planNext`).
   */
  private escrow(snap: Snapshot): { shares: Map<number, ReceivedEscrowShare>; bad: BadEscrow[]; complete: boolean } {
    const { shares, bad, complete } = receivedEscrowShares(this.d.crypto, {
      hand: snap.hand,
      ...(snap.next ? { next: snap.next } : {}),
      mySeat: this.seat,
      skEnc: this.seatKey()?.sk ?? null,
      events: keySubmittedEvents(this.logs),
      ctx: { chainId: this.d.chainId, core: this.d.core, tableId: this.d.tableId, table: snap.table },
    });
    for (const b of bad) {
      const tag = `escrow/${b.handId}/${b.dealerSeat}`;
      if (this.badCards.has(tag)) continue;
      this.badCards.add(tag);
      this.d.log.add('warn', `table ${this.d.tableId}: hand ${b.handId}: the escrow share from seat ${b.dealerSeat} is wrong: complaining (PROTOCOL §6.13)`);
    }
    return { shares: new Map(shares), bad, complete };
  }

  /** This seat has no open obligation in the current hand (preparation waits behind every one). */
  private owesNothing(snap: Snapshot): boolean {
    const seat = this.seat;
    return seat !== null && !snap.obligations.some((o) => o.seat === seat && !o.fulfilled);
  }

  /** A new hand: failure counts, back-offs and paused triggers of the last one no longer apply. */
  private noteFailuresHand(snap: Snapshot): void {
    if (this.failuresHand === snap.hand.handId) return;
    this.failuresHand = snap.hand.handId;
    this.reverts.clear();
    this.retryAt.clear();
    this.paused.clear();
  }

  /**
   * c1 of this seat's hole cards, read once per hand as soon as the deck is final (DealHole or
   * later) and kept; a new deck (PROTOCOL §9.2) keeps the hole cards: regular shares for
   * these points are refused outside the showdown whatever deck index an obligation names
   * (executor `ownHoleC1`, THREAT_MODEL §4.5).
   */
  private async recordOwnC1(snap: Snapshot): Promise<void> {
    const seat = this.seat;
    const { hand } = snap;
    if (seat === null || hand.state < HandState.DealHole || (hand.state > HandState.Showdown && hand.state !== HandState.Redeal)) return;
    const ri = rosterIndexOf(hand, seat);
    const id = `${hand.handId}`;
    if (ri === null || this.ownC1.has(id)) return;
    const cards = await Promise.all(holeIndices(hand.n, ri).map((idx) => this.d.source.readCard(this.d.tableId, idx)));
    if (this.ownC1.size > 16) this.ownC1.clear();
    this.ownC1.set(id, cards.map((c) => fromChainPoint(c.c1)));
  }

  /** Own hole cards: M = c2 − acc − q·c1 (q the full key) once every other share is in (§6.4); cached per hand. */
  private async readOwnCards(snap: Snapshot): Promise<void> {
    const seat = this.seat;
    const keys = this.handKeys(snap);
    const dealt = (snap.hand.state >= HandState.Bet && snap.hand.state <= HandState.Settle) || snap.hand.state === HandState.Redeal;
    if (!keys || seat === null || !dealt) return;
    const q = fullKey(this.d.crypto, keys).sk;
    const ri = rosterIndexOf(snap.hand, seat)!;
    const id = `${snap.hand.handId}`;
    const have = this.ownCards.get(id);
    if (have && have.every((c) => c > 0)) return;
    this.cardTable ??= new CardTable(this.d.crypto);
    // Both cards in one batch (one Multicall3 eth_call where the chain has it).
    const idx = holeIndices(snap.hand.n, ri);
    const cards = await Promise.all(idx.map((i) => this.d.source.readCard(this.d.tableId, i)));
    const table = this.cardTable;
    const out = cards.map((s, j) => {
      if (!readyForOwner(s.mask, snap.hand.n, ri)) return 0;
      const card = recoverOwnCard(this.d.crypto, table, { c1: fromChainPoint(s.c1), c2: fromChainPoint(s.c2), acc: fromChainPoint(s.acc), mask: s.mask }, q).cardId;
      // Every share is in, yet the point is no card: a wrong share slipped through or the endpoint
      // served a forged card (THREAT_MODEL §4.5). Logged; the seat keeps playing its obligations.
      const tag = `${id}/${idx[j]}`;
      if (card === 0 && !this.badCards.has(tag)) {
        this.badCards.add(tag);
        this.d.log.add('error', `table ${this.d.tableId}: hand ${id}: own hole card ${idx[j]} has every share but does not decode to a card`);
      }
      return card;
    });
    this.ownCards.set(id, out);
  }

  private context(snap: Snapshot, ignorePending?: string): { ctx: ExecutorContext; local: LocalSecrets } {
    const seat = this.seat;
    const ri = seat === null ? null : rosterIndexOf(snap.hand, seat);
    const handKeys = this.handKeys(snap);
    const rounds = shuffleRoundEvents(this.logs);
    const prev = previousDeck(snap.hand, rounds, redealRoundEvents(this.logs));
    const prepared = preparedDeck(snap.next, rounds);
    const nextKeys = this.nextHandKeys(snap);
    const now = Date.now();
    const backingOff = [...this.retryAt].filter(([, at]) => at > now).map(([k]) => k);
    const { shares: escrow, bad, complete } = this.escrow(snap);
    const seatKey = this.seatKey();
    const local: LocalSecrets = {
      masterReady: !!this.d.master,
      handKeyMatchesChain: handKeyCheck(snap.hand, ri, handKeys),
      previousDeck: prev.status,
      nextDeck: prepared.status,
      escrowSharesFor: new Set(escrow.keys()),
      badEscrows: bad.map((b) => ({ handId: b.handId, dealerSeat: b.dealerSeat, prepared: b.prepared })),
      // DealHole shares of a resilient hand wait until every escrow to this seat is checked (§6.13).
      escrowsChecked: complete,
      nextDiscarded: preparationDiscarded(this.logs, snap.hand.handId + 1n),
      // In flight, or an own obligation waiting out its back-off (retryDelayMs).
      pending: new Set([...this.inflight.keys(), ...backingOff].filter((k) => k !== ignorePending)),
      paused: this.paused,
    };
    const ownHoleC1 = this.ownC1.get(`${snap.hand.handId}`);
    const ctx: ExecutorContext = {
      crypto: this.d.crypto,
      prover: this.d.prover,
      hand: snap.hand,
      ...(prev.deck ? { previousDeck: prev.deck } : {}),
      ...(handKeys ? { handKeys } : {}),
      ...(seatKey ? { seatKey } : {}),
      ...(this.d.owner ? { table: { chainId: this.d.chainId, core: this.d.core, owner: this.d.owner } } : {}),
      readC1: async (i) => fromChainPoint((await this.d.source.readCard(this.d.tableId, i)).c1),
      readCard: (i) => this.d.source.readCard(this.d.tableId, i),
      ...(snap.redeal ? { redeal: snap.redeal } : {}),
      tableView: snap.table,
      escrow,
      badEscrows: bad,
      ...(this.d.confirm ? { confirmInputs: this.d.confirm } : {}),
      ...(ownHoleC1 ? { ownHoleC1 } : {}),
      ...(this.d.rounds ? { rounds: this.d.rounds } : {}),
      ...(snap.next ? { next: snap.next } : {}),
      ...(prepared.deck ? { nextDeck: prepared.deck } : {}),
      ...(nextKeys ? { nextHandKeys: nextKeys } : {}),
    };
    return { ctx, local };
  }

  /** Planner result for `snap`; `ignorePending` re-checks an action that is itself marked in flight. */
  private planFor(snap: Snapshot, ignorePending?: string) {
    if (!this.d.owner || !this.d.master || !this.d.sessionWallet || this.seat === null) return null;
    const { ctx, local } = this.context(snap, ignorePending);
    const input = {
      tableId: this.d.tableId,
      hand: snap.hand,
      table: snap.table,
      obligations: snap.obligations,
      identity: { owner: this.d.owner },
      switches: BETA_SWITCHES,
      local,
      now: this.chainNow(),
    };
    let r = plan(input);
    // §6.10: with nothing owed and nothing to trigger, prepare the next hand (optional work).
    if (!r.action && this.owesNothing(snap)) {
      const n = planNext({ ...input, next: snap.next });
      r = { action: n.action, waiting: [...r.waiting, ...n.waiting] };
    }
    this.lastWaiting = r.waiting;
    return { r, ctx };
  }

  /**
   * Runs the protocol (obligations, triggers) only in the window that leads this table (Web Locks,
   * locks.ts): other windows of the player only show it.
   */
  automation = true;

  setAutomation(on: boolean): void {
    this.automation = on;
    if (on && this.snapshot) this.automate(this.snapshot);
  }

  private automate(snap: Snapshot): void {
    if (!this.automation) return;
    if (this.foldForLeaver(snap)) return;
    const p = this.planFor(snap);
    const a = p?.r.action;
    if (!a || this.inflight.has(a.key)) return;
    if (a.type === 'startHand' && this.handEndedAt !== null) {
      const pause = startPauseS(this.endedHand(snap));
      if (Date.now() < this.handEndedAt + pause * 1000) {
        this.lastWaiting = [`startHand: waiting until ${pause} s after the last hand ended`, ...this.lastWaiting];
        return;
      }
    }
    void this.execute(a);
  }

  /** Turn (hand id and deadline) this engine last folded for a seat that asked to leave. */
  private leaverFolded: string | null = null;

  /**
   * CLIENT §4 "Finishing hands": the seat asked to leave and its turn to bet has come, so fold for
   * it (once per turn) instead of letting the table wait for the action timeout.
   */
  private foldForLeaver(snap: Snapshot): boolean {
    if (!this.d.sessionWallet || !leaverFoldDue(snap, this.seat)) return false;
    const turn = `${snap.hand.handId}:${snap.hand.deadline}`;
    if (this.acting) return true;
    if (this.leaverFolded === turn) return false; // tried this turn: the action timeout folds it anyway
    this.leaverFolded = turn;
    this.d.log.add('info', `table ${this.d.tableId}: the seat is leaving: folding`);
    this.act({ action: Action.Fold, raiseTo: 0n }).catch((e) => this.d.log.add('warn', `table ${this.d.tableId}: fold for the leaving seat failed: ${(e as Error).message.split('\n')[0]}`));
    return true;
  }

  /**
   * Wall-clock time the last hand ended (null: no recent hand end); the next startHand waits
   * startPauseS after it. Wall clock, not block time: a local chain mints no block while nobody
   * sends.
   */
  private handEndedAt: number | null = null;

  /** Result of the hand that ended last (`snap` is Idle after it), or null while its logs are not read. */
  private endedHand(snap: Snapshot): HandResult | null {
    const r = handResult(toPokerEvents(this.logs));
    return r && r.handId === snap.hand.handId ? r : null;
  }
  private lastState: number | null = null;
  private endLookup: bigint | null = null;

  /**
   * Notes when the last hand ended: seen live (a non-Idle → Idle transition), or — opened while
   * Idle — from the block of the HandEnded log (one getBlock per hand).
   */
  private async noteHandEnd(snap: Snapshot): Promise<void> {
    const idle = snap.hand.state === HandState.Idle;
    if (idle && this.lastState !== null && this.lastState !== HandState.Idle) this.handEndedAt = Date.now();
    if (!idle) this.handEndedAt = null;
    this.lastState = snap.hand.state;
    if (idle && this.handEndedAt === null && snap.hand.handId > 0n && this.endLookup !== snap.hand.handId) {
      const ended = this.logs.filter((l) => (l as unknown as { eventName?: string }).eventName === 'HandEnded').at(-1);
      if (ended?.blockNumber) {
        this.endLookup = snap.hand.handId;
        const b = await this.d.clients.publicClient.getBlock({ blockNumber: ended.blockNumber }).catch(() => null);
        // Time since the end measured against the latest block's time, then counted on the wall clock.
        if (b) this.handEndedAt = Date.now() - Math.max(0, Number(snap.timestamp - b.timestamp)) * 1000;
      }
    }
  }

  private async execute(a: PlannedAction): Promise<void> {
    this.inflight.set(a.key, null);
    this.retryAt.delete(a.key);
    let done: bigint | undefined;
    const trigger = isTrigger(a);
    try {
      let snap = this.snapshot!;
      if (trigger) {
        // CLIENT §4 trigger rule: random 0–3 s, re-read, still valid → simulate and send.
        // The designated seat sends settle / startHand at once, the others wait as backups.
        await backgroundSleep(triggerWaitMs(a, snap.hand, this.seat));
        snap = await this.d.source.readSnapshot(this.d.tableId);
        if (!this.snapshot || snap.blockNumber >= this.snapshot.blockNumber) {
          this.snapshot = snap;
          this.fetchedAt = Date.now();
        }
        const again = this.planFor(snap, a.key)?.r.action;
        if (again?.key !== a.key) {
          this.inflight.delete(a.key);
          return;
        }
      }
      const { ctx } = this.context(snap);
      const kind = WORK_OF[a.type];
      if (kind) this.work = { kind };
      this.d.onChange();
      const call = await buildCall(ctx, a);
      this.work = null;
      if (call.note) this.d.log.add('info', `table ${this.d.tableId}: ${call.note}`);
      const r = await this.send(call.functionName, call.args, a.reason);
      done = r.blockNumber;
      if (r.status === 'reverted') this.failed(a, 'reverted');
      else {
        this.reverts.delete(a.key);
        this.paused.delete(a.key);
        // The state moved: read it now rather than at the next poll (CLIENT §5b).
        this.poke();
      }
    } catch (e) {
      // Another client won the race for a permissionless trigger: the revert may come undecoded
      // (gas estimation after the simulation), so ask the planner again on a fresh snapshot.
      let lostRace = e instanceof TxRevertedError && isBenignRace(a, e.errorName);
      if (!lostRace && trigger) {
        const fresh = await this.d.source.readSnapshot(this.d.tableId).catch(() => null);
        lostRace = !!fresh && this.planFor(fresh, a.key)?.r.action?.key !== a.key;
        if (lostRace) this.d.log.add('info', `table ${this.d.tableId}: ${a.reason}: another client was first`);
      }
      const msg = (e as Error).message.split('\n')[0] ?? String(e);
      if (lostRace) {
        done = (this.snapshot?.blockNumber ?? 0n) + 1n;
      } else if (e instanceof BlockedActionError || e instanceof QuorumError) {
        // A local guard refused the inputs, or the endpoints have not confirmed them yet: wait and
        // try again (THREAT_MODEL §4.5), not a failure of the seat.
        this.d.log.add('info', `table ${this.d.tableId}: ${a.reason}: waiting: ${msg}`);
        this.failed(a, 'wait');
      } else {
        this.d.log.add('error', `table ${this.d.tableId}: ${a.reason}: ${msg}`);
        if (/insufficient funds|exceeds the balance/i.test(msg)) this.d.onError?.('gas');
        this.failed(a, 'error');
      }
    } finally {
      this.work = null;
      if (done === undefined) this.inflight.delete(a.key);
      else this.inflight.set(a.key, done);
      this.d.onChange();
    }
  }

  /**
   * Bookkeeping of a failed attempt. A permissionless trigger is paused after repeated failures
   * (another client may send it). An own obligation never is: it backs off (retryDelayMs) and is
   * tried again until its deadline — a paused obligation would only end in a penalty.
   */
  private failed(a: PlannedAction, why: 'reverted' | 'error' | 'wait'): void {
    const n = (this.reverts.get(a.key) ?? 0) + 1;
    this.reverts.set(a.key, n);
    // §6.10: preparation is optional work. A failed one stops until the next hand (the hand
    // starts the normal way); only a wait for confirmations or inputs is tried again, a few times.
    if (isPreparation(a) && (why !== 'wait' || n > 6)) {
      this.paused.add(a.key);
      return;
    }
    if (isTrigger(a)) {
      if (why !== 'wait' && n > (why === 'reverted' ? 1 : 2)) this.paused.add(a.key);
      return;
    }
    const ms = retryDelayMs(n);
    this.retryAt.set(a.key, Date.now() + ms);
    // Plan again once the back-off is over (the poll loop may be slower in the background).
    setBackgroundTimeout(() => {
      if (!this.stopped && this.snapshot) this.automate(this.snapshot);
    }, ms + 50);
  }

  /** Sends a core transaction with the session key (simulated first by sendContractTx). */
  async send(functionName: string, args: readonly unknown[], label: string): Promise<TxResult> {
    if (!this.d.sessionWallet) throw new Error('no session key');
    const wallet = this.d.sessionWallet();
    // One transaction at a time per session key, in this window (rpc.serialized) and across the
    // player's windows (a Web Lock around nonce read, send and receipt: locks.ts).
    const address = wallet.account.address.toLowerCase();
    const r = await serialized(address, () =>
      withLock(sendLockName(address), () =>
        sendContractTx(this.d.clients.publicClient, wallet, { address: this.d.core, abi: iTrustPokerAbi, functionName, args } as never, this.d.broadcast ? { broadcast: this.d.broadcast } : {}),
      ),
    );
    this.d.log.tx(r.hash, `${label} (table ${this.d.tableId})`, r.status);
    return r;
  }

  /**
   * Sends a change of the own seat (post to enter, sit out, sit in) and shows it at once: `patch`
   * overlays the own seat in the view from the click until a snapshot that includes the change is
   * read. A switch that moved only once the transaction was mined looked dead for
   * seconds and invited more clicks, which then flipped it back and forth. A later change of the
   * same `key` replaces the overlay; a failed or reverted one removes it (the view shows the chain).
   */
  async sendSeatChange(key: SeatChangeKey, patch: SeatPatch, functionName: string, args: readonly unknown[], label: string): Promise<TxResult> {
    const id = ++this.seatChangeId;
    this.seatChanges.set(key, { patch, block: null, id });
    this.d.onChange();
    try {
      const r = await this.send(functionName, args, label);
      if (r.status !== 'success') throw new Error(`${label} reverted`);
      const c = this.seatChanges.get(key);
      if (c?.id === id) c.block = r.blockNumber;
      await this.refreshAfterAct();
      this.dropSeenSeatChanges();
      return r;
    } catch (e) {
      if (this.seatChanges.get(key)?.id === id) this.seatChanges.delete(key);
      throw e;
    } finally {
      this.d.onChange();
    }
  }

  /** Forgets the seat changes the current snapshot includes (its block is at or after the receipt). */
  private dropSeenSeatChanges(): void {
    const seen = this.snapshot?.blockNumber;
    if (seen === undefined) return;
    for (const [k, c] of this.seatChanges) if (c.block !== null && seen >= c.block) this.seatChanges.delete(k);
  }

  /**
   * A betting action, bound to the turn the player decided on (PROTOCOL §7.2: handId, street
   * and currentBet of that snapshot; the contract answers StaleAction if the turn has passed). A
   * fold carries the release shares for the unrevealed board (§6.5), so it needs a proof first. The
   * action is marked pending from the click until the transaction is mined: the action bar is
   * locked meanwhile, so a second action cannot race it.
   */
  async act(call: ActCall): Promise<void> {
    if (this.acting) throw new Error('an action is already being sent');
    const seen = this.snapshot;
    if (!seen) throw new Error('the table is not loaded yet');
    this.acting = true;
    const fold = call.action === Action.Fold;
    const label = fold ? 'fold' : `act ${call.action}`;
    this.pending = { label: fold ? 'fold' : 'act', since: Date.now() / 1000 };
    this.d.onChange();
    try {
      let r: TxResult;
      if (fold) {
        const { ctx } = this.context(seen);
        this.work = { kind: 'reveal' };
        this.d.onChange();
        const c = await this.foldCall(ctx);
        this.work = null;
        if (c.note) this.d.log.add('info', `table ${this.d.tableId}: ${c.note}`);
        r = await this.send(c.functionName, c.args, label);
      } else {
        r = await this.send('act', actArgs(seen.hand, this.d.tableId, call.action, call.raiseTo), label);
      }
      // Unlock only on a snapshot that includes the action: on the old one the action bar would
      // come back for a moment and invite a second click.
      const fresh = await this.refreshAfterAct();
      if (r.status === 'reverted') {
        // Mined but reverted: the turn moved on between the simulation and the block (StaleAction).
        if (fresh && turnMoved(seen.hand, fresh.hand)) this.d.log.add('info', `table ${this.d.tableId}: ${label}: the turn moved on, nothing was done`);
        else throw new Error(`${label} reverted`);
      }
    } catch (e) {
      // StaleAction: the hand moved on since the player decided (another action, a timeout, a new
      // street). Nothing happened on chain; the fresh state is shown and the player decides again.
      if (!(e instanceof TxRevertedError && e.errorName === 'StaleAction')) throw e;
      this.d.log.add('info', `table ${this.d.tableId}: ${label}: the turn moved on (StaleAction), nothing was sent`);
      await this.refreshAfterAct();
    } finally {
      this.acting = false;
      this.work = null;
      this.pending = null;
      this.d.onChange();
    }
    void this.tick();
  }

  /** The fold call; endpoints that do not confirm the board's c1 yet are asked again (a few times). */
  private async foldCall(ctx: ExecutorContext) {
    for (let n = 1; ; n++) {
      try {
        return await buildFoldCall(ctx, this.d.tableId, this.seat ?? undefined);
      } catch (e) {
        if (!(e instanceof QuorumError) || n >= 3) throw e;
        this.d.log.add('info', `table ${this.d.tableId}: fold: waiting: ${(e as Error).message.split('\n')[0]}`);
        await backgroundSleep(retryDelayMs(n));
      }
    }
  }

  private async refreshAfterAct(): Promise<Snapshot | null> {
    const fresh = await this.d.source.readSnapshot(this.d.tableId).catch(() => null);
    if (fresh && (!this.snapshot || fresh.blockNumber >= this.snapshot.blockNumber)) {
      this.snapshot = fresh;
      this.fetchedAt = Date.now();
    }
    return fresh;
  }

  /** The UI model of this table (model/snapshot.ts). */
  /**
   * The UI model, holding the end of a hand on screen: its board, shown cards, winners and result
   * banner stay for SHOWDOWN_HOLD_MS after HandEnded (NO_SHOWDOWN_HOLD_MS without a showdown), even
   * if the next hand has started (its progress then shows in the status pill only, `upcoming`).
   * The hold ends at once when the next hand needs this player: own hole cards or a betting turn.
   */
  view(now = Date.now()): TableSnapshot | null {
    const v = this.heldView(now);
    return v && this.withSeatChanges(v);
  }

  /** The own seat with the changes sent but not yet in a snapshot (`sendSeatChange`). */
  private withSeatChanges(v: TableSnapshot): TableSnapshot {
    const me = v.mySeat;
    if (me === null || this.seatChanges.size === 0) return v;
    const patch: SeatPatch = Object.assign({}, ...[...this.seatChanges.values()].map((c) => c.patch));
    return { ...v, table: { ...v.table, seats: v.table.seats.map((x, i) => (i === me ? { ...x, ...patch } : x)) } };
  }

  private heldView(now: number): TableSnapshot | null {
    const v = this.liveView();
    if (!v) return null;
    if (v.result) {
      if (this.hold?.handId !== v.result.handId) {
        const showdown = Object.keys(v.result.shown).length > 0;
        this.hold = { handId: v.result.handId, until: now + (showdown ? SHOWDOWN_HOLD_MS : NO_SHOWDOWN_HOLD_MS), view: v };
      } else this.hold.view = v;
      return v;
    }
    const h = this.hold;
    if (h && now < h.until) {
      const myTurn = v.mySeat !== null && v.hand.state === HandState.Bet && v.hand.toAct === v.mySeat;
      // The own seat's settings stay live: a switch set meanwhile must not snap back until the hold ends.
      if (!myTurn && !v.myHole) return { ...h.view, table: liveSettings(h.view, v), work: v.work, pending: v.pending, upcoming: v };
    }
    return v;
  }

  private hold: { handId: bigint; until: number; view: TableSnapshot } | null = null;

  private liveView(): TableSnapshot | null {
    const s = this.snapshot;
    if (!s) return null;
    const events = toPokerEvents(this.logs);
    const seat = this.seat;
    const idle = s.hand.state === HandState.Idle;
    const result = idle ? this.liveResult(events) : null;
    const work = this.work ? { ...this.work, ...(this.d.prover.now ? { progress: this.d.prover.progress() } : {}) } : null;
    return {
      tableId: this.d.tableId,
      table: s.table,
      hand: s.hand,
      obligations: s.obligations,
      mySeat: seat,
      myHole: this.ownHole(idle ? result : s.hand, seat),
      shown: idle ? {} : revealedHoles(events),
      lastActions: idle ? {} : (roundActions(events) as TableSnapshot['lastActions']),
      work,
      pending: this.pending,
      result,
      ...this.logHandOf(events),
      ...this.rosterChangeOf(s),
      events,
      ...(this.d.tableChat && s.table.params.chat ? { chat: this.chat } : {}),
    };
  }

  /**
   * The own hole cards of the running hand or, after it, of the one whose result is shown (only if
   * this seat played it): they stay on the seat until the next hand, folded or not.
   */
  private ownHole(of: { handId: bigint } | null, seat: number | null): number[] | null {
    if (!of || seat === null || this.handSeats.get(`${of.handId}`)?.mySeat !== seat) return null;
    const cards = this.ownCards.get(`${of.handId}`);
    return cards?.every((c) => c > 0) ? cards : null;
  }

  /** Who changed since the previous hand, while this hand does its own key generation and shuffle. */
  private rosterChangeOf(s: Snapshot): Pick<TableSnapshot, 'rosterChange'> {
    if (s.hand.state !== HandState.KeyGen && s.hand.state !== HandState.Shuffle) return {};
    const prev = this.handSeats.get(`${s.hand.handId - 1n}`);
    const cur = this.handSeats.get(`${s.hand.handId}`);
    if (!prev || !cur) return {};
    const c = rosterChange(prev.owners, cur.owners, s.table.seats.map((x) => x.owner));
    return c ? { rosterChange: c } : {};
  }

  /** One line for diagnostics (no secrets: states, reasons and action keys only). */
  describe(): string {
    const h = this.snapshot?.hand;
    return [
      `table ${this.d.tableId}: state ${h?.state ?? '?'} hand ${h?.handId ?? '?'} seat ${this.seat ?? '-'}`,
      `automation ${this.d.sessionWallet && this.d.master ? 'on' : 'off'}`,
      this.d.singleEndpoint ? 'single RPC endpoint: chain data is not cross-checked' : '',
      this.retryAt.size ? `backing off [${[...this.retryAt].map(([k, at]) => `${k} ${Math.max(0, Math.round((at - Date.now()) / 1000))}s`).join(', ')}]` : '',
      `inflight [${[...this.inflight.keys()].join(', ')}]`,
      `paused [${[...this.paused].join(', ')}]`,
      `waiting [${this.lastWaiting.join('; ')}]`,
      this.error ? `error ${this.error}` : '',
    ]
      .filter(Boolean)
      .join(' | ');
  }
}

/** `held`'s table with the own seat's settings (SEAT_SETTINGS) taken from the live view. */
export function liveSettings(held: TableSnapshot, live: TableSnapshot): TableSnapshot['table'] {
  const me = live.mySeat;
  const now = me === null ? undefined : live.table.seats[me];
  if (me === null || held.mySeat !== me || !now || held.table.seats[me]?.owner !== now.owner) return held.table;
  const settings = Object.fromEntries(SEAT_SETTINGS.map((k) => [k, now[k]]));
  return { ...held.table, seats: held.table.seats.map((x, i) => (i === me ? { ...x, ...settings } : x)) };
}
