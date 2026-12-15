// SPDX-License-Identifier: MIT OR Apache-2.0
// sendContractTx on a chain with a fee floor (a synthetic profile): explicit fees with a 1 gwei
// tip, and no `eth_fillTransaction` (not every endpoint serves it) or `eth_maxPriorityFeePerGas`.
import { createPublicClient, createWalletClient, custom, keccak256, numberToHex, parseGwei, parseTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { WaitForTransactionReceiptTimeoutError } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { chainOf, clearNetworks, policyFees, registerNetwork } from './network';
import { repoNetwork, syntheticNetwork, SYNTHETIC_CHAIN_ID } from '../test/networks';
import { resetNonceState, sendContractTx } from './tx';

const floorNet = registerNetwork(syntheticNetwork());
const floorChain = chainOf(floorNet);
const CHAIN_ID_HEX = numberToHex(SYNTHETIC_CHAIN_ID);

beforeEach(() => resetNonceState());

// Anvil's public dev key #0 (test only).
const DEV_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const abi = [{ type: 'function', name: 'poke', inputs: [], outputs: [], stateMutability: 'nonpayable' }] as const;
const to = '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248';

describe('policyFees (network profile fee policy)', () => {
  it('max(floor, 2 × base) + tip: a 20 gwei floor and 1 gwei tip, Plasma no floor and 0.01 gwei tip, nothing unregistered', () => {
    expect(policyFees(SYNTHETIC_CHAIN_ID, parseGwei('20'))).toEqual({ maxFeePerGas: parseGwei('41'), maxPriorityFeePerGas: parseGwei('1') });
    expect(policyFees(SYNTHETIC_CHAIN_ID, parseGwei('5'))).toEqual({ maxFeePerGas: parseGwei('21'), maxPriorityFeePerGas: parseGwei('1') });
    expect(policyFees(SYNTHETIC_CHAIN_ID, null)).toEqual({ maxFeePerGas: parseGwei('21'), maxPriorityFeePerGas: parseGwei('1') });
    const plasma = registerNetwork(repoNetwork('plasma-testnet'));
    expect(policyFees(plasma.chainId, 7n)).toEqual({ maxFeePerGas: 14n + 10_000_000n, maxPriorityFeePerGas: 10_000_000n });
    expect(policyFees(31337, parseGwei('1'))).toBeUndefined();
    clearNetworks();
    expect(policyFees(SYNTHETIC_CHAIN_ID, parseGwei('20'))).toBeUndefined();
    registerNetwork(floorNet);
  });
});

describe('sendContractTx with a fee floor (regression: no eth_fillTransaction, the profile\'s tip, receipt polling)', () => {
  it('signs locally with explicit chain id, nonce, gas and floor fees', async () => {
    const methods: string[] = [];
    let raw: Hex | null = null;
    let estimateFrom = '';
    let receiptPolled = 0;
    const block = (n: number) => ({
      number: `0x${n.toString(16)}`,
      hash: `0x${'11'.repeat(32)}`,
      parentHash: `0x${'22'.repeat(32)}`,
      timestamp: '0x1',
      baseFeePerGas: `0x${parseGwei('20').toString(16)}`,
      gasLimit: '0x1c9c380',
      gasUsed: '0x0',
      transactions: [],
    });
    const transport = custom(
      {
        async request({ method, params }) {
          methods.push(method);
          switch (method) {
            case 'eth_chainId':
              return CHAIN_ID_HEX;
            case 'eth_call':
              return '0x';
            case 'eth_estimateGas':
              estimateFrom = ((params as { from?: string }[])[0]?.from ?? '').toLowerCase();
              return '0x186a0';
            case 'eth_blockNumber':
              return '0x10';
            case 'eth_getBlockByNumber':
              return block(16);
            case 'eth_getTransactionCount':
              return '0x7';
            case 'eth_sendRawTransaction':
              raw = (params as Hex[])[0]!;
              return keccak256(raw);
            case 'eth_getTransactionReceipt':
              // Not mined yet on the first poll.
              if (!receiptPolled++) return null;
              return raw
                ? {
                    transactionHash: keccak256(raw),
                    blockHash: `0x${'11'.repeat(32)}`,
                    blockNumber: '0x10',
                    transactionIndex: '0x0',
                    from: privateKeyToAccount(DEV_KEY).address.toLowerCase(),
                    to: to.toLowerCase(),
                    cumulativeGasUsed: '0x186a0',
                    gasUsed: '0x186a0',
                    effectiveGasPrice: `0x${parseGwei('21').toString(16)}`,
                    logs: [],
                    logsBloom: `0x${'00'.repeat(256)}`,
                    status: '0x1',
                    type: '0x2',
                  }
                : null;
            default:
              throw Object.assign(new Error(`unexpected ${method}`), { code: -32601 });
          }
        },
      },
      { retryCount: 0 },
    );
    const publicClient = createPublicClient({ chain: floorChain, transport, pollingInterval: 10 });
    const wallet = createWalletClient({ chain: floorChain, transport, account: privateKeyToAccount(DEV_KEY) });
    const r = await sendContractTx(publicClient as never, wallet as never, { address: to, abi, functionName: 'poke', args: [] });
    expect(r.status).toBe('success');
    // Simulate, estimate, base fee, nonce, send, then receipt polls only (no eth_blockNumber or
    // eth_getTransactionByHash: rate-limited RPC).
    expect(methods).toEqual(['eth_call', 'eth_estimateGas', 'eth_getBlockByNumber', 'eth_getTransactionCount', 'eth_sendRawTransaction', 'eth_getTransactionReceipt', 'eth_getTransactionReceipt']);
    expect(estimateFrom).toBe(privateKeyToAccount(DEV_KEY).address.toLowerCase());
    const tx = parseTransaction(raw!);
    expect(tx.chainId).toBe(SYNTHETIC_CHAIN_ID);
    expect(tx.nonce).toBe(7);
    expect(tx.maxPriorityFeePerGas).toBe(parseGwei('1'));
    expect(tx.maxFeePerGas).toBe(parseGwei('41'));
    expect(tx.gas).toBe((100_000n * 3n) / 2n + 100_000n);
    // The fee comes with the result: the caller needs no second receipt read.
    expect(r.effectiveGasPrice).toBe(parseGwei('21'));
    // A second transaction within BASE_FEE_TTL_MS reuses the base fee (one request less each).
    methods.length = 0;
    receiptPolled = 0;
    await sendContractTx(publicClient as never, wallet as never, { address: to, abi, functionName: 'poke', args: [] });
    expect(methods).not.toContain('eth_getBlockByNumber');
  });
});

// Regression: after a failover the second endpoint answered "already known" for our own
// transaction; the send loop took it for a nonce conflict and sent the action
// again with the next nonce.
describe('sendContractTx: "already known" means sent', () => {
  it('returns the hash of the signed bytes and sends nothing else', async () => {
    const sent: Hex[] = [];
    const transport = custom(
      {
        async request({ method, params }) {
          switch (method) {
            case 'eth_chainId':
              return CHAIN_ID_HEX;
            case 'eth_call':
              return '0x';
            case 'eth_estimateGas':
              return '0x186a0';
            case 'eth_getBlockByNumber':
              return { number: '0x10', hash: `0x${'11'.repeat(32)}`, parentHash: `0x${'22'.repeat(32)}`, timestamp: '0x1', baseFeePerGas: `0x${parseGwei('20').toString(16)}`, gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [] };
            case 'eth_getTransactionCount':
              return '0x3';
            case 'eth_sendRawTransaction':
              sent.push((params as Hex[])[0]!);
              throw Object.assign(new Error('already known'), { code: -32000 });
            case 'eth_getTransactionReceipt':
              return {
                transactionHash: keccak256(sent[0]!),
                blockHash: `0x${'11'.repeat(32)}`,
                blockNumber: '0x10',
                transactionIndex: '0x0',
                from: privateKeyToAccount(DEV_KEY).address.toLowerCase(),
                to: to.toLowerCase(),
                cumulativeGasUsed: '0x1',
                gasUsed: '0x1',
                effectiveGasPrice: '0x1',
                logs: [],
                logsBloom: `0x${'00'.repeat(256)}`,
                status: '0x1',
                type: '0x2',
              };
            default:
              throw Object.assign(new Error(`unexpected ${method}`), { code: -32601 });
          }
        },
      },
      { retryCount: 0 },
    );
    const publicClient = createPublicClient({ chain: floorChain, transport, pollingInterval: 10 });
    const wallet = createWalletClient({ chain: floorChain, transport, account: privateKeyToAccount(DEV_KEY) });
    const r = await sendContractTx(publicClient as never, wallet as never, { address: to, abi, functionName: 'poke', args: [] });
    expect(sent.length).toBe(1);
    expect(r.hash).toBe(keccak256(sent[0]!));
    expect(parseTransaction(sent[0]!).nonce).toBe(3);
  });
});

// A silently dropped transaction must not block the session key's queue: it is re-broadcast, its
// fees are bumped, and a transaction given up on is replaced at the same nonce by the key's next
// one.
describe('sendContractTx: re-broadcast, fee bump, stuck replacement, lagging nonce', () => {
  function chain(over: { pending?: () => number; latest?: () => number; minedHash?: (sent: Hex[]) => Hex | null }) {
    const sent: Hex[] = [];
    const transport = custom(
      {
        async request({ method, params }) {
          switch (method) {
            case 'eth_chainId':
              return CHAIN_ID_HEX;
            case 'eth_call':
              return '0x';
            case 'eth_estimateGas':
              return '0x186a0';
            case 'eth_getBlockByNumber':
              return { number: '0x10', hash: `0x${'11'.repeat(32)}`, parentHash: `0x${'22'.repeat(32)}`, timestamp: '0x1', baseFeePerGas: `0x${parseGwei('20').toString(16)}`, gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [] };
            case 'eth_getTransactionCount': {
              const tag = (params as unknown[])[1];
              return `0x${(tag === 'latest' ? (over.latest?.() ?? 3) : (over.pending?.() ?? 3)).toString(16)}`;
            }
            case 'eth_sendRawTransaction': {
              const raw = (params as Hex[])[0]!;
              sent.push(raw);
              return keccak256(raw);
            }
            case 'eth_getTransactionReceipt': {
              const h = over.minedHash?.(sent) ?? null;
              if (!h || (params as Hex[])[0] !== h) return null;
              return {
                transactionHash: h,
                blockHash: `0x${'11'.repeat(32)}`,
                blockNumber: '0x10',
                transactionIndex: '0x0',
                from: privateKeyToAccount(DEV_KEY).address.toLowerCase(),
                to: to.toLowerCase(),
                cumulativeGasUsed: '0x1',
                gasUsed: '0x1',
                effectiveGasPrice: '0x1',
                logs: [],
                logsBloom: `0x${'00'.repeat(256)}`,
                status: '0x1',
                type: '0x2',
              };
            }
            default:
              throw Object.assign(new Error(`unexpected ${method}`), { code: -32601 });
          }
        },
      },
      { retryCount: 0 },
    );
    const publicClient = createPublicClient({ chain: floorChain, transport, pollingInterval: 10 });
    const wallet = createWalletClient({ chain: floorChain, transport, account: privateKeyToAccount(DEV_KEY) });
    return { sent, publicClient: publicClient as never, wallet: wallet as never };
  }
  /** A clock that advances `step` ms per reading. */
  const clock = (step: number) => {
    let t = 0;
    return () => (t += step);
  };
  const fast = { intervalMs: 1, rebroadcastMs: 4_000, bumpAfterMs: 20_000, maxBumps: 2 };

  it('re-broadcasts the same bytes, then bumps the fees at the same nonce; the bumped copy lands', async () => {
    // The bumped copy is mined once it exists.
    const c = chain({ minedHash: (sent) => (new Set(sent).size > 1 ? keccak256(sent[sent.length - 1]!) : null) });
    const r = await sendContractTx(c.publicClient, c.wallet, { address: to, abi, functionName: 'poke', args: [] }, { ...fast, now: clock(1_000) });
    const distinct = [...new Set(c.sent)];
    expect(c.sent.length).toBeGreaterThan(distinct.length); // re-broadcasts of the first copy
    expect(distinct).toHaveLength(2);
    const [first, bumped] = distinct.map((x) => parseTransaction(x));
    expect(bumped!.nonce).toBe(first!.nonce);
    expect(bumped!.maxFeePerGas! > (first!.maxFeePerGas! * 12n) / 10n).toBe(true);
    expect(r.hash).toBe(keccak256(distinct[1]!));
  });

  it('a transaction given up on is replaced by the next one at the same nonce', async () => {
    let pending = 3;
    const c = chain({ pending: () => pending, latest: () => 3, minedHash: (sent) => (sent.length > 0 && parseTransaction(sent[sent.length - 1]!).maxFeePerGas! > parseGwei('100') ? keccak256(sent[sent.length - 1]!) : null) });
    await expect(
      sendContractTx(c.publicClient, c.wallet, { address: to, abi, functionName: 'poke', args: [] }, { ...fast, timeoutMs: 60_000, now: clock(2_000) }),
    ).rejects.toBeInstanceOf(WaitForTransactionReceiptTimeoutError);
    const stuck = parseTransaction(c.sent[c.sent.length - 1]!);
    expect(stuck.nonce).toBe(3);
    pending = 4; // the stuck copy sits in the pool
    const r = await sendContractTx(c.publicClient, c.wallet, { address: to, abi, functionName: 'poke', args: [] }, { ...fast, now: clock(1) });
    const next = parseTransaction(c.sent[c.sent.length - 1]!);
    expect(next.nonce).toBe(3);
    expect(next.maxFeePerGas! > stuck.maxFeePerGas!).toBe(true);
    expect(r.hash).toBe(keccak256(c.sent[c.sent.length - 1]!));
  });

  it('never uses a nonce below one it saw mined (a lagging backend)', async () => {
    let pending = 7;
    const c = chain({ pending: () => pending, minedHash: (sent) => (sent.length ? keccak256(sent[sent.length - 1]!) : null) });
    await sendContractTx(c.publicClient, c.wallet, { address: to, abi, functionName: 'poke', args: [] }, { ...fast, now: clock(1) });
    pending = 6; // stale answer
    await sendContractTx(c.publicClient, c.wallet, { address: to, abi, functionName: 'poke', args: [] }, { ...fast, now: clock(1) });
    expect(c.sent.map((x) => parseTransaction(x).nonce)).toEqual([7, 8]);
  });
});
