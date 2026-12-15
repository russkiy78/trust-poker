// SPDX-License-Identifier: MIT OR Apache-2.0
// Sending transactions: simulate first (decoded revert reason, no wasted tx),
// `pending` nonce, one retry on a nonce conflict (TEST_UI.md §3), receipt with gas.
// A transaction signed by a local key (session keys) is re-broadcast while it waits and its fees
// are bumped if it is not mined, so one dropped transaction does not stall the key's queue; a
// transaction given up on is replaced by the key's next one at the same nonce.
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  keccak256,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Abi,
  type Account,
  type Chain,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type Hash,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from 'viem';
import { policyFees, networkFor } from './network';
import { backgroundSleep } from './timers';

export interface TxRequest<abi extends Abi, fn extends ContractFunctionName<abi, 'nonpayable' | 'payable'>> {
  address: `0x${string}`;
  abi: abi;
  functionName: fn;
  args: ContractFunctionArgs<abi, 'nonpayable' | 'payable', fn>;
  /** Optional explicit gas limit (skips estimation on send). */
  gas?: bigint;
  /** Native value sent with the call (payable functions; no Trust Poker function takes value). */
  value?: bigint;
}

export interface SendOptions {
  /**
   * Sends a signed raw transaction to every endpoint (re-broadcast). Default: the public client's
   * `eth_sendRawTransaction` (one endpoint per call).
   */
  broadcast?: (serializedTransaction: `0x${string}`) => Promise<unknown>;
  /** Give up waiting for the receipt after this long (default 90 s). */
  timeoutMs?: number;
  /** Re-broadcast period while waiting (default 5 s). */
  rebroadcastMs?: number;
  /** Fee bumps (×1.3 each) after `bumpAfterMs`, 2×`bumpAfterMs`, … (default 20 s, at most 2). */
  bumpAfterMs?: number;
  maxBumps?: number;
  /** Receipt poll interval (default 500 ms). */
  intervalMs?: number;
  now?: () => number;
}

export interface TxResult {
  hash: Hash;
  status: 'success' | 'reverted';
  gasUsed: bigint;
  blockNumber: bigint;
  /** From the receipt: the fee paid is gasUsed × effectiveGasPrice (no second receipt read). */
  effectiveGasPrice?: bigint;
}

/**
 * How long sendContractTx reuses a chain's latest base fee. The fee policy offers twice the base
 * fee (network.ts policyFees) and an EIP-1559 base fee grows at most 12.5 % a block, so a read a
 * few blocks old still prices the transaction; it saves one request per transaction on
 * rate-limited RPCs.
 */
export const BASE_FEE_TTL_MS = 3_000;
const baseFees = new WeakMap<object, { at: number; value: Promise<bigint | null | undefined> }>();

async function latestBaseFee(publicClient: PublicClient<Transport, Chain>): Promise<bigint | null | undefined> {
  const hit = baseFees.get(publicClient);
  if (hit && Date.now() - hit.at < BASE_FEE_TTL_MS) return hit.value;
  const value = publicClient.getBlock({ blockTag: 'latest' }).then((b) => b.baseFeePerGas);
  baseFees.set(publicClient, { at: Date.now(), value });
  value.catch(() => baseFees.delete(publicClient));
  return value;
}

/** A revert decoded from the ABI's custom errors (ITrustPoker errors, §8 TEST_UI). */
export class TxRevertedError extends Error {
  constructor(
    readonly errorName: string,
    readonly args: readonly unknown[],
    readonly raw: unknown,
  ) {
    super(args.length ? `${errorName}(${args.map(String).join(', ')})` : errorName);
  }
}

/** Extracts the custom-error name (or reason string) from a viem error. */
export function decodeRevert(err: unknown): { name: string; args: readonly unknown[] } | null {
  if (!(err instanceof BaseError)) return null;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError) {
    if (reverted.data?.errorName) return { name: reverted.data.errorName, args: reverted.data.args ?? [] };
    if (reverted.reason) return { name: reverted.reason, args: [] };
    if (reverted.signature) return { name: `unknown error ${reverted.signature}`, args: [] };
  }
  return null;
}

/** Design limit per transaction (ARCHITECTURE A10: every transaction < 10M gas). */
export const MAX_TX_GAS = 10_000_000n;
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

const errorText = (e: unknown): string => (e instanceof BaseError ? `${e.shortMessage} ${e.details ?? ''}` : String(e));
const isNonceConflict = (e: unknown): boolean => /nonce too low|nonce has already been used|replacement transaction underpriced/i.test(errorText(e));
/** The node already holds this very transaction (e.g. a failover re-sent it): it was sent. */
const isAlreadyKnown = (e: unknown): boolean => /already known|known transaction/i.test(errorText(e));

/** A raw transaction answered with this was mined already (by an earlier copy or a replacement). */
const isNonceUsed = (e: unknown): boolean => /nonce too low|nonce has already been used/i.test(errorText(e));

/**
 * Per local-key nonce bookkeeping (module-wide: one tab may drive several tables with one key).
 * `lastMined`: highest nonce whose receipt this client saw; a lagging backend may answer `pending`
 * below it. `stuck`: a transaction given up on (not mined within the timeout), replaced by the next
 * transaction of the key at the same nonce with higher fees.
 */
interface NonceState {
  lastMined?: number;
  stuck?: { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
}
const nonces = new Map<string, NonceState>();
const nonceState = (chainId: number, address: string): NonceState => {
  const k = `${chainId}:${address.toLowerCase()}`;
  let s = nonces.get(k);
  if (!s) nonces.set(k, (s = {}));
  return s;
};

/** Forgets the nonce bookkeeping (tests). */
export function resetNonceState(): void {
  nonces.clear();
}

/** Fees × 1.3 (a replacement needs at least +10 % on both). */
export function bumpFees(f: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) {
  return { maxFeePerGas: (f.maxFeePerGas * 13n) / 10n + 1n, maxPriorityFeePerGas: (f.maxPriorityFeePerGas * 13n) / 10n + 1n };
}

const maxFees = (a: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, b: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => ({
  maxFeePerGas: a.maxFeePerGas > b.maxFeePerGas ? a.maxFeePerGas : b.maxFeePerGas,
  maxPriorityFeePerGas: a.maxPriorityFeePerGas > b.maxPriorityFeePerGas ? a.maxPriorityFeePerGas : b.maxPriorityFeePerGas,
});

/**
 * Polls `eth_getTransactionReceipt` alone. viem's waitForTransactionReceipt also polls
 * `eth_blockNumber` and fetches the transaction (replacement detection): about five requests per
 * transaction instead of two on a rate-limited RPC.
 * A receipt not found yet, a lagging backend (-32014) or a rate limit only delay the next poll.
 */
export async function pollReceipt(
  publicClient: PublicClient<Transport, Chain>,
  hash: Hash,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<TransactionReceipt> {
  const interval = opts.intervalMs ?? 500;
  const end = Date.now() + (opts.timeoutMs ?? 180_000);
  for (let i = 0; ; i++) {
    await backgroundSleep(i === 0 ? Math.min(interval, 400) : interval);
    try {
      return await publicClient.getTransactionReceipt({ hash });
    } catch (e) {
      if (Date.now() > end) throw new WaitForTransactionReceiptTimeoutError({ hash });
      if (!(e instanceof TransactionReceiptNotFoundError) && !(e instanceof BaseError)) throw e;
    }
  }
}

export async function sendContractTx<
  const abi extends Abi,
  fn extends ContractFunctionName<abi, 'nonpayable' | 'payable'>,
>(
  publicClient: PublicClient<Transport, Chain>,
  wallet: WalletClient<Transport, Chain, Account>,
  req: TxRequest<abi, fn>,
  opts: SendOptions = {},
): Promise<TxResult> {
  const account = wallet.account;
  // 1. Simulate: a revert surfaces with its decoded custom error and no tx is sent.
  try {
    await publicClient.simulateContract({ ...(req as object), account } as never);
  } catch (e) {
    const r = decodeRevert(e);
    if (r) throw new TxRevertedError(r.name, r.args, e);
    throw e;
  }
  // 1b. Gas with headroom. Shares of several tabs race: the share that lands last also
  //     reveals the card (CardTable lookup, board write), which costs more than the estimate
  //     made while it was not yet last. Unused gas is not charged.
  // `prepare: false`: a bare eth_estimateGas. viem would otherwise prepare a local-account request
  // first (eth_fillTransaction, nonce, block, fee estimate: five extra requests on a rate-limited RPC).
  const estimate = req.gas ?? (await publicClient.estimateContractGas({ ...(req as object), account, prepare: false } as never));
  const gas = req.gas ?? minBig((estimate * 3n) / 2n + 100_000n, MAX_TX_GAS);
  // Fees by the network profile's policy (a fee floor, a fixed tip); viem's
  // estimate only where no profile is registered (local tests).
  const fees = networkFor(publicClient.chain.id) ? policyFees(publicClient.chain.id, await latestBaseFee(publicClient)) : undefined;
  // 2. Send with the pending nonce; retry once on a nonce conflict (same player in two tabs).
  //    chainId, nonce, gas and fees are all explicit, so viem signs without `eth_fillTransaction`
  //    (not every endpoint serves it).
  //    A local key signs here and the raw transaction is sent: if an endpoint answers "already
  //    known" (the same bytes reached the pool through another endpoint, after a failover), it is
  //    the hash of these bytes — not a nonce conflict to resend with the next nonce (that sent the
  //    action twice).
  if (account.type === 'local') return sendLocal(publicClient, account, req, gas, fees, opts);
  let hash: Hash | undefined;
  for (let attempt = 0; attempt < 2 && !hash; attempt++) {
    const nonce = await publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
    try {
      hash = await wallet.writeContract({ ...(req as object), account, chainId: publicClient.chain.id, nonce, gas, ...fees } as never);
    } catch (e) {
      if (attempt === 0 && isNonceConflict(e)) continue;
      const r = decodeRevert(e);
      if (r) throw new TxRevertedError(r.name, r.args, e);
      throw e;
    }
  }
  if (!hash) throw new Error('transaction not sent');
  const receipt = await pollReceipt(publicClient, hash, { timeoutMs: opts.timeoutMs ?? 180_000 });
  return { hash, status: receipt.status, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber, effectiveGasPrice: receipt.effectiveGasPrice };
}

type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

/**
 * A local key signs and sends the raw transaction, then waits for its receipt while re-broadcasting
 * it (an endpoint may accept a transaction and never propagate it) and bumping its fees if it is not
 * mined. If it is still not mined at the timeout, it is recorded as stuck: the key's next
 * transaction takes its nonce with higher fees and so replaces it instead of queueing behind it.
 */
async function sendLocal(
  publicClient: PublicClient<Transport, Chain>,
  account: Account & { type: 'local'; signTransaction: NonNullable<Account['signTransaction']> },
  req: TxRequest<Abi, string>,
  gas: bigint,
  floorFees: Fees | undefined,
  opts: SendOptions,
): Promise<TxResult> {
  const now = opts.now ?? Date.now;
  const state = nonceState(publicClient.chain.id, account.address);
  const broadcast = opts.broadcast ?? ((serializedTransaction: `0x${string}`) => publicClient.sendRawTransaction({ serializedTransaction }));
  const data = encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args } as never);
  let fee: Fees = floorFees ?? (await publicClient.estimateFeesPerGas());
  const sign = (nonce: number, f: Fees) =>
    account.signTransaction({ type: 'eip1559', chainId: publicClient.chain.id, nonce, gas, to: req.address, data, value: req.value, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas });

  // 2. Nonce: `pending`, never below a nonce this client saw mined (a lagging backend), and the nonce
  //    of a stuck transaction of this key while it is not mined (replace it).
  let nonce = 0;
  let raw: `0x${string}` | undefined;
  let hash: Hash | undefined;
  for (let attempt = 0; attempt < 2 && !hash; attempt++) {
    nonce = await publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
    if (state.lastMined !== undefined && nonce <= state.lastMined) nonce = state.lastMined + 1;
    if (state.stuck && attempt === 0) {
      const mined = await publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' });
      if (state.stuck.nonce >= mined) {
        nonce = state.stuck.nonce;
        fee = maxFees(fee, bumpFees(state.stuck));
      } else state.stuck = undefined;
    }
    raw = await sign(nonce, fee);
    try {
      hash = (await broadcast(raw)) as Hash;
      if (typeof hash !== 'string') hash = keccak256(raw);
    } catch (e) {
      if (isAlreadyKnown(e)) {
        hash = keccak256(raw);
        break;
      }
      if (attempt === 0 && isNonceConflict(e)) {
        state.stuck = undefined;
        continue;
      }
      const r = decodeRevert(e);
      if (r) throw new TxRevertedError(r.name, r.args, e);
      throw e;
    }
  }
  if (!hash || !raw) throw new Error('transaction not sent');
  state.stuck = undefined;

  // 3. Wait: poll the receipts of every copy, re-broadcast, bump the fees.
  const hashes: Hash[] = [hash];
  const t0 = now();
  const timeout = opts.timeoutMs ?? 90_000;
  const rebroadcast = opts.rebroadcastMs ?? 5_000;
  const bumpAfter = opts.bumpAfterMs ?? 20_000;
  const maxBumps = opts.maxBumps ?? 2;
  const interval = opts.intervalMs ?? 500;
  let lastSent = t0;
  for (let i = 0; ; i++) {
    await backgroundSleep(i === 0 ? Math.min(interval, 400) : interval);
    for (const h of hashes) {
      try {
        const receipt = await publicClient.getTransactionReceipt({ hash: h });
        if (state.lastMined === undefined || nonce > state.lastMined) state.lastMined = nonce;
        return { hash: h, status: receipt.status, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber, effectiveGasPrice: receipt.effectiveGasPrice };
      } catch (e) {
        if (!(e instanceof TransactionReceiptNotFoundError) && !(e instanceof BaseError)) throw e;
      }
    }
    const t = now();
    if (t - t0 > timeout) {
      state.stuck = { nonce, ...fee };
      throw new WaitForTransactionReceiptTimeoutError({ hash: hashes[hashes.length - 1]! });
    }
    const bumps = hashes.length - 1;
    if (bumps < maxBumps && t - t0 > bumpAfter * (bumps + 1)) {
      fee = bumpFees(fee);
      raw = await sign(nonce, fee);
      try {
        await broadcast(raw);
      } catch (e) {
        // Mined meanwhile (an earlier copy) or already pooled: the receipts tell.
        if (!isNonceUsed(e) && !isAlreadyKnown(e) && !isNonceConflict(e)) throw e;
      }
      hashes.push(keccak256(raw));
      lastSent = t;
    } else if (t - lastSent > rebroadcast) {
      lastSent = t;
      await broadcast(raw).catch(() => undefined);
    }
  }
}
