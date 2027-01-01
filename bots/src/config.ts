// SPDX-License-Identifier: MIT OR Apache-2.0
// Network, deployment and identity configuration of the bots.
//
// Keys: bot owners come only from the env files under ~/.config/trust-poker (or anvil's public dev
// keys on a local chain). A key is read into process memory and never printed, logged, passed on a
// command line or written anywhere. Identities are named `<file>:<VAR>`, where `<file>` is an env
// file of the network (`plasma-testnet:PLAYER1` = PLAYER1 of ~/.config/trust-poker/plasma-testnet.env),
// and only that name, the label and the address appear in logs. The network itself is a profile of
// networks/ (docs/ARCHITECTURE.md §13).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ANVIL_CHAIN_ID, ANVIL_KEYS, parseNetwork, type NetworkProfile } from '@trust-poker/core';

export const BOTS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(BOTS_ROOT, '..');

const ENV_DIR = process.env.TRUST_POKER_ENV_DIR ?? path.join(os.homedir(), '.config/trust-poker');

const networkIndex = (): { beta: string; real: string } => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'networks/index.json'), 'utf8')) as { beta: string; real: string };

/** The network the published beta runs on (networks/index.json). */
export function betaNetworkId(): string {
  return networkIndex().beta;
}

const recordFile = (id: string): string => path.join(REPO_ROOT, 'contracts/deployments', `${id}.json`);

/** The app's networks (networks/index.json): test money, then real money once the contracts are deployed there. */
export function appNetworkIds(): string[] {
  const { beta, real } = networkIndex();
  return fs.existsSync(recordFile(real)) ? [beta, real] : [beta];
}

/**
 * Default bot roster of network `id`: PLAYER1 and PLAYER2 of ~/.config/trust-poker/<id>.env and,
 * if it exists, PLAYER1..3 of <id>-lobby.env.
 */
export function defaultRoster(id: string): string[] {
  const out = [`${id}:PLAYER1`, `${id}:PLAYER2`];
  if (fs.existsSync(path.join(ENV_DIR, `${id}-lobby.env`))) out.push(`${id}-lobby:PLAYER1`, `${id}-lobby:PLAYER2`, `${id}-lobby:PLAYER3`);
  return out;
}

export interface Deployment {
  chainId: number;
  core: Address;
  bank: Address;
  /** The dollar token the bank is bound to. */
  token: Address;
  startBlock: bigint;
  /**
   * The core's proof verifiers (PROTOCOL §2: Σ-protocols, Bayer–Groth shuffle), checked
   * against the core's sigmaVerifier() / shuffleVerifier() before the bots play; null when the
   * record does not name them (a local deployment.json checked by write-deployment.mjs).
   */
  verifiers: { sigma: Address; shuffle: Address } | null;
  explorer: string | null;
  /** Where it came from (for messages). */
  file: string;
}

export interface NetworkConfig {
  /** The profile id (networks/<id>.json), 'anvil' for the local chain. */
  id: string;
  /** The local anvil (dev keys, time travel); otherwise a network of networks/. */
  local: boolean;
  /** Fees, gas budgets, the dollar token, faucets (registered with core's registerNetwork). */
  profile: NetworkProfile;
  deployment: Deployment;
  rpcUrls: string[];
}

/** Parses KEY=VALUE lines (optional `export`, quotes and trailing comments). */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*['"]?([^'"\s#]*)['"]?/.exec(line);
    if (m) out.set(m[1]!, m[2]!);
  }
  return out;
}

/**
 * The operator's own addresses: every `<NAME>_ADDRESS` of the env files under ~/.config/trust-poker
 * (deployer, test players), lower-case. Only those lines are used; keys are not read.
 */
export function ownAddresses(dir: string = ENV_DIR): string[] {
  if (!fs.existsSync(dir)) return [];
  const out = new Set<string>();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.env'))) {
    for (const [k, v] of parseEnvFile(fs.readFileSync(path.join(dir, f), 'utf8'))) {
      if (k.endsWith('_ADDRESS') && /^0x[0-9a-fA-F]{40}$/.test(v)) out.add(v.toLowerCase());
    }
  }
  return [...out];
}

function readEnv(name: string): Map<string, string> {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`bad key file name '${name}'`);
  const file = path.join(ENV_DIR, `${name}.env`);
  if (!fs.existsSync(file)) throw new Error(`${file} not found`);
  return parseEnvFile(fs.readFileSync(file, 'utf8'));
}

export interface OwnerKey {
  /** `plasma-testnet:PLAYER1`, `plasma-testnet-lobby:PLAYER2`, `anvil:5`. */
  id: string;
  address: Address;
  /** Private key: kept in memory only. */
  readonly key: Hex;
}

/**
 * Loads one identity for network `net` (a profile id, or 'anvil'). The key value is validated but
 * never echoed in errors. A testnet identity must come from an env file of that network
 * (`<net>.env`, `<net>-<suffix>.env`).
 */
export function loadOwnerKey(id: string, net: string): OwnerKey {
  const [file, name] = id.split(':');
  if (!file || !name) throw new Error(`bad identity '${id}' (expected <file>:<PLAYERn>, e.g. ${net}:PLAYER1)`);
  if (file === 'anvil') {
    if (net !== 'anvil') throw new Error(`${id}: anvil dev keys only on a local chain`);
    const k = ANVIL_KEYS[Number(name) - 1];
    if (!k) throw new Error(`${id}: no such anvil account (1..${ANVIL_KEYS.length})`);
    return { id, address: k.address, key: k.privateKey };
  }
  if (net === 'anvil') throw new Error(`${id}: testnet keys are not used on a local chain`);
  if (file !== net && !file.startsWith(`${net}-`)) throw new Error(`${id}: ${file}.env is not a key file of ${net}`);
  if (!/^PLAYER\d+$/.test(name)) throw new Error(`${id}: only PLAYERn identities can be bots`);
  if (`${file}:${name}` === `${net}:PLAYER3`) throw new Error(`${id} is kept for playing by hand and never used as a bot`);
  const env = readEnv(file);
  const raw = env.get(`${name}_PRIVATE_KEY`) ?? '';
  const key = (raw.startsWith('0x') ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${id}: ${name}_PRIVATE_KEY missing or malformed in ${file}.env`);
  const address = privateKeyToAccount(key).address;
  const listed = env.get(`${name}_ADDRESS`);
  if (listed && getAddress(listed) !== address) throw new Error(`${id}: ${name}_ADDRESS does not match its key`);
  return { id, address, key };
}

/** The fields of a committed deployment record (contracts/deployments/<id>.json) that the bots read. */
export interface DeploymentRecord {
  chainId: number;
  core: Address;
  bank: Address;
  token?: Address;
  startBlock: number;
  verifiers?: { sigma?: Address; shuffle?: Address };
  /** The core's linked libraries by name. */
  libraries?: Record<string, Address>;
  explorer?: string;
}

/**
 * The linked library that marks the core these bots play: RedealLib makes a new deck after a
 * community failure (PROTOCOL §9). A record without it is of an older core, whose `join`, hand
 * states and views differ from the ones the client core reads.
 */
export const CORE_LIBRARY = 'RedealLib';

/**
 * Refuses a deployment record that is not of the core these bots play: it must name the dollar
 * token, both proof verifiers (PROTOCOL §2) and, among the core's linked libraries, CORE_LIBRARY.
 */
export function checkDeploymentRecord(
  d: DeploymentRecord,
  file: string,
): asserts d is DeploymentRecord & { token: Address; verifiers: { sigma: Address; shuffle: Address } } {
  if (!d.token) throw new Error(`${file}: no dollar token`);
  if (!d.verifiers?.sigma || !d.verifiers.shuffle) throw new Error(`${file}: no verifiers.sigma / verifiers.shuffle`);
  if (!d.libraries?.[CORE_LIBRARY]) throw new Error(`${file}: no ${CORE_LIBRARY} among the core's libraries: an older core than these bots play`);
}

function rawProfile(id: string): { testnet: boolean; money: Record<string, unknown> } {
  const file = path.join(REPO_ROOT, 'networks', `${id}.json`);
  if (!/^[a-z0-9-]+$/.test(id) || !fs.existsSync(file)) throw new Error(`unknown network '${id}' (networks/<id>.json)`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { testnet: boolean; money: Record<string, unknown> };
}

/** A test network of networks/ for the bots to play on; a network with real money is refused. */
export function testnetNetwork(id: string, rpcOverride?: string[]): NetworkConfig {
  if (!rawProfile(id).testnet) throw new Error(`${id} is not a test network: the bots play on test networks only`);
  return readableNetwork(id, rpcOverride);
}

/**
 * Any network of networks/, real money included, for reading only (`activity`): its profile, the
 * committed deployment record (contracts/deployments/<id>.json) and the profile's RPC list (or
 * `rpcOverride`). The bots play on testnetNetwork or localNetwork; the engine refuses others.
 */
export function readableNetwork(id: string, rpcOverride?: string[]): NetworkConfig {
  const raw = rawProfile(id);
  const file = recordFile(id);
  if (!fs.existsSync(file)) throw new Error(`${file} not found: no deployment on ${id} yet`);
  const d = JSON.parse(fs.readFileSync(file, 'utf8')) as DeploymentRecord;
  checkDeploymentRecord(d, file);
  const profile = parseNetwork({ ...raw, money: { ...raw.money, token: d.token } }, `networks/${id}.json`);
  if (d.chainId !== profile.chainId) throw new Error(`${file}: chain ${d.chainId}, expected ${profile.chainId}`);
  return {
    id,
    local: false,
    profile,
    deployment: {
      chainId: d.chainId,
      core: getAddress(d.core),
      bank: getAddress(d.bank),
      token: getAddress(d.token),
      startBlock: BigInt(d.startBlock),
      verifiers: { sigma: getAddress(d.verifiers.sigma), shuffle: getAddress(d.verifiers.shuffle) },
      explorer: (d.explorer || profile.explorerUrl).replace(/\/$/, '') || null,
      file,
    },
    rpcUrls: rpcOverride?.length ? rpcOverride : [...profile.rpcUrls],
  };
}

/** Local anvil: a deployment.json written by client/core/scripts/write-deployment.mjs (with its network profile). */
export function localNetwork(file: string): NetworkConfig {
  const d = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    status: string;
    chainId: number;
    rpcUrl: string;
    core?: Address;
    bank?: Address;
    token?: Address;
    network?: unknown;
    deployBlock?: number;
    contracts?: { sigma?: Address; shuffle?: Address };
  };
  if (d.status !== 'deployed' || !d.core || !d.bank || !d.token) throw new Error(`${file}: no deployed core`);
  if (d.chainId !== ANVIL_CHAIN_ID) throw new Error(`${file}: chain ${d.chainId}; local mode is for anvil (${ANVIL_CHAIN_ID}) only`);
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(d.rpcUrl)) throw new Error(`${file}: refusing non-local RPC ${d.rpcUrl}`);
  return {
    id: 'anvil',
    local: true,
    profile: parseNetwork(d.network, `${file} network`),
    deployment: {
      chainId: d.chainId,
      core: getAddress(d.core),
      bank: getAddress(d.bank),
      token: getAddress(d.token),
      startBlock: BigInt(d.deployBlock ?? 0),
      verifiers: d.contracts?.sigma && d.contracts.shuffle ? { sigma: getAddress(d.contracts.sigma), shuffle: getAddress(d.contracts.shuffle) } : null,
      explorer: null,
      file,
    },
    rpcUrls: [d.rpcUrl],
  };
}

/** Label of an RPC URL for logs (host only: a custom URL may carry an API key in its path). */
export function rpcLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'rpc';
  }
}
