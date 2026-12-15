#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Writes the deployment file of a client (web/public/deployment.json for the test UI).
//
//   node scripts/write-deployment.mjs --rpc <url> --chain-id 31337 --local <contracts/deployments/local.json> [--out <file>]
//   node scripts/write-deployment.mjs --rpc <url> --chain-id 31337 --missing "<reason>" [--out <file>]
//
// --local reads the file written by contracts/script/Deploy.s.sol and checks it against the
// chain before trusting it: code at core and bank, bank.core() == core, bank.token(), and the
// core's verifiers are the recorded ones (SigmaVerifier, ShuffleVerifier).
// Local chains only (RPC on 127.0.0.1 / localhost).
import fs from 'node:fs';
import { loadNetwork, networkBlock } from '../../../scripts/lib/networks.mjs';
import path from 'node:path';
import { createPublicClient, getAddress, http, parseAbi } from 'viem';


function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function fail(msg) {
  console.error(`write-deployment: ${msg}`);
  process.exit(1);
}

const outArg = arg('out');
if (!outArg) fail('pass --out <file> (e.g. web/public/deployment.json)');
const out = path.resolve(outArg);
const rpcUrl = arg('rpc') ?? 'http://127.0.0.1:8545';
const chainId = Number(arg('chain-id') ?? 31337);
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(rpcUrl)) fail(`refusing non-local RPC ${rpcUrl}`);

const client = createPublicClient({ transport: http(rpcUrl) });
const remoteChainId = await client.getChainId().catch((e) => fail(`RPC ${rpcUrl}: ${e.shortMessage ?? e.message}`));
if (remoteChainId !== chainId) fail(`RPC chain id ${remoteChainId} != expected ${chainId}`);

const base = { chainId, rpcUrl, writtenAt: new Date().toISOString() };
let result;

const missing = arg('missing');
const local = arg('local');
if (missing !== undefined) {
  result = { ...base, status: 'no-contracts', message: missing };
} else if (local) {
  if (!fs.existsSync(local)) fail(`${local} not found (Deploy.s.sol writes it)`);
  const d = JSON.parse(fs.readFileSync(local, 'utf8'));
  if (Number(d.chainId) !== chainId) fail(`${local} is for chain ${d.chainId}, not ${chainId}`);
  const core = getAddress(d.core);
  const bank = getAddress(d.bank);
  for (const [name, addr] of [['core', core], ['bank', bank]]) {
    const code = await client.getCode({ address: addr });
    if (!code || code === '0x') fail(`${name} ${addr} has no code on ${rpcUrl} (stale ${local}?)`);
  }
  const bankCore = await client.readContract({ address: bank, abi: parseAbi(['function core() view returns (address)']), functionName: 'core' });
  if (getAddress(bankCore) !== core) fail(`bank.core() = ${bankCore}, expected ${core}`);
  const token = getAddress(d.token);
  const bankToken = await client.readContract({ address: bank, abi: parseAbi(['function token() view returns (address)']), functionName: 'token' });
  if (getAddress(bankToken) !== token) fail(`bank.token() = ${bankToken}, expected ${token}`);
  for (const [fn, key] of [['sigmaVerifier', 'sigma'], ['shuffleVerifier', 'shuffle']]) {
    const want = d.verifiers?.[key];
    if (!want) fail(`${local} names no ${key} verifier`);
    const got = await client.readContract({ address: core, abi: parseAbi([`function ${fn}() view returns (address)`]), functionName: fn });
    if (getAddress(got) !== getAddress(want)) fail(`core.${fn}() = ${got}, ${local} says ${want}`);
  }
  result = {
    ...base,
    status: 'deployed',
    core,
    bank,
    token,
    // The local network profile (networks/anvil.json) with the deployed TestDollar.
    network: { ...networkBlock(loadNetwork('anvil'), token), rpcUrls: [rpcUrl] },
    deployBlock: Number(d.startBlock ?? 0),
    ...(Number(d.tableId ?? 0) > 0 ? { defaultTableId: Number(d.tableId) } : {}),
    eip712: { name: d.eip712Name, version: d.eip712Version },
    contracts: { core, bank, token, cardTable: d.cardTable, deployer: d.deployer, ...(d.verifiers ?? {}) },
  };
  console.log(`write-deployment: core ${core}, bank ${bank}, verifiers checked on chain`);
} else {
  fail('pass --local <deployments/local.json> or --missing <reason>');
}

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
console.log(`write-deployment: wrote ${path.relative(process.cwd(), out)} (${result.status})`);
