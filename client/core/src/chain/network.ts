// SPDX-License-Identifier: MIT OR Apache-2.0
// Network profiles (docs/ARCHITECTURE.md §13, docs/CLIENT.md §1): everything chain-specific the
// client needs arrives in config.json's `network` block (built from networks/<id>.json by
// scripts/lib/networks.mjs). `registerNetwork` makes it the policy for its chain id: fees
// (tx.ts), the viem chain definition and RPC retries (clients.ts), the event-log page size
// (source.ts), the gas budgets of session keys and owners (wallet/session.ts) and the dollar
// token (bank.ts). Nothing in the client names a particular chain.
import { defineChain, getAddress, isAddress, parseUnits, type Address, type Chain } from 'viem';

export interface DollarToken {
  /** ERC-20 the bank is bound to (TokenBank.token, protocol §3.1). */
  token: Address;
  symbol: string;
  /** Token decimals; one chip is 10^(decimals - 2) units (one cent). */
  decimals: number;
  /** EIP-2612 domain (name, version) if the token supports permit; checked against DOMAIN_SEPARATOR before use. */
  permit: { name: string; version: string } | null;
  /** The token is an ERC-20 view of the native balance (the gas token is the dollar token): money and gas are one balance. */
  sharesNativeBalance: boolean;
}

export interface Faucet {
  asset: 'gas' | 'money';
  name: string;
  url: string;
}

/** A public price API of the gas token: a GET of `url` gives JSON with the dollar price at `path` (dot-separated keys). */
export interface PriceFeed {
  url: string;
  path: string;
}

export interface NetworkProfile {
  id: string;
  name: string;
  chainId: number;
  testnet: boolean;
  rpcUrls: string[];
  /** The network's official list of RPC endpoints (a docs page players may add from), or null. */
  rpcListUrl: string | null;
  explorerUrl: string;
  /** The gas token. */
  nativeCurrency: { name: string; symbol: string; decimals: number };
  money: DollarToken;
  /** EIP-1559 policy: maxFeePerGas = max(minMaxFeePerGas, 2 × baseFee) + priorityFee. */
  fees: { minMaxFeePerGas: bigint; priorityFee: bigint };
  /** Gas-token amounts (native units): what a session key is topped up to, its threshold, and what an owner keeps. */
  gasBudget: { sessionTarget: bigint; sessionMin: bigint; ownerReserve: bigint };
  /**
   * `requestsPerSecond`: the sustained request rate one client process keeps to (the bots' token
   * bucket, bots/src/rpc.ts), below what the profile's endpoints were measured to take; null: the
   * client's own default.
   */
  rpc: { logsBlockRange: number; retryCodes: number[]; requestsPerSecond: number | null };
  /** Multicall3 on this chain (views read together go in one eth_call), or null: view by view. */
  multicall3: Address | null;
  /** Where the client reads the gas token's dollar price once per load (display only); [] = none. */
  gasUsdFeeds: PriceFeed[];
  faucets: Faucet[];
}

export class NetworkError extends Error {}

/**
 * The largest gas limit the client sends: a key must hold this × maxFeePerGas to send it. The
 * limit is the estimate × 1.5 + 0.1M, capped at `MAX_TX_GAS` (tx.ts, 10M); the largest
 * transaction, `submitBlinds` at 9 seats (6.50M, docs/ARCHITECTURE.md §10), reaches 9.85M.
 */
export const LARGEST_TX_GAS = 10_000_000n;
/** Default `eth_getLogs` page when no profile is registered. */
export const DEFAULT_LOGS_BLOCK_RANGE = 9_999;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Validates config.json's `network` block. `where` names it in errors. */
export function parseNetwork(json: unknown, where = 'network'): NetworkProfile {
  const fail = (m: string): never => {
    throw new NetworkError(`${where}: ${m}`);
  };
  const obj = (v: unknown, what: string) => (isObj(v) ? v : fail(`${what} must be an object`));
  const str = (v: unknown, what: string, allowEmpty = false) =>
    typeof v === 'string' && (allowEmpty || v.length > 0) ? v : fail(`${what} must be a string`);
  const int = (v: unknown, what: string, min = 0) => (Number.isInteger(v) && (v as number) >= min ? (v as number) : fail(`${what} must be an integer ≥ ${min}`));
  const wei = (v: unknown, what: string) => {
    const s = str(v, what);
    return /^\d+$/.test(s) ? BigInt(s) : fail(`${what} must be an integer string (wei)`);
  };
  const n = obj(json, 'the block');
  const rpcUrls = Array.isArray(n.rpcUrls) ? n.rpcUrls.map((u, i) => str(u, `rpcUrls[${i}]`)) : fail('rpcUrls must be an array');
  if (rpcUrls.length === 0) fail('rpcUrls is empty');
  for (const u of rpcUrls) if (!/^https?:\/\//.test(u)) fail(`RPC ${u} is not an http(s) URL`);
  const rpcListUrl = n.rpcListUrl === undefined || n.rpcListUrl === null ? null : /^https:\/\//.test(str(n.rpcListUrl, 'rpcListUrl')) ? (n.rpcListUrl as string) : fail('rpcListUrl must be https');
  const nc = obj(n.nativeCurrency, 'nativeCurrency');
  const nativeCurrency = { name: str(nc.name, 'nativeCurrency.name'), symbol: str(nc.symbol, 'nativeCurrency.symbol'), decimals: int(nc.decimals, 'nativeCurrency.decimals') };
  const m = obj(n.money, 'money');
  const token = typeof m.token === 'string' && isAddress(m.token, { strict: false }) ? getAddress(m.token) : fail('money.token must be an address');
  const decimals = int(m.decimals, 'money.decimals', 2);
  if (decimals > 36) fail('money.decimals must be at most 36');
  let permit: DollarToken['permit'] = null;
  if (m.permit !== null && m.permit !== undefined) {
    const p = obj(m.permit, 'money.permit');
    permit = { name: str(p.name, 'money.permit.name'), version: str(p.version, 'money.permit.version') };
  }
  const f = obj(n.fees, 'fees');
  const g = obj(n.gasBudget, 'gasBudget');
  const amount = (v: unknown, what: string) => {
    const s = str(v, what);
    if (!/^\d+(\.\d+)?$/.test(s)) fail(`${what} must be a decimal string`);
    return parseUnits(s, nativeCurrency.decimals);
  };
  const gasBudget = {
    sessionTarget: amount(g.sessionTarget, 'gasBudget.sessionTarget'),
    sessionMin: amount(g.sessionMin, 'gasBudget.sessionMin'),
    ownerReserve: amount(g.ownerReserve, 'gasBudget.ownerReserve'),
  };
  if (gasBudget.sessionTarget < gasBudget.sessionMin) fail('gasBudget.sessionTarget must be at least sessionMin');
  const r = obj(n.rpc, 'rpc');
  const retryCodes = Array.isArray(r.retryCodes) && r.retryCodes.every(Number.isInteger) ? (r.retryCodes as number[]) : fail('rpc.retryCodes must be an array of integers');
  const requestsPerSecond =
    r.requestsPerSecond === undefined || r.requestsPerSecond === null
      ? null
      : typeof r.requestsPerSecond === 'number' && Number.isFinite(r.requestsPerSecond) && r.requestsPerSecond > 0
        ? r.requestsPerSecond
        : fail('rpc.requestsPerSecond must be a positive number or null');
  const multicall3 =
    n.multicall3 === undefined || n.multicall3 === null
      ? null
      : typeof n.multicall3 === 'string' && isAddress(n.multicall3, { strict: false })
        ? getAddress(n.multicall3)
        : fail('multicall3 must be an address or null');
  const gasUsdFeeds = (n.gasUsdFeeds === undefined ? [] : Array.isArray(n.gasUsdFeeds) ? n.gasUsdFeeds : fail('gasUsdFeeds must be an array')).map((x, i) => {
    const o = obj(x, `gasUsdFeeds[${i}]`);
    const url = str(o.url, `gasUsdFeeds[${i}].url`);
    if (!/^https:\/\//.test(url)) fail(`gasUsdFeeds[${i}].url must be https`);
    const path = str(o.path, `gasUsdFeeds[${i}].path`);
    if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(path)) fail(`gasUsdFeeds[${i}].path must be dot-separated keys`);
    return { url, path };
  });
  const faucets = (Array.isArray(n.faucets) ? n.faucets : fail('faucets must be an array')).map((x, i) => {
    const o = obj(x, `faucets[${i}]`);
    if (o.asset !== 'gas' && o.asset !== 'money') fail(`faucets[${i}].asset must be "gas" or "money"`);
    const url = str(o.url, `faucets[${i}].url`);
    if (!/^https:\/\//.test(url)) fail(`faucets[${i}].url must be https`);
    return { asset: o.asset as Faucet['asset'], name: str(o.name, `faucets[${i}].name`), url };
  });
  return {
    id: str(n.id, 'id'),
    name: str(n.name, 'name'),
    chainId: int(n.chainId, 'chainId', 1),
    testnet: n.testnet === true,
    rpcUrls,
    rpcListUrl,
    explorerUrl: str(n.explorerUrl ?? '', 'explorerUrl', true),
    nativeCurrency,
    money: { token, symbol: str(m.symbol, 'money.symbol'), decimals, permit, sharesNativeBalance: m.sharesNativeBalance === true },
    fees: { minMaxFeePerGas: wei(f.minMaxFeePerGas ?? f.minMaxFeePerGasWei, 'fees.minMaxFeePerGas'), priorityFee: wei(f.priorityFee ?? f.priorityFeeWei, 'fees.priorityFee') },
    gasBudget,
    rpc: { logsBlockRange: int(r.logsBlockRange, 'rpc.logsBlockRange', 1), retryCodes, requestsPerSecond },
    multicall3,
    gasUsdFeeds,
    faucets,
  };
}

const registry = new Map<number, NetworkProfile>();

/** Makes `p` the policy for its chain id (fees, RPC, budgets, chain definition). Idempotent. */
export function registerNetwork(p: NetworkProfile): NetworkProfile {
  registry.set(p.chainId, p);
  return p;
}

/** The registered profile of `chainId`, or undefined. */
export function networkFor(chainId: number): NetworkProfile | undefined {
  return registry.get(chainId);
}

/** Forgets every registered profile (tests). */
export function clearNetworks(): void {
  registry.clear();
}

/** EIP-1559 fees by the registered policy of `chainId`, or undefined (viem's estimate applies). */
export function policyFees(chainId: number, baseFeePerGas: bigint | null | undefined): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | undefined {
  const p = registry.get(chainId);
  if (!p) return undefined;
  const doubled = 2n * (baseFeePerGas ?? 0n);
  const floor = p.fees.minMaxFeePerGas;
  return { maxFeePerGas: (doubled > floor ? doubled : floor) + p.fees.priorityFee, maxPriorityFeePerGas: p.fees.priorityFee };
}

/** The `eth_getLogs` page size for `chainId`. */
export function logsBlockRange(chainId: number): bigint {
  return BigInt(registry.get(chainId)?.rpc.logsBlockRange ?? DEFAULT_LOGS_BLOCK_RANGE);
}

/** JSON-RPC error codes that mean "retry" on `chainId` (a lagging backend). */
export function retryCodesFor(chainId: number): readonly number[] | undefined {
  return registry.get(chainId)?.rpc.retryCodes;
}

/** A viem chain definition from a profile (RPC list replaceable), with its Multicall3 if any. */
export function chainOf(p: NetworkProfile, urls: readonly string[] = p.rpcUrls): Chain {
  return defineChain({
    id: p.chainId,
    name: p.name,
    nativeCurrency: p.nativeCurrency,
    rpcUrls: { default: { http: [...urls] } },
    ...(p.explorerUrl ? { blockExplorers: { default: { name: `${p.name} explorer`, url: p.explorerUrl } } } : {}),
    ...(p.multicall3 ? { contracts: { multicall3: { address: p.multicall3 } } } : {}),
    testnet: p.testnet,
  });
}

/**
 * Gas-token amounts for a session key at the current `maxFeePerGas`: `min` is what it must hold
 * to send the largest transaction (never below the profile's sessionMin), `target` what a top-up
 * fills it to (never below twice `min`). A fee spike raises both, so a key is never topped up
 * to an amount that cannot pay for the next transaction.
 */
export function sessionGasBudget(p: NetworkProfile, maxFeePerGas: bigint): { min: bigint; target: bigint } {
  const needed = (LARGEST_TX_GAS * maxFeePerGas * 12n) / 10n;
  const min = needed > p.gasBudget.sessionMin ? needed : p.gasBudget.sessionMin;
  const target = p.gasBudget.sessionTarget > 2n * min ? p.gasBudget.sessionTarget : 2n * min;
  return { min, target };
}

/** Gas-token amount an owner keeps for its own transactions and one session top-up. */
export function ownerGasReserve(p: NetworkProfile, maxFeePerGas: bigint): bigint {
  const needed = LARGEST_TX_GAS * maxFeePerGas * 2n + sessionGasBudget(p, maxFeePerGas).target;
  return needed > p.gasBudget.ownerReserve ? needed : p.gasBudget.ownerReserve;
}

/** Where to get the gas token or the dollar token: faucets on a test network, a bridge or markets on one with real money. */
export const faucetsFor = (p: NetworkProfile, asset: Faucet['asset']): Faucet[] => p.faucets.filter((f) => f.asset === asset);
