// SPDX-License-Identifier: MIT OR Apache-2.0
// Network profiles (docs/ARCHITECTURE.md §13): every profile in networks/ parses as a config.json
// `network` block, and the policies derived from it are what the protocol needs.
import { parseGwei, parseUnits } from 'viem';
import { describe, expect, it } from 'vitest';
import { chainOf, LARGEST_TX_GAS, logsBlockRange, NetworkError, ownerGasReserve, parseNetwork, registerNetwork, retryCodesFor, sessionGasBudget, clearNetworks } from './network';
import { repoNetwork, repoNetworkIds, syntheticNetwork, SYNTHETIC_CHAIN_ID } from '../test/networks';

describe('network profiles', () => {
  it('every profile in networks/ parses', () => {
    const ids = repoNetworkIds();
    expect(ids).toEqual(expect.arrayContaining(['anvil', 'plasma-testnet']));
    for (const id of ids) {
      const p = repoNetwork(id);
      expect(p.id).toBe(id);
      expect(p.money.decimals).toBeGreaterThanOrEqual(2);
      expect(p.gasBudget.sessionTarget).toBeGreaterThanOrEqual(p.gasBudget.sessionMin);
    }
  });

  it('Plasma testnet: XPL gas, Circle USDC as money, no fee floor', () => {
    const p = repoNetwork('plasma-testnet');
    expect(p.chainId).toBe(9746);
    expect(p.nativeCurrency.symbol).toBe('XPL');
    expect(p.money).toMatchObject({ token: '0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D', symbol: 'USDC', decimals: 6, permit: { name: 'USDC', version: '2' }, sharesNativeBalance: false });
    expect(p.fees).toEqual({ minMaxFeePerGas: 0n, priorityFee: 10_000_000n });
    const chain = chainOf(p);
    expect(chain.nativeCurrency.symbol).toBe('XPL');
    expect(chain.blockExplorers?.default.url).toBe('https://testnet.plasmascan.to');
    expect(chain.contracts?.multicall3?.address).toBe('0xcA11bde05977b3631167028862bE2a173976CA11');
    expect(chainOf(repoNetwork('anvil')).contracts?.multicall3).toBeUndefined();
    // Dollar price of XPL for display: keyless public APIs, tried in order (Coinbase first).
    expect(p.gasUsdFeeds.map((f) => new URL(f.url).hostname)).toEqual(['api.coinbase.com', 'api.coingecko.com', 'api.kraken.com']);
    expect(repoNetwork('anvil').gasUsdFeeds).toEqual([]);
  });

  it('a chain whose gas token is the dollar token: one balance, a fee floor, retry codes', () => {
    const plasma = repoNetwork('plasma-testnet');
    const p = parseNetwork({
      ...plasma,
      id: 'synthetic-testnet',
      chainId: SYNTHETIC_CHAIN_ID,
      money: { ...plasma.money, sharesNativeBalance: true },
      fees: { minMaxFeePerGasWei: '20000000000', priorityFeeWei: '1000000000' },
      gasBudget: { sessionTarget: '0.5', sessionMin: '0.2', ownerReserve: '1' },
      rpc: { logsBlockRange: 9999, retryCodes: [-32014], requestsPerSecond: 3 },
    });
    expect(p.money.sharesNativeBalance).toBe(true);
    expect(p.fees).toEqual({ minMaxFeePerGas: parseGwei('20'), priorityFee: parseGwei('1') });
    expect(p.rpc).toEqual({ logsBlockRange: 9999, retryCodes: [-32014], requestsPerSecond: 3 });
    expect(plasma.money.sharesNativeBalance).toBe(false);
  });

  it('registration drives RPC limits and retries', () => {
    clearNetworks();
    expect(logsBlockRange(9746)).toBe(9999n);
    expect(retryCodesFor(SYNTHETIC_CHAIN_ID)).toBeUndefined();
    registerNetwork(syntheticNetwork({ rpc: { logsBlockRange: 500, retryCodes: [-32014], requestsPerSecond: 3 } }));
    expect(retryCodesFor(SYNTHETIC_CHAIN_ID)).toEqual([-32014]);
    expect(logsBlockRange(SYNTHETIC_CHAIN_ID)).toBe(500n);
    clearNetworks();
  });

  it('session budget: the profile amounts, raised when the largest transaction needs more', () => {
    const plasma = repoNetwork('plasma-testnet');
    const cheap = sessionGasBudget(plasma, 10_000_014n);
    expect(cheap).toEqual({ min: parseUnits('0.0005', 18), target: parseUnits('0.003', 18) });
    const spike = sessionGasBudget(plasma, parseGwei('1000'));
    expect(spike.min).toBe((LARGEST_TX_GAS * parseGwei('1000') * 12n) / 10n);
    expect(spike.target).toBe(2n * spike.min);
    const floor = syntheticNetwork();
    expect(sessionGasBudget(floor, parseGwei('20'))).toEqual({ min: (LARGEST_TX_GAS * parseGwei('20') * 12n) / 10n, target: parseUnits('0.5', 18) });
    expect(ownerGasReserve(floor, parseGwei('20'))).toBe(parseUnits('1', 18));
  });

  it('rejects malformed blocks with the field named', () => {
    const good = repoNetwork('plasma-testnet');
    const raw = { ...good, money: { ...good.money }, fees: { minMaxFeePerGas: '0', priorityFee: '1' }, gasBudget: { sessionTarget: '0.01', sessionMin: '0.001', ownerReserve: '0.01' } };
    expect(() => parseNetwork({ ...raw, money: { ...raw.money, token: 'nope' } })).toThrow(/money.token/);
    expect(() => parseNetwork({ ...raw, money: { ...raw.money, decimals: 1 } })).toThrow(NetworkError);
    expect(() => parseNetwork({ ...raw, rpcUrls: [] })).toThrow(/rpcUrls/);
    // rpc.requestsPerSecond: the profile's sustained request rate for one client (bots), optional.
    expect(good.rpc.requestsPerSecond).toBe(10);
    expect(parseNetwork({ ...raw, rpc: { logsBlockRange: 100, retryCodes: [], requestsPerSecond: 3 } }).rpc.requestsPerSecond).toBe(3);
    expect(parseNetwork({ ...raw, rpc: { logsBlockRange: 100, retryCodes: [] } }).rpc.requestsPerSecond).toBeNull();
    expect(() => parseNetwork({ ...raw, rpc: { logsBlockRange: 100, retryCodes: [], requestsPerSecond: 0 } })).toThrow(/rpc.requestsPerSecond/);
    expect(() => parseNetwork({ ...raw, rpc: { logsBlockRange: 100, retryCodes: [], requestsPerSecond: '8' } })).toThrow(/rpc.requestsPerSecond/);
    expect(() => parseNetwork({ ...raw, gasBudget: { ...raw.gasBudget, sessionTarget: '0.0001' } })).toThrow(/sessionTarget/);
    expect(() => parseNetwork({ ...raw, faucets: [{ asset: 'gas', name: 'x', url: 'http://x' }] })).toThrow(/https/);
  });
});
