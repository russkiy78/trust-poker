// SPDX-License-Identifier: MIT OR Apache-2.0
// One shared RPC client per process (public endpoints answer HTTP 429 / JSON-RPC -32005 above
// their request rate per IP).
//   - RateLimiter: a token bucket over every HTTP request of the process (viem's http transport
//     calls it as its fetchFn), with a process-wide pause after a rate-limit answer. Requests wait
//     in three lanes (high: the running hands and every transaction being sent; low: the next
//     hand's preparation, the lobby, upkeep; normal: the rest). A request goes out when its due
//     time comes first: its arrival plus its lane's delay (high 0, normal 1 s, low 4 s), so optional
//     work does not delay a bot's turn or obligation, yet nothing starves when the high lane never
//     empties (a turn may wait on a cached read made in the low lane). The lane follows the async
//     call chain (AsyncLocalStorage).
//   - failoverTransport: the RPC list in order (primary first); an endpoint that answers with a
//     rate limit or a transport error cools down (exponential, jittered) while the next one takes
//     its requests; the network profile's backend-lag codes (rpc.retryCodes) are retried on the
//     same endpoint (core's retryOnRpcCodes). Errors that every endpoint would repeat (reverts,
//     nonce, funds) are final.
//   - Multicall3 where the chain has it: a table snapshot is one eth_call.
import {
  createPublicClient,
  createTestClient,
  createTransport,
  http,
  type Chain,
  type EIP1193RequestFn,
  type Hex,
  type PublicClient,
  type Transport,
} from 'viem';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ANVIL_CHAIN_ID, chainFor, retryCodesFor, retryOnRpcCodes, type Clients } from '@trust-poker/core';
import { rpcLabel } from './config';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RpcStats {
  requests: number;
  rateLimited: number;
  failovers: number;
  errors: number;
  byEndpoint: Record<string, number>;
  /** JSON-RPC methods sent (a batch counts each call). */
  byMethod: Record<string, number>;
}

/** Request lanes of the RateLimiter. */
export type RpcPriority = 'high' | 'normal' | 'low';
const LANES: readonly RpcPriority[] = ['high', 'normal', 'low'];
/** How long a request of each lane lets later requests of higher lanes go first (ms). */
const LANE_DELAY_MS: Readonly<Record<RpcPriority, number>> = { high: 0, normal: 1000, low: 4000 };

/** The JSON-RPC method names in a request body (one call or a batch). */
export function rpcMethods(body: unknown): string[] {
  if (typeof body !== 'string') return [];
  try {
    const j = JSON.parse(body) as { method?: unknown } | { method?: unknown }[];
    return (Array.isArray(j) ? j : [j]).map((x) => (typeof x?.method === 'string' ? x.method : '?'));
  } catch {
    return [];
  }
}

/** Token bucket shared by all requests of the process, with priority lanes. */
export class RateLimiter {
  private tokens: number;
  private last = Date.now();
  private pausedUntil = 0;
  private readonly queues: Record<RpcPriority, { go: () => void; due: number }[]> = { high: [], normal: [], low: [] };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly lane = new AsyncLocalStorage<RpcPriority>();
  readonly stats: RpcStats = { requests: 0, rateLimited: 0, failovers: 0, errors: 0, byEndpoint: {}, byMethod: {} };

  constructor(
    /** Sustained requests per second. */
    readonly rps: number,
    /** Bucket size (short bursts, e.g. a send's simulate + estimate + nonce). */
    readonly burst = Math.max(1, Math.ceil(rps * 2)),
    /** Per lane: how long its requests let later higher-lane requests go first. */
    readonly laneDelayMs: Readonly<Record<RpcPriority, number>> = LANE_DELAY_MS,
  ) {
    this.tokens = this.burst;
  }

  /** Runs `fn`; every request it makes (along its async call chain) waits in lane `p`. */
  withPriority<T>(p: RpcPriority, fn: () => T): T {
    return this.lane.run(p, fn);
  }

  /** The lane of the current async call chain. */
  get priority(): RpcPriority {
    return this.lane.getStore() ?? 'normal';
  }

  /** Requests waiting for a token, by lane. */
  get waiting(): Record<RpcPriority, number> {
    return { high: this.queues.high.length, normal: this.queues.normal.length, low: this.queues.low.length };
  }

  /** Waits for a token (in the lane of the caller's async call chain unless `p` is given). */
  acquire(p: RpcPriority = this.priority): Promise<void> {
    return new Promise((resolve) => {
      this.queues[p].push({ go: resolve, due: Date.now() + this.laneDelayMs[p] });
      this.drain();
    });
  }

  /** Pauses every request of the process (after a rate-limit answer). */
  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
    this.tokens = 0;
  }

  /** The waiting request due first (each lane is FIFO, so only the lanes' heads compete; ties go to the higher lane). */
  private next(): (() => void) | undefined {
    let best: RpcPriority | null = null;
    for (const l of LANES) {
      const head = this.queues[l][0];
      if (head && (best === null || head.due < this.queues[best][0]!.due)) best = l;
    }
    return best === null ? undefined : this.queues[best].shift()!.go;
  }

  private get queued(): number {
    return this.queues.high.length + this.queues.normal.length + this.queues.low.length;
  }

  private drain(): void {
    if (this.timer) return;
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rps);
    this.last = now;
    while (this.queued && this.tokens >= 1 && now >= this.pausedUntil) {
      this.tokens -= 1;
      this.next()!();
    }
    if (this.queued) {
      const wait = Math.max(this.pausedUntil - now, ((1 - this.tokens) / this.rps) * 1000, 5);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain();
      }, wait);
    }
  }

  /** A fetch that waits for a token; usable as viem's `fetchFn` or as a global fetch wrapper. */
  fetchFn(base: typeof fetch = globalThis.fetch): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      await this.acquire();
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const label = rpcLabel(url);
      this.stats.requests++;
      this.stats.byEndpoint[label] = (this.stats.byEndpoint[label] ?? 0) + 1;
      for (const m of rpcMethods(init?.body)) this.stats.byMethod[m] = (this.stats.byMethod[m] ?? 0) + 1;
      const res = await base(input, init);
      if (res.status === 429) {
        this.stats.rateLimited++;
        this.pause(1000);
      }
      return res;
    }) as typeof fetch;
  }

  /** Routes every fetch of this process through the limiter (for code that builds its own viem clients). */
  installGlobal(): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = this.fetchFn(original);
    return () => {
      globalThis.fetch = original;
    };
  }
}

/** Every code / HTTP status along a (wrapped) viem error's cause chain. */
function errorFacts(e: unknown): { codes: number[]; statuses: number[]; text: string } {
  const codes: number[] = [];
  const statuses: number[] = [];
  let text = '';
  for (let cur: unknown = e, depth = 0; cur && depth < 10; depth++) {
    const x = cur as { code?: unknown; status?: unknown; message?: unknown; details?: unknown; cause?: unknown };
    if (typeof x.code === 'number') codes.push(x.code);
    if (typeof x.status === 'number') statuses.push(x.status);
    text += ` ${typeof x.message === 'string' ? x.message : ''} ${typeof x.details === 'string' ? x.details : ''}`;
    cur = x.cause;
  }
  return { codes, statuses, text };
}

export function isRateLimited(e: unknown): boolean {
  const f = errorFacts(e);
  return f.statuses.includes(429) || f.codes.includes(-32005) || f.codes.includes(429) || /rate limit|too many requests/i.test(f.text);
}

/** Answers another endpoint would repeat: reverts, nonce/funds problems, bad parameters. */
export function isFinal(e: unknown): boolean {
  const f = errorFacts(e);
  if (isRateLimited(e)) return false;
  if (f.codes.includes(3)) return true; // execution reverted with data
  return /execution reverted|revert|nonce too low|nonce has already been used|already known|known transaction|insufficient funds|replacement transaction underpriced|intrinsic gas|invalid params/i.test(f.text);
}

export interface FailoverOptions {
  limiter: RateLimiter;
  /** First cool-down of an endpoint (doubles per repeat, ±20 % jitter). */
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  timeoutMs?: number;
  /** JSON-RPC codes retried on the same endpoint (the network profile's rpc.retryCodes). */
  retryCodes?: readonly number[];
  onEvent?: (msg: string) => void;
}

function failoverTransport(urls: readonly string[], opts: FailoverOptions): Transport {
  if (!urls.length) throw new Error('empty RPC list');
  const base = opts.baseCooldownMs ?? 2000;
  const max = opts.maxCooldownMs ?? 60_000;
  const state = urls.map(() => ({ until: 0, strikes: 0 }));
  const fetchFn = opts.limiter.fetchFn();
  return ((params: Parameters<Transport>[0]) => {
    const each = urls.map((u) =>
      retryOnRpcCodes(http(u, { retryCount: 0, timeout: opts.timeoutMs ?? 30_000, fetchFn }), { codes: opts.retryCodes ?? [], attempts: 4, backoffMs: 300 })({
        ...params,
        retryCount: 0,
      }),
    );
    const request = (async (args: { method: string; params?: unknown }) => {
      for (let round = 0; ; round++) {
        const now = Date.now();
        const order = urls.map((_, i) => i).sort((a, b) => {
          const ca = state[a]!.until > now;
          const cb = state[b]!.until > now;
          if (ca !== cb) return ca ? 1 : -1;
          return ca ? state[a]!.until - state[b]!.until : a - b;
        });
        // Every endpoint cooling down: wait for the first to come back instead of failing.
        const first = state[order[0]!]!;
        if (first.until > now) await sleep(Math.min(first.until - now, max));
        let last: unknown;
        for (const i of order) {
          try {
            const r = await (each[i]!.request as (a: unknown) => Promise<unknown>)(args);
            state[i]!.strikes = 0;
            return r;
          } catch (e) {
            last = e;
            if (isFinal(e)) throw e;
            const s = state[i]!;
            s.strikes++;
            const limited = isRateLimited(e);
            const cool = Math.round(Math.min(max, base * 2 ** (s.strikes - 1)) * (0.8 + 0.4 * Math.random()));
            s.until = Date.now() + cool;
            if (limited) opts.limiter.pause(Math.min(cool, 3000));
            opts.limiter.stats.failovers++;
            opts.onEvent?.(`${rpcLabel(urls[i]!)} ${limited ? 'rate limited' : 'failed'} (${args.method}); cooling down ${(cool / 1000).toFixed(1)} s`);
          }
        }
        opts.limiter.stats.errors++;
        // Two passes over the list (with cool-downs in between), then give up.
        if (round >= 1) throw last;
      }
    }) as EIP1193RequestFn;
    return createTransport({ key: 'failover', name: 'Failover with cool-down', request, retryCount: 0, type: 'failover' });
  }) as Transport;
}

/** Canonical Multicall3 (same address on every chain that has it); its code is checked at start. */
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;

export function makeBotClients(chainId: number, urls: readonly string[], opts: FailoverOptions): Clients {
  const chain: Chain = chainFor(chainId, urls);
  const transport = failoverTransport(urls, { retryCodes: retryCodesFor(chainId) ?? [], ...opts });
  // Concurrent reads (card ciphertexts, views) go out as one Multicall3 eth_call where the network
  // profile names Multicall3: the process shares a small request budget (--rps).
  const batch = chain.contracts?.multicall3 ? { batch: { multicall: true } } : {};
  return {
    chain,
    transport,
    publicClient: createPublicClient({ chain, transport, pollingInterval: 1000, ...batch }) as PublicClient<Transport, Chain>,
    testClient: chainId === ANVIL_CHAIN_ID ? (createTestClient({ chain, mode: 'anvil', transport }) as Clients['testClient']) : null,
  };
}

/**
 * One client per endpoint (each reads through its own URL only, through the shared limiter) for
 * the quorum check of secret-dependent computations (core chain/quorum.ts, THREAT_MODEL §4.5).
 * With Multicall3 the reads of one check (all at one block) go out as one eth_call.
 */
export function endpointClients(chainId: number, urls: readonly string[], limiter: RateLimiter, multicall: boolean): PublicClient<Transport, Chain>[] {
  const base = chainFor(chainId, urls);
  const chain: Chain = multicall ? { ...base, contracts: { ...base.contracts, multicall3: { address: MULTICALL3 } } } : base;
  const fetchFn = limiter.fetchFn();
  return urls.map(
    (u) =>
      createPublicClient({
        chain,
        transport: memoReads(retryOnRpcCodes(http(u, { retryCount: 0, timeout: 20_000, fetchFn }), { codes: retryCodesFor(chainId) ?? [], attempts: 3, backoffMs: 300 })),
        ...(multicall ? { batch: { multicall: true } } : {}),
      }) as PublicClient<Transport, Chain>,
  );
}

/** How long an endpoint's block number is reused by the bots' quorum checks. */
export const BLOCK_NUMBER_TTL_MS = 500;

/**
 * Shares reads between the bots' quorum checks on one endpoint: `eth_blockNumber` for
 * BLOCK_NUMBER_TTL_MS, and `eth_call` at an explicit block number for good (state at a fixed block
 * never changes). Several bots confirming the same obligation state at the same block then cost
 * one request instead of one each. Calls at a tag (`latest`) are never cached.
 */
export function memoReads(transport: Transport, now: () => number = Date.now): Transport {
  return ((params: Parameters<Transport>[0]) => {
    const t = transport(params);
    let block: { at: number; value: Promise<unknown> } | null = null;
    const calls = new Map<string, Promise<unknown>>();
    const request = (async (args: { method: string; params?: unknown }) => {
      if (args.method === 'eth_blockNumber') {
        if (!block || now() - block.at > BLOCK_NUMBER_TTL_MS) {
          const value = (t.request as (a: unknown) => Promise<unknown>)(args);
          block = { at: now(), value };
          value.catch(() => (block = null));
        }
        return block.value;
      }
      const p = args.params as unknown[] | undefined;
      if (args.method === 'eth_call' && typeof p?.[1] === 'string' && /^0x[0-9a-f]+$/i.test(p[1])) {
        const key = JSON.stringify(p);
        let r = calls.get(key);
        if (!r) {
          if (calls.size > 512) calls.clear();
          r = (t.request as (a: unknown) => Promise<unknown>)(args);
          r.catch(() => calls.delete(key));
          calls.set(key, r);
        }
        return r;
      }
      return (t.request as (a: unknown) => Promise<unknown>)(args);
    }) as EIP1193RequestFn;
    return createTransport({ key: 'memo', name: 'Memoized reads', request, retryCount: 0, type: 'memo' });
  }) as Transport;
}

/**
 * Sends a signed raw transaction to every endpoint (core sendContractTx `broadcast`: an endpoint
 * may accept a transaction and never propagate it). Resolves with the first hash; fails only if
 * every endpoint failed, with the first endpoint's error (e.g. "nonce too low").
 */
export function broadcastRaw(urls: readonly string[], limiter: RateLimiter): (raw: Hex) => Promise<Hex> {
  const fetchFn = limiter.fetchFn();
  const each = [...new Set(urls)].map((u) => http(u, { retryCount: 0, timeout: 20_000, fetchFn })({ retryCount: 0 }));
  return async (raw) => {
    const results = await Promise.allSettled(each.map((t) => t.request({ method: 'eth_sendRawTransaction', params: [raw] }) as Promise<Hex>));
    const ok = results.find((r): r is PromiseFulfilledResult<Hex> => r.status === 'fulfilled');
    if (ok) return ok.value;
    throw (results[0] as PromiseRejectedResult).reason;
  };
}
