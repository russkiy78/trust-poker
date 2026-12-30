// SPDX-License-Identifier: MIT OR Apache-2.0
// config.json (docs/CLIENT.md §1): the network profile (chain, RPC list, gas token, dollar token,
// fee policy, gas budgets, faucets; built from networks/<id>.json by scripts/lib/networks.mjs) and
// the deployment record (core, bank, Σ and shuffle verifiers, the table chat; nothing to download).
// The top level is the default network, with test money; `real`, if present, is the network with real
// money, of the same shape (config/moneyMode.ts picks one per window).
// Loaded at start-up relative to the page (GitHub Pages
// serves the app under a sub-path); the app refuses to run when the file is malformed, the chain ids
// disagree or the bank's token is not the profile's.
import { getAddress, isAddress, type Address } from 'viem';
import { NetworkError, parseNetwork, type NetworkProfile } from '@trust-poker/core';

export interface DeploymentRecord {
  chainId: number;
  core: Address;
  bank: Address;
  /** The dollar token the bank is bound to (must equal network.money.token). */
  token: Address;
  cardTable?: Address;
  deployer?: Address;
  /** The deployment block: no event of the core is older (the lower bound of every log read). */
  startBlock: number;
  eip712Name?: string;
  eip712Version?: string;
  tableId?: number;
  /** `sigma` (key, share, re-encryption and blinding proofs) and `shuffle` (Bayer–Groth). */
  verifiers: { sigma: Address; shuffle: Address };
  /** The table chat contract (CLIENT §4.4), deployed right after the core. */
  tableChat: Address;
  [k: string]: unknown;
}

/** config.json format (scripts/lib/networks.mjs CONFIG_VERSION). */
export const CONFIG_VERSION = 3;

export interface AppConfig {
  version: typeof CONFIG_VERSION;
  /** The network profile (docs/ARCHITECTURE.md §13); registered with core's registerNetwork at start-up. */
  network: NetworkProfile;
  deployment: DeploymentRecord;
  /** Nickname registry (CLIENT §4.2); absent: players are shown by short address. */
  names?: { registry: Address; startBlock: number };
  /** Lobby chat (CLIENT §4.3): public Nostr relays and the channel tag; absent: no chat. */
  chat?: { relays: string[]; channel: string };
  build?: { commit?: string; version?: string };
  /** The network with real money (CLIENT §1.1), with this file's build; absent: the app has test money only. */
  real?: AppConfig;
}

export class ConfigError extends Error {}

/** EIP-712 domain the core contract uses (PROTOCOL §1): signatures in another domain would be invalid. */
export const EIP712_NAME = 'TrustPoker';
export const EIP712_VERSION = '1';

const fail = (msg: string): never => {
  throw new ConfigError(`config.json: ${msg}`);
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown, what: string, min = 0): number => (Number.isInteger(v) && (v as number) >= min ? (v as number) : fail(`${what} must be an integer ≥ ${min}`));
const addr = (v: unknown, what: string): Address => (typeof v === 'string' && isAddress(v, { strict: false }) ? getAddress(v) : fail(`${what} must be an address`));

/** Validates a parsed config.json. Throws ConfigError with the first problem found. */
export function parseConfig(json: unknown): AppConfig {
  if (!isObj(json)) return fail('not a JSON object');
  if (json.version !== CONFIG_VERSION) fail(`unsupported version ${String(json.version)} (expected ${CONFIG_VERSION}; this app needs a config.json with a network profile)`);
  const cfg: AppConfig = {
    ...parsePart(json),
    ...(isObj(json.build) ? { build: { commit: typeof json.build.commit === 'string' ? json.build.commit : '', version: typeof json.build.version === 'string' ? json.build.version : '' } } : {}),
  };
  if (json.real === undefined) return cfg;
  let real: AppConfig;
  try {
    real = { ...parsePart(isObj(json.real) ? json.real : fail('must be an object { network, deployment }')), ...(cfg.build ? { build: cfg.build } : {}) };
  } catch (e) {
    if (e instanceof ConfigError) throw new ConfigError(e.message.replace('config.json: ', 'config.json: real: '));
    throw e;
  }
  // The two are told apart by these flags everywhere: a mix-up must never start.
  if (!cfg.network.testnet) fail('network.testnet must be true: the default network has test money');
  if (real.network.testnet) fail('real: network.testnet must be false');
  if (real.network.chainId === cfg.network.chainId) fail(`real: the same chain id ${cfg.network.chainId} as the default network`);
  return { ...cfg, real };
}

/** One network of config.json: the top level or the `real` block. */
function parsePart(json: Record<string, unknown>): AppConfig {
  let network: NetworkProfile;
  try {
    network = parseNetwork(json.network, 'network');
  } catch (e) {
    if (e instanceof NetworkError) fail(e.message);
    throw e;
  }
  const chainId = network.chainId;
  const d = isObj(json.deployment) ? json.deployment : fail('deployment missing');
  const dChain = int(d.chainId, 'deployment.chainId', 1);
  if (dChain !== chainId) fail(`deployment.chainId ${dChain} differs from network.chainId ${chainId}`);
  const v = isObj(d.verifiers) ? d.verifiers : fail('deployment.verifiers missing');
  const verifiers = { sigma: addr(v.sigma, 'deployment.verifiers.sigma'), shuffle: addr(v.shuffle, 'deployment.verifiers.shuffle') };
  if (d.eip712Name !== undefined && d.eip712Name !== EIP712_NAME) fail(`deployment.eip712Name ${String(d.eip712Name)} is not ${EIP712_NAME}`);
  if (d.eip712Version !== undefined && d.eip712Version !== EIP712_VERSION) fail(`deployment.eip712Version ${String(d.eip712Version)} is not ${EIP712_VERSION}`);
  // The table chat is part of the deployment this app plays on (CLIENT §4.4).
  if (d.tableChat === undefined) fail('deployment.tableChat missing: this app needs a deployment with the table chat');
  const tableChat = addr(d.tableChat, 'deployment.tableChat');
  const token = addr(d.token, 'deployment.token');
  if (token !== network.money.token) fail(`deployment.token ${token} differs from network.money.token ${network.money.token}`);
  const deployment: DeploymentRecord = {
    ...d,
    chainId: dChain,
    core: addr(d.core, 'deployment.core'),
    bank: addr(d.bank, 'deployment.bank'),
    token,
    startBlock: int(d.startBlock ?? 0, 'deployment.startBlock'),
    verifiers,
    tableChat,
  };
  return {
    version: CONFIG_VERSION,
    network,
    deployment,
    ...(json.names === undefined ? {} : { names: parseNames(json.names) }),
    ...(json.chat === undefined ? {} : { chat: parseChat(json.chat) }),
  };
}

function parseNames(v: unknown): NonNullable<AppConfig['names']> {
  const n = isObj(v) ? v : fail('names must be an object { registry, startBlock }');
  return { registry: addr(n.registry, 'names.registry'), startBlock: int(n.startBlock ?? 0, 'names.startBlock') };
}

function parseChat(v: unknown): NonNullable<AppConfig['chat']> {
  const c = isObj(v) ? v : fail('chat must be an object { relays, channel }');
  const relays = Array.isArray(c.relays) && c.relays.length >= 1 && c.relays.length <= 10 ? c.relays : fail('chat.relays must list 1 to 10 URLs');
  for (const r of relays) {
    let u: URL | null = null;
    try {
      u = typeof r === 'string' ? new URL(r) : null;
    } catch {
      u = null;
    }
    if (!u || u.protocol !== 'wss:') fail(`chat.relays: ${String(r)} is not a wss:// URL`);
  }
  const channel = typeof c.channel === 'string' && /^[a-z0-9-]{1,64}$/.test(c.channel) ? c.channel : fail('chat.channel must be 1-64 characters of [a-z0-9-]');
  return { relays: [...new Set(relays as string[])], channel };
}

/** Fetches `config.json` next to the page (relative URL). */
export async function loadConfig(url = 'config.json'): Promise<AppConfig> {
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store' });
  } catch (e) {
    throw new ConfigError(`cannot load ${url}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new ConfigError(`cannot load ${url}: HTTP ${res.status}`);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new ConfigError(`${url} is not valid JSON`);
  }
  return parseConfig(json);
}

/** Local development chain (anvil): enables the dev faucet. */
export const isLocalDevChain = (cfg: AppConfig): boolean => cfg.network.chainId === 31337;
