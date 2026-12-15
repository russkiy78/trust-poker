#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Source verification of a deployment (docs/DEPLOYMENT.md A8). Run by scripts/verify-deployment.sh,
// which checks out the record's commit into a temporary worktree and builds it there.
//
//   node contracts/script/net/verify-deployment.mjs --record <file> --src <worktree>/contracts \
//        --rpc-url <url> --chain-id <id> --forge <forge binary> [--check-only true] [--write true] \
//        [--names true --commit <sha> --explorer <url>]
//
// 0. With --names: the record is a nickname registry's (<id>-names.json: chainId, deployer,
//    registry, startBlock, commit). It lists no transaction; the registry's creation is the
//    contract creation by `deployer` at or after `startBlock` whose receipt names `registry`.
// 1. Bytecode: for every transaction of the record, the creation code sent on chain must equal
//    the build's creation code with the recorded libraries linked (a plain CREATE: input =
//    initcode + constructor arguments, receipt address = recorded address; through the CREATE2
//    deployer: input = salt + initcode, address derived from both), and the runtime code at the
//    address must equal the build's (immutables masked; a library must hold its own address).
//    Equal code includes the CBOR metadata hash, which commits to every source file.
// 2. Publishing (not with --check-only): `forge verify-contract` on Sourcify when it lists the
//    chain, and on the explorer through Etherscan API v2 when Etherscan lists the chain and
//    ETHERSCAN_API_KEY is set; then both are asked for each contract's status. Publishing makes
//    the contract sources public.
// 3. With --write: the result goes into the record as `verification`.
// Exits non-zero when any code differs or any contract is left unverified.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SOURCIFY = 'https://sourcify.dev/server';
const ETHERSCAN = 'https://api.etherscan.io/v2';
// Deterministic deployment proxy (github.com/Arachnid/deterministic-deployment-proxy).
const CREATE2_DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
// Blocks after a registry record's startBlock searched for its creation (forge broadcasts right
// after the simulation that read startBlock, so it is found within the first few).
const NAMES_SCAN = 1000;

function fail(msg) {
  console.error(`verify-deployment: ${msg}`);
  process.exit(1);
}

function args() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) fail(`bad argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  for (const k of ['record', 'src', 'rpc-url', 'chain-id', 'forge']) if (!(k in out)) fail(`missing --${k}`);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (hex) => hex.replace(/^0x/, '').toLowerCase();
const keccak = (hex) => crypto.createHash('KECCAK-256').update(Buffer.from(hex, 'hex')).digest('hex');

async function getJson(url, init = {}) {
  // Sourcify asks API clients for a descriptive User-Agent.
  const headers = { 'user-agent': 'trust-poker-verify-deployment', ...(init.headers ?? {}) };
  for (let i = 0; ; i++) {
    const r = await fetch(url, { ...init, headers });
    if ((r.status === 429 || r.status >= 500) && i < 5) {
      await sleep(1000 * 2 ** i);
      continue;
    }
    if (!r.ok && r.status !== 404) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
    return r.json();
  }
}

let rpcId = 0;
async function rpc(url, method, params) {
  const j = await getJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** The forge artifact of `name` in the build (exactly one). */
function artifact(out, name) {
  const dirs = fs.readdirSync(out).filter((d) => fs.existsSync(path.join(out, d, `${name}.json`)));
  if (dirs.length !== 1) fail(`${name}: ${dirs.length} artifacts in ${out}`);
  return JSON.parse(fs.readFileSync(path.join(out, dirs[0], `${name}.json`), 'utf8'));
}

/** `hex` with every link reference replaced by the recorded library address. */
function link(hex, refs, libraries, used) {
  let h = strip(hex);
  for (const [file, libs] of Object.entries(refs ?? {})) {
    for (const [lib, places] of Object.entries(libs)) {
      const addr = libraries[lib];
      if (!addr) fail(`no recorded address for library ${lib}`);
      used.add(`${file}:${lib}:${addr}`);
      for (const { start, length } of places) h = h.slice(0, 2 * start) + strip(addr) + h.slice(2 * (start + length));
    }
  }
  if (h.includes('__$')) fail('unlinked library placeholder left');
  return h;
}

function mask(hex, refs) {
  let h = hex;
  for (const places of Object.values(refs ?? {})) {
    for (const { start, length } of places) h = h.slice(0, 2 * start) + '00'.repeat(length) + h.slice(2 * (start + length));
  }
  return h;
}

/** Compares one recorded transaction with the build; returns its verification plan. */
async function compare(a, rec, t) {
  const art = artifact(path.join(a.src, 'out'), t.contract);
  const target = Object.entries(art.metadata?.settings?.compilationTarget ?? {})[0];
  if (!target) fail(`${t.contract}: no compilation target in the artifact`);
  const used = new Set();
  const initcode = link(art.bytecode.object, art.bytecode.linkReferences, rec.libraries ?? {}, used);
  const [tx, receipt] = await Promise.all([
    rpc(a['rpc-url'], 'eth_getTransactionByHash', [t.hash]),
    rpc(a['rpc-url'], 'eth_getTransactionReceipt', [t.hash]),
  ]);
  if (!tx || !receipt || Number(receipt.status) !== 1) fail(`${t.contract}: transaction ${t.hash} not found or failed`);
  const input = strip(tx.input);
  let creation = false;
  let ctorArgs = '';
  if (tx.to === null) {
    creation = input.startsWith(initcode) && strip(receipt.contractAddress ?? '') === strip(t.address);
    ctorArgs = input.slice(initcode.length);
  } else if (strip(tx.to) === strip(CREATE2_DEPLOYER)) {
    const salt = input.slice(0, 64);
    const rest = input.slice(64);
    const derived = keccak('ff' + strip(CREATE2_DEPLOYER) + salt + keccak(rest)).slice(24);
    creation = rest.startsWith(initcode) && derived === strip(t.address);
    ctorArgs = rest.slice(initcode.length);
  }
  let want = link(art.deployedBytecode.object, art.deployedBytecode.linkReferences, rec.libraries ?? {}, used);
  let got = strip(await rpc(a['rpc-url'], 'eth_getCode', [t.address, 'latest']));
  want = mask(want, art.deployedBytecode.immutableReferences);
  got = mask(got, art.deployedBytecode.immutableReferences);
  // A library's runtime code starts with PUSH20 <its own address>, written by its constructor.
  const library = t.contract in (rec.libraries ?? {});
  if (library) {
    if (want.slice(0, 42) !== '73' + '0'.repeat(40) || got.slice(2, 42) !== strip(t.address)) got = '';
    else got = '73' + '0'.repeat(40) + got.slice(42);
  }
  return {
    contract: t.contract,
    address: t.address,
    target: target.join(':'),
    compiler: art.metadata.compiler.version,
    ctorArgs,
    libraries: [...used].sort(),
    creation: creation ? 'match' : 'differs',
    runtime: got === want ? 'match' : 'differs',
  };
}

/** A nickname registry record in the shape of a deployment record, its creation found on chain. */
async function fromNames(a, n) {
  if (!Number.isInteger(n.startBlock) || !/^0x[0-9a-fA-F]{40}$/.test(n.registry ?? '') || !/^0x[0-9a-fA-F]{40}$/.test(n.deployer ?? '')) {
    fail('the registry record needs startBlock, registry and deployer');
  }
  if (!/^[0-9a-f]{40}$/.test(a.commit ?? '')) fail('--names needs --commit <full sha>');
  const head = Number(await rpc(a['rpc-url'], 'eth_blockNumber', []));
  const last = Math.min(head, n.startBlock + NAMES_SCAN);
  for (let b = n.startBlock; b <= last; b++) {
    const block = await rpc(a['rpc-url'], 'eth_getBlockByNumber', ['0x' + b.toString(16), true]);
    for (const tx of block?.transactions ?? []) {
      if (tx.to !== null || strip(tx.from) !== strip(n.deployer)) continue;
      const r = await rpc(a['rpc-url'], 'eth_getTransactionReceipt', [tx.hash]);
      if (strip(r?.contractAddress ?? '') !== strip(n.registry)) continue;
      console.log(`== NameRegistry ${n.registry} created by ${tx.hash} (block ${b})`);
      return {
        chainId: n.chainId,
        explorer: a.explorer || null,
        libraries: {},
        transactions: [{ contract: 'NameRegistry', address: n.registry, hash: tx.hash }],
        source: { commit: a.commit, dirty: false },
      };
    }
  }
  fail(`no creation of ${n.registry} by ${n.deployer} in blocks ${n.startBlock}..${last}`);
}

/** Which publishers list the chain (asked each run, never assumed). */
async function support(chainId) {
  const chains = await getJson(`${SOURCIFY}/chains`);
  const sourcify = chains.some((c) => Number(c.chainId) === chainId && c.supported);
  const list = await getJson(`${ETHERSCAN}/chainlist`);
  const etherscan = (list.result ?? []).some((c) => Number(c.chainid) === chainId && Number(c.status) === 1);
  return { sourcify, etherscan };
}

/**
 * Runs `forge verify-contract`; the API key reaches forge through the environment only.
 * Libraries: the deployment linked them after compiling, so the deployed metadata has no library
 * addresses. Sourcify links the placeholders itself (an exact match needs them left out); the
 * Etherscan API needs the addresses, which puts them into the compiler settings.
 */
function publish(a, p, verifier) {
  const argv = ['verify-contract', p.address, p.target, '--chain', a['chain-id'], '--verifier', verifier,
    '--compiler-version', p.compiler, '--watch'];
  if (p.ctorArgs) argv.push('--constructor-args', '0x' + p.ctorArgs);
  if (verifier !== 'sourcify') for (const l of p.libraries) argv.push('--libraries', l);
  const r = spawnSync(a.forge, argv, { cwd: a.src, encoding: 'utf8', env: process.env, timeout: 600_000 });
  const key = process.env.ETHERSCAN_API_KEY;
  const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n')
    .map((l) => (key ? l.replaceAll(key, '***') : l).trim())
    .filter((l) => l && !/Skipping verification|^Warning|missing dependencies|^fatal:|Failed to clone/.test(l));
  const why = lines.filter((l) => /Details|Fail|Error|Reason|already verified|successfully verified|Status: `[a-z_]+`/i.test(l));
  console.log(`  ${verifier.padEnd(9)} ${p.contract}: ${r.status === 0 ? 'submitted' : `forge exit ${r.status}`}` +
    `${why.length ? ` — ${why.slice(-2).join(' / ')}` : ''}`);
  return r.status === 0;
}

async function sourcifyStatus(chainId, address) {
  // The bare lookup is served from a cache that lags a new verification by minutes (seen
  // 2026-12-02: `match` while the stored result was already `exact_match`); with `fields` it is not.
  const j = await getJson(`${SOURCIFY}/v2/contract/${chainId}/${address}?fields=compilation`);
  return j.match ?? 'unverified';
}

async function explorerStatus(chainId, address) {
  const key = process.env.ETHERSCAN_API_KEY;
  const q = new URLSearchParams({ chainid: String(chainId), module: 'contract', action: 'getsourcecode', address, apikey: key });
  for (let i = 0; i < 5; i++) {
    const j = await getJson(`${ETHERSCAN}/api?${q}`);
    if (j.status === '1') return j.result?.[0]?.ContractName ? 'verified' : 'unverified';
    await sleep(1000 * 2 ** i); // free tier: a few calls per second
  }
  return 'unknown';
}

async function main() {
  const a = args();
  const chainId = Number(a['chain-id']);
  const raw = JSON.parse(fs.readFileSync(a.record, 'utf8'));
  if (Number(raw.chainId) !== chainId) fail(`record chain id ${raw.chainId} != ${chainId}`);
  const rec = a.names === 'true' ? await fromNames(a, raw) : raw;
  const txs = rec.transactions ?? [];
  if (txs.length === 0) fail('the record lists no transactions');

  console.log(`== bytecode of ${txs.length} contracts against commit ${rec.source.commit}`);
  const plan = [];
  for (const t of txs) plan.push(await compare(a, rec, t));
  for (const p of plan) {
    const args = p.ctorArgs ? `, ${p.ctorArgs.length / 2} B constructor arguments` : '';
    console.log(`  ${p.contract.padEnd(16)} creation ${p.creation}, runtime ${p.runtime}${args}${p.libraries.length ? `, ${p.libraries.length} libraries` : ''}`);
  }
  const bad = plan.filter((p) => p.creation !== 'match' || p.runtime !== 'match');
  if (bad.length) fail(`code differs from commit ${rec.source.commit}: ${bad.map((p) => p.contract).join(', ')}`);
  if (a['check-only'] === 'true') return;

  const can = await support(chainId);
  const hasKey = Boolean(process.env.ETHERSCAN_API_KEY);
  console.log(`== publishing sources: Sourcify ${can.sourcify ? 'lists' : 'does not list'} chain ${chainId}; ` +
    `Etherscan ${can.etherscan ? 'lists' : 'does not list'} it${can.etherscan && !hasKey ? ' (no ETHERSCAN_API_KEY: skipped)' : ''}`);
  const useExplorer = can.etherscan && hasKey;
  if (!can.sourcify && !useExplorer) fail('no publisher available for this chain');
  // Sourcify first: the explorer may then show its sources already (it did for Plasma, 2026-12-02).
  if (can.sourcify) {
    for (const p of plan) {
      if ((await sourcifyStatus(chainId, p.address)) === 'exact_match') console.log(`  sourcify  ${p.contract}: already exact_match`);
      else publish(a, p, 'sourcify');
    }
  }
  if (useExplorer) {
    for (const p of plan) {
      if ((await explorerStatus(chainId, p.address)) === 'verified') console.log(`  explorer  ${p.contract}: already verified`);
      else publish(a, p, 'etherscan');
      await sleep(1000); // the free tier allows a few calls per second
    }
  }

  console.log('== status');
  const results = {};
  let missing = 0;
  for (const p of plan) {
    const r = { bytecode: 'match' };
    if (can.sourcify) r.sourcify = await sourcifyStatus(chainId, p.address);
    if (useExplorer) r.explorer = await explorerStatus(chainId, p.address);
    if (r.sourcify === 'unverified' || (r.explorer && r.explorer !== 'verified')) missing++;
    results[p.contract] = r;
    console.log(`  ${p.contract.padEnd(16)} ${Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }

  if (a.write === 'true') {
    raw.verification = {
      checkedAt: new Date().toISOString(),
      commit: rec.source.commit,
      tool: spawnSync(a.forge, ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0],
      sourcify: can.sourcify ? SOURCIFY : null,
      explorer: useExplorer ? rec.explorer ?? null : null,
      contracts: results,
    };
    fs.writeFileSync(a.record, JSON.stringify(raw, null, 2) + '\n');
    console.log(`== result written to ${a.record} (verification)`);
  }
  if (missing) fail(`${missing} contract(s) not verified everywhere`);
}

main().catch((e) => fail(e.message));
