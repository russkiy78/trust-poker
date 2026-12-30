#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Writes a config.json (docs/CLIENT.md §1 schema) for a LOCAL anvil deployment: the anvil network
// profile (networks/anvil.json) with the deployed TestDollar, built by the same makeConfig as the
// published config (scripts/lib/networks.mjs). The deployment record is checked against the chain
// first by client/core/scripts/write-deployment.mjs (code at core and bank, bank.core() == core,
// bank.token(), the core's verifiers). The published config is written by scripts/publish-beta.sh.
//
//   node scripts/write-config.mjs --rpc http://127.0.0.1:8545 --local <contracts>/deployments/local.json \
//        [--names <contracts>/deployments/local-names.json] [--chat <channel>] \
//        [--real <record> --real-rpc <url>] --out .dev/config.json
// --chat turns on the lobby chat with the public relays of networks/shared/chat.json on a channel of
// its own (never the players' channel), for trying the chat with a local chain.
// --real adds a second local chain as the network with real money (docs/CLIENT.md §1.1): the profile of
// networks/index.json "real" with this RPC (a bare local chain: no Multicall3, no
// price feeds), and the record of a deployment of
// contracts/script/DeployNetwork.s.sol on it (scripts/e2e.sh makes one).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNetwork, makeConfig, readChat, realNetworkId } from '../../scripts/lib/networks.mjs';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const rpc = arg('rpc') ?? 'http://127.0.0.1:8545';
const local = arg('local');
const namesRecord = arg('names');
const chatChannel = arg('chat');
const out = arg('out') ?? path.join(APP, '.dev/config.json');
if (!local) {
  console.error('usage: write-config.mjs --rpc <url> --local <deployments/local.json> [--names <file>] [--chat <channel>] [--out <file>]');
  process.exit(2);
}
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-config-')), 'deployment.json');
execFileSync(process.execPath, [path.resolve(APP, '../client/core/scripts/write-deployment.mjs'), '--rpc', rpc, '--chain-id', '31337', '--local', local, '--out', tmp], { stdio: 'inherit' });
const deployment = JSON.parse(fs.readFileSync(local, 'utf8'));
// Nickname registry (CLIENT §4.2): config.names = { registry, startBlock }, checked for code on chain.
let names;
if (namesRecord) {
  const r = JSON.parse(fs.readFileSync(namesRecord, 'utf8'));
  const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [r.registry, 'latest'] }) });
  const code = (await res.json()).result;
  if (!code || code === '0x') throw new Error(`write-config: no code at the nickname registry ${r.registry}`);
  names = { registry: r.registry, startBlock: r.startBlock };
}
/** The commit of the app sources, or "unknown" outside a git checkout (an exported tree). */
function gitCommit() {
  try {
    return execFileSync('git', ['-C', APP, 'rev-parse', '--short=12', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown';
  }
}

const profile = { ...loadNetwork('anvil'), rpcUrls: [rpc] };
let chat;
if (chatChannel !== undefined) {
  const shared = readChat();
  if (chatChannel === shared.channel || !/^[a-z0-9-]{1,64}$/.test(chatChannel)) {
    console.error(`write-config: --chat needs a channel of [a-z0-9-] other than the players' "${shared.channel}"`);
    process.exit(2);
  }
  chat = { relays: shared.relays, channel: chatChannel };
}
let real;
if (arg('real')) {
  const realRpc = arg('real-rpc') ?? '';
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(realRpc)) {
    console.error('write-config: --real needs --real-rpc with the URL of a local node');
    process.exit(2);
  }
  real = { profile: { ...loadNetwork(realNetworkId()), rpcUrls: [realRpc], multicall3: null, gasUsdFeeds: [] }, deployment: JSON.parse(fs.readFileSync(arg('real'), 'utf8')) };
}
const config = makeConfig({ profile, deployment, names, chat, real, build: { commit: gitCommit() + '-dev' } });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(config, null, 2) + '\n');
console.log(`write-config: wrote ${path.relative(process.cwd(), out)} (core ${deployment.core})`);
