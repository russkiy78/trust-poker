// SPDX-License-Identifier: MIT OR Apache-2.0
// RPC hygiene for public endpoints (docs/CLIENT.md §5):
// - rate limits (HTTP 429, JSON-RPC -32005): every poll loop
//   backs off exponentially with jitter and polls modestly; views read together are batched into
//   one Multicall3 eth_call where the chain has it;
// - a backend a few blocks behind answers eth_getLogs with slightly stale logs: incremental log
//   readers re-read an overlap window and de-duplicate.
import {
  ExecutionRevertedError,
  TransactionRejectedRpcError,
  UserRejectedRequestError,
  createPublicClient,
  createTestClient,
  createTransport,
  http,
  type Address,
  type Chain,
  type EIP1193RequestFn,
  type Log,
  type PublicClient,
  type Transport,
} from 'viem';
import {
  ANVIL_CHAIN_ID,
  ChainSource,
  chainFor,
  clearBackgroundTimeout,
  HandState,
  iTrustPokerAbi,
  normalizeHandView,
  normalizeNextHandView,
  normalizeObligations,
  normalizeRedealView,
  normalizeTableView,
  quorumConfirm,
  retryOnRpcCodes,
  setBackgroundTimeout,
  type Clients,
  type ConfirmInputs,
  type Snapshot,
  type TimerHandle,
} from '@trust-poker/core';

/**
 * Clients over the RPC list with a rate-limit-aware fallback (cooldownTransport) and eth_call
 * batching through Multicall3 where the chain has it: the network profile's `multicall3` (the
 * chain definition of `chainFor`). Anvil has none, so the local dev chain reads view by view.
 */
export function makeAppClients(chainId: number, urls: readonly string[], opts: CooldownOptions = {}): Clients {
  const chain = chainFor(chainId, urls);
  const multicall3 = chain.contracts?.multicall3;
  const transport = cooldownTransport(urls, opts);
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 500, ...(multicall3 ? { batch: { multicall: true } } : {}) }) as PublicClient<Transport, Chain>;
  return {
    chain,
    transport,
    publicClient,
    testClient: chainId === ANVIL_CHAIN_ID ? (createTestClient({ chain, mode: 'anvil', transport }) as Clients['testClient']) : null,
  };
}

/**
 * One client per endpoint, for the quorum check of secret-dependent computations (THREAT_MODEL
 * §4.5): each reads through its own URL only, with Multicall3 batching where the chain has it.
 */
export function makeEndpointClients(chainId: number, urls: readonly string[]): PublicClient<Transport, Chain>[] {
  const chain = chainFor(chainId, urls);
  const multicall3 = chain.contracts?.multicall3;
  return urls.map(
    (u) =>
      createPublicClient({ chain, transport: retryOnRpcCodes(http(u, { retryCount: 0 })), ...(multicall3 ? { batch: { multicall: true } } : {}) }) as PublicClient<
        Transport,
        Chain
      >,
  );
}

/**
 * The quorum check over the configured endpoints (THREAT_MODEL §4.5): two distinct endpoints must
 * confirm. A local dev chain (anvil) or a single custom endpoint cannot form a quorum; there the
 * one endpoint is trusted, and `singleEndpoint` is true so the UI can say so (residual risk 13).
 */
export function makeQuorum(
  chainId: number,
  urls: readonly string[],
  core: Address,
  onDisagree?: (url: string, reason: string) => void,
): { confirm: ConfirmInputs; singleEndpoint: boolean } {
  const unique = [...new Set(urls)];
  const clients = makeEndpointClients(chainId, unique);
  const singleEndpoint = unique.length < 2;
  return {
    confirm: quorumConfirm({ clients, core, quorum: 2, allowFewer: singleEndpoint, onDisagree: (i, r) => onDisagree?.(unique[i]!, r) }),
    singleEndpoint,
  };
}

/**
 * Sends a signed raw transaction to every endpoint (re-broadcast, tx.ts `SendOptions.broadcast`):
 * an endpoint may accept a transaction and never propagate it. Resolves with the first hash; fails
 * only if every endpoint failed (with the first endpoint's error, e.g. "nonce too low").
 */
export function broadcastRaw(urls: readonly string[], rateLimitPausesMs: readonly number[] = [1000, 2000, 4000]): (raw: `0x${string}`) => Promise<`0x${string}`> {
  const each = [...new Set(urls)].map((u) => http(u, { retryCount: 0 })({ retryCount: 0 }));
  return async (raw) => {
    for (let round = 0; ; round++) {
      const results = await Promise.allSettled(each.map((t) => t.request({ method: 'eth_sendRawTransaction', params: [raw] }) as Promise<`0x${string}`>));
      const ok = results.find((r): r is PromiseFulfilledResult<`0x${string}`> => r.status === 'fulfilled');
      if (ok) return ok.value;
      const reasons = results.map((r) => (r as PromiseRejectedResult).reason);
      // Every endpoint refused with a rate limit: nothing was sent, so ask again after a pause
      // (Plasma Testnet live run 2026-12-02: both public endpoints answered 429 to one send).
      const pause = rateLimitPausesMs[round];
      if (pause === undefined || !reasons.every(isRateLimited)) throw reasons[0];
      await new Promise((r) => setTimeout(r, pause));
    }
  };
}

export interface CooldownOptions {
  /** First cool-down of an endpoint after a rate limit (doubled per repeat, ±20 % jitter). */
  baseMs?: number;
  maxMs?: number;
  /** Called when an endpoint answers with a rate limit (diagnostics). */
  onRateLimit?: (url: string, coolMs: number) => void;
  /**
   * When every endpoint answered with a rate limit, the request waits for the first cool-down to
   * end and is asked again, for at most this long in all (default 20 s) before the error reaches
   * the caller (live lobby run on Plasma Testnet 2026-12-02: a wizard step failed with "Request
   * exceeds defined limit." while both public endpoints were limiting).
   */
  waitBudgetMs?: number;
  now?: () => number;
  random?: () => number;
}

/** Errors that another endpoint would answer the same way (viem fallback's `shouldThrow`). */
function finalError(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 10; depth++) {
    const x = cur as { code?: unknown; message?: unknown; cause?: unknown };
    if (x.code === TransactionRejectedRpcError.code || x.code === UserRejectedRequestError.code || x.code === 5000) return true;
    if (typeof x.message === 'string' && ExecutionRevertedError.nodeMessage.test(x.message)) return true;
    cur = x.cause;
  }
  return false;
}

/**
 * The RPC list as one transport (docs/CLIENT.md §5). Like viem's `fallback` it
 * tries the endpoints in order and fails over on transport errors, but an endpoint that answers
 * with a rate limit (HTTP 429, -32005) is not asked again at once: it cools down for an
 * exponentially growing, jittered time and the next endpoints take its requests meanwhile. The
 * same endpoint is never retried right after a 429 (viem's http retry would do so after 150 ms).
 * Each endpoint still retries the profile's `rpc.retryCodes` through core's retryOnRpcCodes.
 */
export function cooldownTransport(urls: readonly string[], opts: CooldownOptions = {}): Transport {
  if (urls.length === 0) throw new Error('cooldownTransport: empty RPC list');
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const baseMs = opts.baseMs ?? 2000;
  const maxMs = opts.maxMs ?? 60_000;
  const waitBudgetMs = opts.waitBudgetMs ?? 20_000;
  const state = urls.map(() => ({ until: 0, strikes: 0 }));
  return ((params: Parameters<Transport>[0]) => {
    const each = urls.map((u) => retryOnRpcCodes(http(u, { retryCount: 0 }))({ ...params, retryCount: 0 }));
    const round = async (args: { method: string; params?: unknown }): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown; limited: boolean }> => {
      const t = now();
      const order = urls
        .map((_, i) => i)
        .sort((a, b) => {
          const ca = state[a]!.until > t;
          const cb = state[b]!.until > t;
          if (ca !== cb) return ca ? 1 : -1;
          return ca ? state[a]!.until - state[b]!.until : a - b;
        });
      let last: unknown = new Error('no RPC endpoint answered');
      let limited = true;
      for (const i of order) {
        try {
          const r = await (each[i]!.request as (a: unknown) => Promise<unknown>)(args);
          state[i]!.strikes = 0;
          return { ok: true, value: r };
        } catch (e) {
          last = e;
          // A rate limit first: Plasma's official endpoint answers its daily limit with HTTP 429 and
          // -32003, which finalError alone would take for a final rejection.
          if (!isRateLimited(e) && finalError(e)) throw e;
          if (isRateLimited(e)) {
            const s = state[i]!;
            s.strikes++;
            const cool = Math.round(Math.min(maxMs, baseMs * 2 ** (s.strikes - 1)) * (0.8 + 0.4 * random()));
            s.until = now() + cool;
            opts.onRateLimit?.(urls[i]!, cool);
          } else limited = false;
        }
      }
      return { ok: false, error: last, limited };
    };
    const request = (async (args: { method: string; params?: unknown }) => {
      let waited = 0;
      for (;;) {
        const r = await round(args);
        if (r.ok) return r.value;
        // A rate-limited request was not executed: waiting and asking again is safe.
        const wait = Math.max(50, Math.min(...state.map((s) => s.until)) - now());
        if (!r.limited || waited + wait > waitBudgetMs) throw r.error;
        await new Promise((res) => setTimeout(res, wait));
        waited += wait;
      }
    }) as EIP1193RequestFn;
    // Not type 'fallback': viem would look for `transports` (webSocket detection in watch actions).
    return createTransport({ key: 'cooldown', name: 'RPC list with cool-down', type: 'cooldown', request, retryCount: 0 });
  }) as Transport;
}

/** HTTP 429 or a JSON-RPC rate-limit code anywhere along a (wrapped) viem error's cause chain. */
export function isRateLimited(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 10; depth++) {
    const x = cur as { status?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (x.status === 429) return true;
    // -32005 limit exceeded (EIP-1474), 429 in a JSON-RPC body, -32007 QuickNode's request limit.
    if (x.code === -32005 || x.code === 429 || x.code === -32007) return true;
    if (typeof x.message === 'string' && /too many requests|rate limit/i.test(x.message)) return true;
    cur = x.cause;
  }
  return false;
}

/**
 * Shared backoff of one client's poll loops: every rate-limit error doubles the delay (up to
 * 2^maxLevel), each `decayMs` without one halves it again; every delay is jittered ±20 % so tabs
 * and loops do not fire in step.
 */
export class RpcPacer {
  private level = 0;
  private lastHit = 0;
  hits = 0;

  constructor(
    private readonly opts: { maxLevel?: number; decayMs?: number; random?: () => number; now?: () => number } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Current backoff level (0 = none). */
  get current(): number {
    const decay = this.opts.decayMs ?? 30_000;
    return Math.max(0, this.level - Math.floor((this.now() - this.lastHit) / decay));
  }

  /** Records an error; true when it was a rate limit (the backoff then grows). */
  failure(e: unknown): boolean {
    if (!isRateLimited(e)) return false;
    this.level = Math.min(this.opts.maxLevel ?? 3, this.current + 1);
    this.lastHit = this.now();
    this.hits++;
    return true;
  }

  /**
   * The delay before the next poll of a loop whose normal period is `baseMs`, stretched by at most
   * `maxFactor` (a table in play must not go quiet for long: obligations have deadlines).
   */
  delay(baseMs: number, maxFactor = Infinity): number {
    const jitter = 0.8 + 0.4 * (this.opts.random ?? Math.random)();
    return Math.round(baseMs * Math.min(2 ** this.current, maxFactor) * jitter);
  }
}

/**
 * Blocks re-read by incremental log readers. A lagging backend may answer OK with logs missing
 * the newest blocks (seen up to about 10 blocks behind); 32 blocks leave a margin of about 32 s at
 * one block per second (Plasma).
 */
export const LOG_OVERLAP_BLOCKS = 32n;

const logKey = (l: Log): string => `${l.transactionHash}:${l.logIndex}`;

/** Appends the logs not seen yet (by tx hash and log index) and keeps chain order. */
export function mergeLogs(have: Log[], fresh: readonly Log[]): Log[] {
  const seen = new Set(have.map(logKey));
  const add = fresh.filter((l) => !seen.has(logKey(l)));
  if (!add.length) return have;
  const out = [...have, ...add];
  out.sort((a, b) => (a.blockNumber === b.blockNumber ? (a.logIndex ?? 0) - (b.logIndex ?? 0) : (a.blockNumber ?? 0n) < (b.blockNumber ?? 0n) ? -1 : 1));
  return out;
}

/**
 * A self-scheduling poll loop: runs `run`, then waits `period()` ms (null: paused until `poke`)
 * stretched by the shared pacer. `poke` runs it now (e.g. when the tab becomes visible). The wait
 * uses a Worker timer, so a hidden tab keeps its pace (throttled main-thread timers miss 60 s
 * deadlines).
 */
export class Poller {
  private timer: TimerHandle | null = null;
  private running = false;
  private stopped = true;

  constructor(
    private readonly run: () => Promise<void>,
    private readonly period: () => number | null,
    private readonly pacer: RpcPacer,
  ) {}

  start(): void {
    this.stopped = false;
    this.poke();
  }

  stop(): void {
    this.stopped = true;
    clearBackgroundTimeout(this.timer);
    this.timer = null;
  }

  /** Runs now unless a run is in flight; reschedules afterwards. */
  poke(): void {
    if (this.stopped || this.running) return;
    clearBackgroundTimeout(this.timer);
    this.timer = null;
    void this.cycle();
  }

  private async cycle(): Promise<void> {
    this.running = true;
    try {
      await this.run();
    } catch {
      // `run` reports its own errors.
    } finally {
      this.running = false;
    }
    if (this.stopped) return;
    const p = this.period();
    if (p !== null) this.timer = setBackgroundTimeout(() => void this.cycle(), this.pacer.delay(p));
  }
}

/**
 * Multicall3's block views (not in viem's `multicall3Abi`, which only has aggregate3): selectors
 * 0x42cbb15c and 0x0f28c97d answer the block number and timestamp.
 */
export const MULTICALL3_BLOCK_ABI = [
  { type: 'function', name: 'getBlockNumber', stateMutability: 'view', inputs: [], outputs: [{ name: 'blockNumber', type: 'uint256' }] },
  { type: 'function', name: 'getCurrentBlockTimestamp', stateMutability: 'view', inputs: [], outputs: [{ name: 'timestamp', type: 'uint256' }] },
] as const;

/**
 * core's ChainSource with a one-request snapshot where the chain has Multicall3: block number,
 * timestamp, tableView, handView, obligations, nextHand and redealView in a single `eth_call` at
 * the latest block (all from the same block), instead of `eth_getBlockByNumber` plus a call. The
 * table poll runs every second, so this halves the requests of an open table. `redealView` (empty
 * arrays outside `Redeal`) is the new deck's exclusion that the blinds and openings of PROTOCOL
 * §9.3 are computed from.
 */
export class AppSource extends ChainSource {
  constructor(
    private readonly pc: PublicClient<Transport, Chain>,
    private readonly coreAddress: Address,
    deployBlock: bigint,
  ) {
    super(pc, coreAddress, deployBlock);
  }

  override async readSnapshot(tableId: bigint): Promise<Snapshot> {
    const mc = this.pc.chain.contracts?.multicall3?.address;
    if (!mc) return super.readSnapshot(tableId);
    const view = (functionName: 'tableView' | 'handView' | 'obligations' | 'nextHand' | 'redealView') => ({ address: this.coreAddress, abi: iTrustPokerAbi, functionName, args: [tableId] }) as const;
    // allowFailure: a failed view throws its own error below; redealView is needed only in Redeal.
    const results = (await this.pc.multicall({
      allowFailure: true,
      blockTag: 'latest',
      contracts: [
        { address: mc, abi: MULTICALL3_BLOCK_ABI, functionName: 'getBlockNumber' },
        { address: mc, abi: MULTICALL3_BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' },
        view('tableView'),
        view('handView'),
        view('obligations'),
        view('nextHand'),
        view('redealView'),
      ],
    } as never)) as unknown as { status: 'success' | 'failure'; result?: unknown; error?: Error }[];
    const must = <T>(i: number): T => {
      const r = results[i]!;
      if (r.status !== 'success') throw r.error ?? new Error('snapshot read failed');
      return r.result as T;
    };
    const snap: Snapshot = {
      tableId,
      table: normalizeTableView(must(2)),
      hand: normalizeHandView(must(3)),
      obligations: normalizeObligations(must(4)),
      blockNumber: must<bigint>(0),
      timestamp: must<bigint>(1),
      next: normalizeNextHandView(must<Record<string, unknown>>(5)),
    };
    if (snap.hand.state === HandState.Redeal) snap.redeal = normalizeRedealView(must(6));
    return snap;
  }
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `f` after every earlier task with the same key has settled. Transactions of one session key
 * go one at a time: two sends at once (an obligation and a click on "Leave", or two tables) read the
 * same pending nonce, and the second fails with "replacement transaction underpriced".
 */
export function serialized<T>(key: string, f: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.then(f, f);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
