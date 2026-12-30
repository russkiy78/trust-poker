// SPDX-License-Identifier: MIT OR Apache-2.0
// Network profiles (networks/<id>.json, docs/ARCHITECTURE.md §13): loading, validation, the
// files that belong to a network, and the config.json the client reads (docs/CLIENT.md §1).
// Every script that touches a network goes through this module, so moving the service to
// another chain means adding a profile, deploying there and changing networks/index.json, which
// names the app's two networks: test money (the default) and real money.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NETWORKS_DIR = path.join(ROOT, 'networks');
export const DEPLOYMENTS_DIR = path.join(ROOT, 'contracts', 'deployments');
/** Sources of the core's external libraries: `<Name>Lib.sol` (docs/ARCHITECTURE.md §3; internal libraries are named otherwise). */
export const CORE_LIBRARY_DIR = path.join(ROOT, 'contracts', 'src', 'core');
/** Lobby chat settings shared by every network (docs/CLIENT.md §4.3). */
export const CHAT_FILE = path.join(NETWORKS_DIR, 'shared', 'chat.json');
/** config.json format the client expects (CONFIG_VERSION of app/src/config/config.ts). */
export const CONFIG_VERSION = 3;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const INTEGER = /^\d+$/;

export class ProfileError extends Error {}

/** Validates a parsed profile; throws ProfileError naming the first problem. Returns it unchanged. */
export function validateProfile(p, expectedId) {
  const fail = (m) => {
    throw new ProfileError(`networks/${expectedId ?? p?.id ?? '?'}.json: ${m}`);
  };
  const obj = (v, what) => (v && typeof v === 'object' && !Array.isArray(v) ? v : fail(`${what} must be an object`));
  const str = (v, what, allowEmpty = false) => (typeof v === 'string' && (allowEmpty || v.length > 0) ? v : fail(`${what} must be a string`));
  const int = (v, what, min = 0) => (Number.isInteger(v) && v >= min ? v : fail(`${what} must be an integer >= ${min}`));
  obj(p, 'the profile');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(str(p.id, 'id'))) fail('id must be kebab-case');
  if (expectedId !== undefined && p.id !== expectedId) fail(`id ${p.id} differs from the file name`);
  str(p.name, 'name');
  int(p.chainId, 'chainId', 1);
  if (typeof p.testnet !== 'boolean') fail('testnet must be true or false');
  if (!Array.isArray(p.rpcUrls) || p.rpcUrls.length === 0) fail('rpcUrls must be a non-empty array');
  for (const u of p.rpcUrls) if (!/^https?:\/\//.test(str(u, 'rpcUrls[]'))) fail(`RPC ${u} is not an http(s) URL`);
  if (!('rpcListUrl' in p) || (p.rpcListUrl !== null && !/^https:\/\//.test(str(p.rpcListUrl, 'rpcListUrl')))) fail('rpcListUrl must be an https URL or null');
  str(p.explorerUrl, 'explorerUrl', true);
  const nc = obj(p.nativeCurrency, 'nativeCurrency');
  str(nc.name, 'nativeCurrency.name');
  str(nc.symbol, 'nativeCurrency.symbol');
  int(nc.decimals, 'nativeCurrency.decimals');
  const m = obj(p.money, 'money');
  if (m.token !== null && !ADDRESS.test(str(m.token, 'money.token'))) fail('money.token must be an address or null');
  str(m.symbol, 'money.symbol');
  if (int(m.decimals, 'money.decimals') < 2 || m.decimals > 36) fail('money.decimals must be 2..36 (a chip is 0.01)');
  if (m.permit !== null) {
    const pm = obj(m.permit, 'money.permit');
    str(pm.name, 'money.permit.name');
    str(pm.version, 'money.permit.version');
  }
  if (typeof m.sharesNativeBalance !== 'boolean') fail('money.sharesNativeBalance must be true or false');
  const f = obj(p.fees, 'fees');
  if (!INTEGER.test(str(f.minMaxFeePerGasWei, 'fees.minMaxFeePerGasWei'))) fail('fees.minMaxFeePerGasWei must be an integer string (wei)');
  if (!INTEGER.test(str(f.priorityFeeWei, 'fees.priorityFeeWei'))) fail('fees.priorityFeeWei must be an integer string (wei)');
  const g = obj(p.gasBudget, 'gasBudget');
  for (const k of ['sessionTarget', 'sessionMin', 'ownerReserve']) {
    if (!DECIMAL.test(str(g[k], `gasBudget.${k}`))) fail(`gasBudget.${k} must be a decimal string in ${nc.symbol}`);
  }
  if (Number(g.sessionTarget) < Number(g.sessionMin)) fail('gasBudget.sessionTarget must be at least sessionMin');
  const r = obj(p.rpc, 'rpc');
  int(r.logsBlockRange, 'rpc.logsBlockRange', 1);
  if (!Array.isArray(r.retryCodes) || !r.retryCodes.every(Number.isInteger)) fail('rpc.retryCodes must be an array of integers');
  if (r.requestsPerSecond !== undefined && r.requestsPerSecond !== null && !(typeof r.requestsPerSecond === 'number' && r.requestsPerSecond > 0)) fail('rpc.requestsPerSecond must be a positive number or null');
  if (!('multicall3' in p) || (p.multicall3 !== null && !ADDRESS.test(str(p.multicall3, 'multicall3')))) fail('multicall3 must be an address or null');
  if (!Array.isArray(p.gasUsdFeeds)) fail('gasUsdFeeds must be an array (empty: no dollar price for the gas token)');
  for (const f of p.gasUsdFeeds) {
    obj(f, 'gasUsdFeeds[]');
    if (!/^https:\/\//.test(str(f.url, 'gasUsdFeeds[].url'))) fail('gasUsdFeeds[].url must be https');
    if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(str(f.path, 'gasUsdFeeds[].path'))) fail('gasUsdFeeds[].path must be dot-separated keys');
  }
  if (!Array.isArray(p.faucets)) fail('faucets must be an array');
  for (const x of p.faucets) {
    obj(x, 'faucets[]');
    if (x.asset !== 'gas' && x.asset !== 'money') fail('faucets[].asset must be "gas" or "money"');
    str(x.name, 'faucets[].name');
    if (!/^https:\/\//.test(str(x.url, 'faucets[].url'))) fail('faucets[].url must be https');
  }
  const t = obj(p.tooling, 'tooling');
  str(t.hardfork, 'tooling.hardfork');
  const v = obj(p.verified, 'verified');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str(v.date, 'verified.date'))) fail('verified.date must be YYYY-MM-DD');
  if (!Array.isArray(v.sources) || !Array.isArray(v.notes)) fail('verified.notes and verified.sources must be arrays');
  return p;
}

/** Ids of all profiles in networks/. */
export function networkIds() {
  return fs
    .readdirSync(NETWORKS_DIR)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .map((f) => f.slice(0, -5))
    .sort();
}

/** Loads and validates networks/<id>.json. */
export function loadNetwork(id) {
  const file = path.join(NETWORKS_DIR, `${id}.json`);
  if (!/^[a-z0-9-]+$/.test(id) || !fs.existsSync(file)) {
    throw new ProfileError(`unknown network "${id}" (profiles: ${networkIds().join(', ')})`);
  }
  return validateProfile(JSON.parse(fs.readFileSync(file, 'utf8')), id);
}

const networkIndex = () => JSON.parse(fs.readFileSync(path.join(NETWORKS_DIR, 'index.json'), 'utf8'));

/** The network the app plays on by default, with test money (networks/index.json "beta"). */
export function betaNetworkId() {
  const idx = networkIndex();
  if (typeof idx.beta !== 'string') throw new ProfileError('networks/index.json: "beta" must name a profile');
  return idx.beta;
}

/** The network of the app's real-money mode (networks/index.json "real"), or undefined: the app has test money only. */
export function realNetworkId() {
  const idx = networkIndex();
  if (idx.real === undefined || idx.real === null) return undefined;
  if (typeof idx.real !== 'string') throw new ProfileError('networks/index.json: "real" must name a profile');
  if (loadNetwork(idx.real).testnet) throw new ProfileError(`networks/index.json: "real" names ${idx.real}, a test network`);
  return idx.real;
}

/** Files that belong to a deployment on network `id` (contracts/deployments/). */
export function deploymentFiles(id) {
  return {
    record: path.join(DEPLOYMENTS_DIR, `${id}.json`),
    names: path.join(DEPLOYMENTS_DIR, `${id}-names.json`),
  };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The deployment record of `id`; throws if there is none or it is for another chain. */
export function readDeployment(id, file = deploymentFiles(id).record) {
  const profile = loadNetwork(id);
  if (!fs.existsSync(file)) throw new ProfileError(`no deployment record ${path.relative(ROOT, file)} (deploy with scripts/deploy-network.sh ${id} --yes)`);
  const d = readJson(file);
  if (d.chainId !== profile.chainId) throw new ProfileError(`${path.relative(ROOT, file)}: chain id ${d.chainId}, profile ${id} has ${profile.chainId}`);
  if (!d.token || !ADDRESS.test(d.token)) throw new ProfileError(`${path.relative(ROOT, file)}: no dollar token (deployed before network profiles?)`);
  if (profile.money.token && d.token.toLowerCase() !== profile.money.token.toLowerCase()) {
    throw new ProfileError(`${path.relative(ROOT, file)}: token ${d.token} differs from the profile's ${profile.money.token}`);
  }
  return d;
}

/** The nickname registry record of `id`, or undefined; throws if it is for another chain. */
export function readNames(id) {
  const f = deploymentFiles(id).names;
  if (!fs.existsSync(f)) return undefined;
  const n = readJson(f);
  const chainId = loadNetwork(id).chainId;
  if (n.chainId !== chainId) throw new ProfileError(`${path.relative(ROOT, f)}: chain id ${n.chainId}, profile ${id} has ${chainId}`);
  if (!n.registry || !ADDRESS.test(n.registry)) throw new ProfileError(`${path.relative(ROOT, f)}: no registry address`);
  return n;
}

/** Names of the core's external libraries in these sources (the `libraries` of a deployment record of this core). */
export function coreLibraries(dir = CORE_LIBRARY_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => /^[A-Z][A-Za-z0-9]*Lib\.sol$/.test(f))
    .map((f) => f.slice(0, -4))
    .sort();
}

/**
 * The lobby chat's relays and channel (networks/shared/chat.json), validated: 1–10 distinct
 * `wss://` URLs and channels of [a-z0-9-], at most 64 characters. `real`: the channel of the
 * real-money lobby, which is another one than the test lobby's.
 */
export function readChat({ real = false, file = CHAT_FILE } = {}) {
  const fail = (m) => {
    throw new ProfileError(`${path.relative(ROOT, file)}: ${m}`);
  };
  const c = readJson(file);
  const relays = Array.isArray(c.relays) ? c.relays : fail('relays must be an array');
  if (relays.length < 1 || relays.length > 10) fail('relays must list 1 to 10 URLs');
  for (const r of relays) {
    let u;
    try {
      u = new URL(r);
    } catch {
      fail(`relay ${String(r)} is not a URL`);
    }
    if (u.protocol !== 'wss:') fail(`relay ${r} must use wss://`);
  }
  if (new Set(relays).size !== relays.length) fail('relays must be distinct');
  for (const k of ['channel', 'realChannel']) {
    if (typeof c[k] !== 'string' || !/^[a-z0-9-]{1,64}$/.test(c[k])) fail(`${k} must be 1-64 characters of [a-z0-9-]`);
  }
  if (c.channel === c.realChannel) fail('channel and realChannel must differ');
  return { relays: [...relays], channel: real ? c.realChannel : c.channel };
}

/**
 * The `network` block of config.json (CLIENT §1): everything the client needs to know about the
 * chain. `token` is the deployment's dollar token (authoritative: the bank is bound to it).
 */
export function networkBlock(profile, token) {
  return {
    id: profile.id,
    name: profile.name,
    chainId: profile.chainId,
    testnet: profile.testnet,
    rpcUrls: profile.rpcUrls,
    rpcListUrl: profile.rpcListUrl,
    explorerUrl: profile.explorerUrl,
    nativeCurrency: profile.nativeCurrency,
    money: { ...profile.money, token },
    fees: profile.fees,
    gasBudget: profile.gasBudget,
    rpc: profile.rpc,
    multicall3: profile.multicall3,
    gasUsdFeeds: profile.gasUsdFeeds,
    faucets: profile.faucets,
  };
}

/**
 * One network of config.json (CLIENT §1): `network`, `deployment`, `names`, `chat`. `deployment` must be
 * a record of the core in these sources: `verifiers.sigma`, `verifiers.shuffle`, `tableChat`, and, in a
 * network record (which lists `libraries`), exactly the core's external libraries (`coreLibraries`); a
 * local record of `script/Deploy.s.sol` lists none and comes from these sources.
 */
function networkPart({ profile, deployment, names, chat }) {
  if (deployment.chainId !== profile.chainId) throw new ProfileError(`deployment chain id ${deployment.chainId} differs from ${profile.id} (${profile.chainId})`);
  if (!deployment.verifiers?.sigma || !deployment.verifiers?.shuffle) {
    throw new ProfileError(`deployment of ${profile.id} has no verifiers.sigma / verifiers.shuffle: not the current core`);
  }
  if (!deployment.tableChat) {
    throw new ProfileError(`deployment of ${profile.id} has no tableChat: not the current core`);
  }
  // The library set tells cores apart: a record of another core (an earlier deployment, or sources
  // changed since) would give the client a contract it was not built for.
  if (deployment.libraries !== undefined) {
    const got = Object.keys(deployment.libraries ?? {}).sort().join(', ');
    const want = coreLibraries().join(', ');
    if (got !== want) {
      throw new ProfileError(`deployment of ${profile.id} links ${got || 'no libraries'}, the core in contracts/src links ${want}: a record of another core`);
    }
  }
  return {
    network: networkBlock(profile, deployment.token),
    deployment,
    ...(names ? { names: { registry: names.registry, startBlock: names.startBlock } } : {}),
    ...(chat ? { chat: { relays: chat.relays, channel: chat.channel } } : {}),
  };
}

/**
 * config.json (CLIENT §1): the app's default network, one with test money, at the top level and,
 * if `real` is given, the network of the real-money mode in the block of that name. `profile`,
 * `deployment` (a record of the core in these sources), `names` (the registry record or undefined) and
 * `chat` (the lobby chat's { relays, channel } or undefined: no chat) describe a network, in `real`
 * too; `build`: { commit, version? }.
 */
export function makeConfig({ profile, deployment, names, chat, real, build }) {
  if (real) {
    if (!profile.testnet) throw new ProfileError(`${profile.id} is not a test network: only a test network can be the default beside a real-money one`);
    if (real.profile.testnet) throw new ProfileError(`${real.profile.id} is a test network: it cannot be the real-money one`);
    if (real.profile.chainId === profile.chainId) throw new ProfileError(`${profile.id} and ${real.profile.id} have the same chain id ${profile.chainId}`);
  }
  return {
    version: CONFIG_VERSION,
    ...networkPart({ profile, deployment, names, chat }),
    ...(real ? { real: networkPart(real) } : {}),
    build: { commit: build.commit, ...(build.version ? { version: build.version } : {}) },
  };
}

/** What `networkPart` needs for network `id`: its profile, records and lobby chat (none on a local chain: a dev build must not write into the players' channel). */
function publishedPart(id) {
  const profile = loadNetwork(id);
  return {
    profile,
    deployment: readDeployment(id),
    names: readNames(id),
    chat: profile.chainId === 31337 ? undefined : readChat({ real: !profile.testnet }),
  };
}

/** The real-money network the published app offers: networks/index.json "real" once it has a deployment record; else undefined. */
export function publishedRealNetworkId() {
  const id = realNetworkId();
  return id !== undefined && fs.existsSync(deploymentFiles(id).record) ? id : undefined;
}

/**
 * config.json of the published app: the default network `id` (networks/index.json "beta") and the
 * real-money network `realId` (`publishedRealNetworkId`; null: leave it out), each with its deployment
 * record, its names record if present and its lobby chat, and the build.
 */
export function betaConfig({ id = betaNetworkId(), realId = publishedRealNetworkId(), commit, version }) {
  const part = publishedPart(id);
  if (!part.profile.testnet) throw new ProfileError(`${id} is not a test network: the app's default network has test money (networks/index.json "beta")`);
  return makeConfig({ ...part, real: realId ? publishedPart(realId) : undefined, build: { commit, version } });
}

/** Command-line helper: `node scripts/lib/networks.mjs <command> [id]`. */
function main() {
  const argv = process.argv.slice(2);
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const [cmd, maybeId] = argv;
  const id = maybeId && !maybeId.startsWith('--') ? maybeId : undefined;
  const out = (v) => process.stdout.write(typeof v === 'string' ? `${v}\n` : `${JSON.stringify(v, null, 2)}\n`);
  switch (cmd) {
    case 'beta':
      return out(betaNetworkId());
    case 'real':
      // The real-money network the published app offers; an empty line while it has no deployment record.
      return out(publishedRealNetworkId() ?? '');
    case 'list':
      return out(networkIds().join('\n'));
    case 'check':
      for (const n of id ? [id] : networkIds()) loadNetwork(n);
      if (!id) {
        if (!loadNetwork(betaNetworkId()).testnet) throw new ProfileError('networks/index.json: "beta" must name a test network');
        realNetworkId();
        readChat();
      }
      return out(`ok: ${id ?? networkIds().join(', ')}`);
    case 'json':
      return out(loadNetwork(id ?? betaNetworkId()));
    case 'config':
      // node scripts/lib/networks.mjs config [id] --commit <id> [--version <v>]
      return out(betaConfig({ id: id ?? betaNetworkId(), commit: opt('--commit') ?? '', version: opt('--version') }));
    case 'env': {
      // Shell assignments for scripts (values are validated above, so plain quoting suffices).
      const p = loadNetwork(id ?? betaNetworkId());
      const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
      const vars = {
        NETWORK_ID: p.id,
        NETWORK_NAME: p.name,
        NETWORK_CHAIN_ID: p.chainId,
        NETWORK_TESTNET: p.testnet,
        NETWORK_RPC: p.rpcUrls[0],
        NETWORK_EXPLORER: p.explorerUrl,
        NETWORK_GAS_SYMBOL: p.nativeCurrency.symbol,
        NETWORK_GAS_DECIMALS: p.nativeCurrency.decimals,
        NETWORK_MONEY_TOKEN: p.money.token ?? '',
        NETWORK_MONEY_SYMBOL: p.money.symbol,
        NETWORK_MONEY_SHARES_NATIVE: p.money.sharesNativeBalance,
        NETWORK_MIN_MAX_FEE_WEI: p.fees.minMaxFeePerGasWei,
        NETWORK_PRIORITY_FEE_WEI: p.fees.priorityFeeWei,
        NETWORK_HARDFORK: p.tooling.hardfork,
        NETWORK_FAUCETS: p.faucets.map((f) => `${f.name}: ${f.url}`).join('; '),
        NETWORK_GAS_FAUCETS: p.faucets.filter((f) => f.asset === 'gas').map((f) => `${f.name}: ${f.url}`).join('; ') || 'no faucet listed',
      };
      return out(Object.entries(vars).map(([k, v]) => `${k}=${q(v)}`).join('\n'));
    }
    default:
      process.stderr.write('usage: node scripts/lib/networks.mjs beta | real | list | check [id] | json [id] | env [id] | config [id] --commit <id> [--version <v>]\n');
      process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
