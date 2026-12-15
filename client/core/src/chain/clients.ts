// SPDX-License-Identifier: MIT OR Apache-2.0
// viem clients with an RPC list (docs/CLIENT.md §5): one transport per endpoint, each retrying the
// network profile's "backend lag" codes (rpc.retryCodes, e.g. -32014 "backend has not imported
// that block yet"), combined with viem's `fallback` so a failing endpoint hands over to the next
// one. Sending transactions is a separate concern (./tx.ts: fee policy, gas headroom).
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  fallback,
  http,
  shouldThrow as viemStopsAt,
  type Account,
  type Chain,
  type PublicClient,
  type TestClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { ANVIL_CHAIN_ID } from './chains';
import { chainOf, networkFor, retryCodesFor } from './network';

/**
 * Every JSON-RPC error code along a (possibly wrapped) viem error's cause chain. viem wraps
 * codes it does not know (such as -32014) in UnknownRpcError (code -1) with the original as cause.
 */
export function rpcErrorCodes(e: unknown): number[] {
  const out: number[] = [];
  for (let cur: unknown = e, depth = 0; cur && depth < 8; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'number') out.push(code);
    cur = (cur as { cause?: unknown }).cause;
  }
  return out;
}

export interface RetryOptions {
  /** Codes to retry (default: the registered profile's rpc.retryCodes, else [-32014]). */
  codes?: readonly number[];
  /** Total attempts including the first (default 4). */
  attempts?: number;
  /** First backoff; doubled per attempt (default 250 ms). */
  backoffMs?: number;
  /** Rounds over the whole RPC list while every endpoint answers with a rate limit (default 5). */
  rateLimitRounds?: number;
  /** Pause before the second round; doubled per round (default 1000 ms). */
  rateLimitBackoffMs?: number;
}

/**
 * HTTP 429 or a JSON-RPC rate-limit code (-32005 EIP-1474 "limit exceeded", 429 in a body,
 * -32007 QuickNode) anywhere along a (wrapped) viem error's cause chain.
 */
export function isRateLimitError(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 10; depth++) {
    const x = cur as { status?: unknown; code?: unknown; cause?: unknown };
    if (x.status === 429) return true;
    if (x.code === -32005 || x.code === 429 || x.code === -32007) return true;
    cur = x.cause;
  }
  return false;
}

/**
 * Wraps a transport so a request that ends in a rate limit (every endpoint of the list refused it)
 * is asked again after a pause of a second or more: public endpoints limit per second, and a
 * retry 150 ms later is refused again (Plasma Testnet, live run 2026-12-02: both endpoints
 * answered 429 to one eth_sendRawTransaction within 0.4 s). A refused request was not executed,
 * so repeating it is safe, a raw transaction included.
 */
export function retryRateLimited(transport: Transport, opts: RetryOptions = {}): Transport {
  const rounds = opts.rateLimitRounds ?? 5;
  const backoffMs = opts.rateLimitBackoffMs ?? 1000;
  return ((params: Parameters<Transport>[0]) => {
    const t = transport(params);
    const request = (async (args: unknown, options: unknown) => {
      for (let i = 0; ; i++) {
        try {
          return await (t.request as (a: unknown, o: unknown) => Promise<unknown>)(args, options);
        } catch (e) {
          if (i + 1 >= rounds || !isRateLimitError(e)) throw e;
          await new Promise((r) => setTimeout(r, backoffMs * 2 ** i));
        }
      }
    }) as typeof t.request;
    return { ...t, request };
  }) as Transport;
}

/** Wraps a transport so requests failing with one of `codes` are retried with backoff. */
export function retryOnRpcCodes(transport: Transport, opts: RetryOptions = {}): Transport {
  const codes = opts.codes ?? [-32014];
  const attempts = opts.attempts ?? 4;
  const backoffMs = opts.backoffMs ?? 250;
  return ((params: Parameters<Transport>[0]) => {
    const t = transport(params);
    const request = (async (args: unknown, options: unknown) => {
      for (let i = 0; ; i++) {
        try {
          return await (t.request as (a: unknown, o: unknown) => Promise<unknown>)(args, options);
        } catch (e) {
          if (i + 1 >= attempts || !rpcErrorCodes(e).some((c) => codes.includes(c))) throw e;
          await new Promise((r) => setTimeout(r, backoffMs * 2 ** i));
        }
      }
    }) as typeof t.request;
    return { ...t, request };
  }) as Transport;
}

/**
 * viem's fallback stops at errors it takes for final (a rejected transaction, -32003; a refusal by
 * the user). A public endpoint's request limit is not final: Plasma Testnet's official endpoint
 * answers its daily limit with HTTP 429 and -32003, and the next endpoint must take over.
 */
export const stopsFailover = (e: Error): boolean => !isRateLimitError(e) && viemStopsAt(e);

/**
 * Transport over an ordered RPC list: each endpoint retries -32014, then the next endpoint
 * takes over (viem `fallback`, order kept: primary first); when every endpoint answered with a
 * rate limit, the list is asked again after a pause (retryRateLimited).
 */
export function rpcTransport(urls: readonly string[], retry: RetryOptions = {}): Transport {
  if (urls.length === 0) throw new Error('rpcTransport: empty RPC list');
  const each = urls.map((u) => retryOnRpcCodes(http(u, { retryCount: 1 }), retry));
  return retryRateLimited(each.length === 1 ? each[0]! : fallback(each, { rank: false, retryCount: 0, shouldThrow: stopsFailover }), retry);
}

/** A chain definition for `chainId` whose RPC list is `urls` (from the registered profile, if any). */
export function chainFor(chainId: number, urls: readonly string[]): Chain {
  const p = networkFor(chainId);
  if (p) return chainOf(p, urls);
  return defineChain({
    id: chainId,
    name: chainId === ANVIL_CHAIN_ID ? 'Anvil' : `Chain ${chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [...urls] } },
  });
}

export interface Clients {
  chain: Chain;
  transport: Transport;
  publicClient: PublicClient<Transport, Chain>;
  /** Only on chain 31337 (evm_increaseTime / evm_mine). */
  testClient: TestClient<'anvil', Transport, Chain> | null;
}

/** Clients for one chain over an RPC list (a single URL works too). */
export function makeClients(chainId: number, rpc: string | readonly string[], retry?: RetryOptions): Clients {
  const urls = typeof rpc === 'string' ? [rpc] : rpc;
  const chain = chainFor(chainId, urls);
  const codes = retry?.codes ?? retryCodesFor(chainId);
  const transport = rpcTransport(urls, codes ? { ...retry, codes } : retry);
  return {
    chain,
    transport,
    publicClient: createPublicClient({ chain, transport, pollingInterval: 500 }),
    testClient: chainId === ANVIL_CHAIN_ID ? createTestClient({ chain, mode: 'anvil', transport }) : null,
  };
}

/** A wallet client signing with `account` (a local key: dev account, session key, built-in wallet). */
export function walletFor(clients: Clients, account: Account): WalletClient<Transport, Chain, Account> {
  return createWalletClient({ chain: clients.chain, account, transport: clients.transport });
}

/** Developer panel "Advance time": evm_increaseTime + evm_mine (31337 only). */
export async function advanceTime(clients: Clients, seconds: number): Promise<void> {
  if (!clients.testClient) throw new Error('time travel is only available on anvil (chain 31337)');
  await clients.testClient.increaseTime({ seconds });
  await clients.testClient.mine({ blocks: 1 });
}
