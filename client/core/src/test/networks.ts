// SPDX-License-Identifier: MIT OR Apache-2.0
// The repository's network profiles (networks/<id>.json) as the client sees them, for tests, and a
// synthetic profile for policies no committed profile has.
import fs from 'node:fs';
import path from 'node:path';
import { parseGwei, parseUnits } from 'viem';
import { parseNetwork, type NetworkProfile } from '../chain/network';
import { REPO_ROOT } from './fixtures';

/** networks/<id>.json parsed like config.json's `network` block (anvil's token: a placeholder). */
export function repoNetwork(id: string): NetworkProfile {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'networks', `${id}.json`), 'utf8')) as { money: { token: string | null } };
  return parseNetwork({ ...raw, money: { ...raw.money, token: raw.money.token ?? '0x00000000000000000000000000000000000000d0' } }, `networks/${id}.json`);
}

/** Ids of all profiles in networks/. */
export const repoNetworkIds = (): string[] =>
  fs
    .readdirSync(path.join(REPO_ROOT, 'networks'))
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .map((f) => f.slice(0, -5));

/** Chain id of `syntheticNetwork` (no network of networks/ uses it). */
export const SYNTHETIC_CHAIN_ID = 424_242;

/**
 * A test profile: plasma-testnet with its own id and chain id, a chain whose gas token is the dollar
 * token (`money.sharesNativeBalance`, 18 decimals natively), a fee floor of 20 gwei with a 1 gwei
 * tip, -32014 as the retry code and 3 requests per second. `over` replaces any field.
 */
export function syntheticNetwork(over: Partial<NetworkProfile> = {}): NetworkProfile {
  const base = repoNetwork('plasma-testnet');
  return {
    ...base,
    id: 'synthetic-testnet',
    name: 'Synthetic Testnet',
    chainId: SYNTHETIC_CHAIN_ID,
    rpcUrls: ['https://rpc.synthetic.invalid'],
    rpcListUrl: null,
    explorerUrl: '',
    nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
    money: { ...base.money, sharesNativeBalance: true },
    fees: { minMaxFeePerGas: parseGwei('20'), priorityFee: parseGwei('1') },
    gasBudget: { sessionTarget: parseUnits('0.5', 18), sessionMin: parseUnits('0.2', 18), ownerReserve: parseUnits('1', 18) },
    rpc: { logsBlockRange: 9999, retryCodes: [-32014], requestsPerSecond: 3 },
    gasUsdFeeds: [],
    faucets: [],
    ...over,
  };
}
