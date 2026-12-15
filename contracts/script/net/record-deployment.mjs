#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Builds a deployment record (contracts/deployments/<network>.json, docs/DEPLOYMENT.md)
// from forge's broadcast log of script/DeployNetwork.s.sol.
//
//   node contracts/script/net/record-deployment.mjs --broadcast <run-latest.json> --out <file> \
//        --network-id plasma-testnet --network "Plasma Testnet" --rpc-url <url> --explorer <url> \
//        --gas-symbol XPL --gas-decimals 18 --commit <sha> --dirty false --tool "<forge --version>"
//
// The record keeps the keys of deployments/local.json (core, bank, treasury, token,
// cardTable, tableChat, verifiers {sigma, shuffle}, chainId, deployer, startBlock, tableId, eip712*)
// so clients read both the same way, and adds the libraries, every transaction (hash,
// block, gas, price), totals and the source commit. Addresses come from the
// broadcast log by contract name; the script refuses a log with a failed or pending
// transaction, an unexpected or missing contract, or more than one deployer.
// Fees in the record are the effective prices the chain charged, in its gas token; a local
// rehearsal node may charge less than the network does.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Contract name in the broadcast log -> [record section, key].
const CONTRACTS = {
  TrustPoker: [null, 'core'],
  TokenBank: [null, 'bank'],
  CardTable: [null, 'cardTable'],
  TableChat: [null, 'tableChat'],
  SigmaVerifier: ['verifiers', 'sigma'],
  ShuffleVerifier: ['verifiers', 'shuffle'],
};
// External libraries of the core: the ones forge linked, as its broadcast log lists them
// ("src/core/<Name>.sol:<Name>:<address>"), so the record follows the sources without a list here.
const LIBRARY_DIR = 'src/core/';

// Deterministic deployment proxy (github.com/Arachnid/deterministic-deployment-proxy).
const CREATE2_DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';

function fail(msg) {
  console.error(`record-deployment: ${msg}`);
  process.exit(1);
}

function args() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) fail(`bad argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  for (const k of ['broadcast', 'out', 'network-id', 'network', 'rpc-url', 'explorer', 'gas-symbol', 'gas-decimals', 'commit', 'dirty', 'tool']) {
    if (!(k in out)) fail(`missing --${k}`);
  }
  return out;
}

const big = (hex) => BigInt(hex);
const num = (hex) => Number(BigInt(hex));
/** EIP-55 mixed-case address (forge's broadcast log has lower-case addresses). */
function checksum(a) {
  const hex = a.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(hex)) fail(`bad address ${a}`);
  const h = crypto.createHash('KECCAK-256').update(hex, 'utf8').digest('hex');
  return '0x' + [...hex].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join('');
}

/** An amount of the gas token (`decimals`) as a decimal string with up to 9 places (rounded down). */
function units(wei, decimals) {
  const d = BigInt(decimals);
  const places = d < 9n ? d : 9n;
  const scaled = wei / 10n ** (d - places);
  const whole = scaled / 10n ** places;
  const frac = (scaled % 10n ** places).toString().padStart(Number(places), '0');
  return places === 0n ? `${whole}` : `${whole}.${frac}`;
}

function main() {
  const a = args();
  const log = JSON.parse(fs.readFileSync(a.broadcast, 'utf8'));
  const txs = log.transactions ?? [];
  const receipts = log.receipts ?? [];
  if ((log.pending ?? []).length !== 0) fail(`${log.pending.length} pending transaction(s); wait or --resume`);
  if (txs.length === 0 || receipts.length !== txs.length) {
    fail(`${txs.length} transactions but ${receipts.length} receipts`);
  }
  const byHash = new Map(receipts.map((r) => [r.transactionHash.toLowerCase(), r]));

  const record = {
    description:
      'Trust Poker deployment (protocol: docs/PROTOCOL.md at source.commit; transparent Σ proofs over BLS12-381, no trusted setup).',
    networkId: a['network-id'],
    network: a.network,
    chainId: Number(log.chain),
    rpcUrl: a['rpc-url'],
    explorer: a.explorer,
    deployer: null,
    startBlock: null,
    core: null,
    bank: null,
    treasury: null,
    token: null,
    cardTable: null,
    tableChat: null,
    tableId: 0,
    eip712Name: 'TrustPoker',
    eip712Version: '1',
    verifiers: {},
    libraries: {},
    reusedLibraries: [],
    transactions: [],
    totals: null,
    source: {
      commit: a.commit,
      dirty: a.dirty === 'true',
      tool: a.tool,
    },
    deployedAt: new Date(Number(log.timestamp) * (log.timestamp > 1e12 ? 1 : 1000)).toISOString(),
  };

  // Every linked library, with the address forge linked: libraries deployed by an earlier
  // run through the CREATE2 deployer are reused (same bytecode, same address) and have no
  // transaction in this log.
  const linked = {};
  for (const entry of log.libraries ?? []) {
    const [file, name, addr] = entry.split(':');
    if (!file?.startsWith(LIBRARY_DIR) || !name || !addr) fail(`unexpected linked library ${entry}`);
    linked[name] = checksum(addr);
  }
  const LIBRARIES = new Set(Object.keys(linked));
  if (LIBRARIES.size === 0) fail('no linked libraries in the broadcast log');

  let gas = 0n;
  let fee = 0n;
  const seen = new Set();
  for (const tx of txs) {
    const r = byHash.get(tx.hash.toLowerCase());
    if (!r) fail(`no receipt for ${tx.hash}`);
    if (num(r.status) !== 1) fail(`transaction ${tx.hash} (${tx.contractName}) failed`);
    const name = tx.contractName;
    const addr = tx.contractAddress ? checksum(tx.contractAddress) : null;
    const from = tx.transaction.from;
    if (record.deployer === null) record.deployer = checksum(from);
    if (from.toLowerCase() !== record.deployer.toLowerCase()) fail(`second sender ${from}`);
    if (!addr) fail(`${tx.hash}: no contract address`);
    if (tx.transactionType === 'CREATE') {
      if (r.contractAddress?.toLowerCase() !== addr.toLowerCase()) {
        fail(`${name}: receipt address ${r.contractAddress} != ${addr}`);
      }
    } else if (tx.transactionType === 'CREATE2' && LIBRARIES.has(name)) {
      // Forge deploys linked libraries through the deterministic CREATE2 deployer when the
      // chain has it; the receipt then carries no contract address, and CheckDeployment.s.sol
      // checks that the code is there.
      if (tx.transaction.to?.toLowerCase() !== CREATE2_DEPLOYER) fail(`${name}: CREATE2 through ${tx.transaction.to}`);
    } else {
      fail(`unexpected ${tx.transactionType} transaction ${tx.hash} (${name})`);
    }
    if (seen.has(name)) fail(`${name} deployed twice`);
    seen.add(name);
    if (name in CONTRACTS) {
      const [section, key] = CONTRACTS[name];
      if (section) record[section][key] = addr;
      else record[key] = addr;
      if (name === 'TokenBank') {
        // Constructor arguments (core, treasury, token): the treasury receives penalties
        // (protocol §10.4); the token is the network's dollar (§3.1).
        const [, t, tok] = tx.arguments ?? [];
        if (!/^0x[0-9a-fA-F]{40}$/.test(t ?? '')) fail('TokenBank: no treasury among the constructor arguments');
        if (!/^0x[0-9a-fA-F]{40}$/.test(tok ?? '')) fail('TokenBank: no token among the constructor arguments');
        record.treasury = checksum(t);
        record.token = checksum(tok);
      }
    } else if (LIBRARIES.has(name)) {
      record.libraries[name] = addr;
    } else {
      fail(`unexpected contract ${name}`);
    }
    const block = num(r.blockNumber);
    if (record.startBlock === null || block < record.startBlock) record.startBlock = block;
    gas += big(r.gasUsed);
    fee += big(r.gasUsed) * big(r.effectiveGasPrice);
    record.transactions.push({
      contract: name,
      address: addr,
      hash: tx.hash,
      blockNumber: block,
      gasUsed: num(r.gasUsed),
      effectiveGasPrice: big(r.effectiveGasPrice).toString(),
    });
  }
  for (const name of Object.keys(CONTRACTS)) {
    if (!seen.has(name)) fail(`${name} missing from the broadcast log`);
  }
  for (const name of LIBRARIES) {
    if (record.libraries[name] && record.libraries[name] !== linked[name]) {
      fail(`${name}: deployed at ${record.libraries[name]} but linked at ${linked[name]}`);
    }
    if (!record.libraries[name]) record.reusedLibraries.push(name);
    record.libraries[name] = linked[name];
  }
  record.totals = {
    transactions: txs.length,
    gasUsed: Number(gas),
    feeWei: fee.toString(),
    fee: `${units(fee, a['gas-decimals'])} ${a['gas-symbol']}`,
  };

  fs.mkdirSync(path.dirname(a.out), { recursive: true });
  fs.writeFileSync(a.out, JSON.stringify(record, null, 2) + '\n');
  console.log(`record-deployment: ${txs.length} transactions, ${gas} gas, ${record.totals.fee} -> ${a.out}`);
}

main();
