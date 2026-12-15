// SPDX-License-Identifier: MIT OR Apache-2.0
// State of a network's treasury (PROTOCOL §10.4, docs/DEPLOYMENT.md A10): what each bank forfeited
// or swept to it, what it holds in each bank and in its wallet, and the gas it has for withdrawing.
//
//   node scripts/treasury-status.mjs [network-id] [record.json ...] [--json] [--no-logs] [--no-price]
//
// network-id defaults to the beta network (networks/index.json). The network's current deployment
// record is always read; further records of the same network (retired deployments) may be named.
// RPC: RPC_URL from the environment first, then the profile's public endpoints; eth_getLogs falls
// back to the next endpoint when one refuses a page. Read-only: it never signs or sends anything.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { betaNetworkId, deploymentFiles, loadNetwork, readDeployment, ROOT } from './lib/networks.mjs';

/** Function selectors used here (checked against viem in app/src/live/live.test.ts). */
export const SELECTORS = {
  treasury: '0x61d027b3', // treasury()
  totalForfeited: '0xdaca5dec', // totalForfeited()
  totalLocked: '0x56891412', // totalLocked()
  totalChips: '0x73514205', // totalChips()
  balanceOf: '0x70a08231', // balanceOf(address)
  withdraw: '0xf3fef3a3', // withdraw(address,uint256)
};

/** Bank events read here (IBank, TokenBank). */
export const TOPICS = {
  Forfeited: '0x1df12d4a7b8247815274c3b596a40ac4b1011a1bdaf63c5f4d294348ba1fdbea', // Forfeited(uint256)
  Swept: '0x7f221332ee403570bf4d61630b58189ea566ff1635269001e9df6a890f413dd8', // Swept(uint256)
  Deposited: '0x2da466a7b24304f47e87fa2e1e5a81b9831ce54fec19055ce277ca2f39ba42c4', // Deposited(address indexed,uint256)
  Withdrawn: '0xd1c19fbcd4551a5edfb66d43d2e337c04837afda3482b42bdf569a8fccdae5fb', // Withdrawn(address indexed,address indexed,uint256)
};

const EVENT_NAMES = Object.fromEntries(Object.entries(TOPICS).map(([k, v]) => [v, k]));
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const addrWord = (a) => a.toLowerCase().slice(2).padStart(64, '0');
const lower = (a) => a.toLowerCase();

/** Inclusive block pages [from, to] of at most `range + 1` blocks, as the client pages eth_getLogs. */
export function pages(fromBlock, toBlock, range) {
  const out = [];
  for (let from = fromBlock; from <= toBlock; from += range + 1) out.push([from, Math.min(from + range, toBlock)]);
  return out;
}

/** Decodes a bank log this script asked for: event name, bank, amount (chips), block, tx, and the player for deposits and withdrawals. */
export function decodeLog(log) {
  const event = EVENT_NAMES[log.topics[0]];
  if (!event) return undefined;
  const amount = BigInt(`0x${log.data.slice(2, 66) || '0'}`);
  const player = event === 'Deposited' || event === 'Withdrawn' ? lower(`0x${log.topics[1].slice(26)}`) : undefined;
  return { event, bank: lower(log.address), amount, player, block: Number(BigInt(log.blockNumber)), tx: log.transactionHash };
}

/**
 * Per-bank and overall totals from the banks' views and the decoded logs (undefined logs: not read).
 * `received` is what the treasury got as the treasury (forfeits and sweeps); `deposited`, `withdrawn`
 * are its own bank transactions, which also cover money it moved as an ordinary player.
 */
export function summarize(banks, logs) {
  const rows = banks.map((b) => {
    const mine = logs?.filter((l) => l.bank === lower(b.bank));
    const sum = (pred) => (mine ? mine.filter(pred).reduce((s, l) => s + l.amount, 0n) : undefined);
    const t = lower(b.treasury);
    return {
      ...b,
      forfeitedLogged: sum((l) => l.event === 'Forfeited'),
      forfeitEvents: mine?.filter((l) => l.event === 'Forfeited').length,
      swept: sum((l) => l.event === 'Swept'),
      deposited: sum((l) => l.event === 'Deposited' && l.player === t),
      withdrawn: sum((l) => l.event === 'Withdrawn' && l.player === t),
    };
  });
  const total = (k) => (rows.every((r) => r[k] !== undefined && r[k] !== null) ? rows.reduce((s, r) => s + r[k], 0n) : undefined);
  return {
    rows,
    totals: {
      forfeited: total('totalForfeited'),
      swept: total('swept'),
      received: logs ? total('totalForfeited') + total('swept') : undefined,
      free: total('free'),
      deposited: total('deposited'),
      withdrawn: total('withdrawn'),
    },
  };
}

/** `amount` base units of a token with `decimals` decimals, as a plain decimal string. */
export function units(amount, decimals) {
  const a = BigInt(amount);
  const neg = a < 0n;
  const s = (neg ? -a : a).toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/** Chips as dollars and cents (one chip is 0.01 of the dollar token, PROTOCOL §3.1). */
export function dollars(chips) {
  if (chips === undefined || chips === null) return '?';
  const c = BigInt(chips);
  const a = c < 0n ? -c : c;
  return `${c < 0n ? '-' : ''}$${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`;
}

/** A dollar amount: cents, or two significant digits below a cent. */
export const usd = (v) => (v >= 0.01 || v === 0 ? `$${v.toFixed(2)}` : `$${v.toPrecision(2)}`);

function usage(msg) {
  if (msg) process.stderr.write(`${msg}\n`);
  process.stderr.write('usage: node scripts/treasury-status.mjs [network-id] [record.json ...] [--json] [--no-logs] [--no-price]\n');
  process.exit(2);
}

function makeRpc(profile) {
  const urls = [process.env.RPC_URL, ...profile.rpcUrls].filter(Boolean);
  const gap = profile.rpc.requestsPerSecond ? 1000 / profile.rpc.requestsPerSecond : 0;
  const retryCodes = new Set(profile.rpc.retryCodes);
  let next = 0;
  let id = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function once(url, method, params) {
    const wait = next - Date.now();
    if (wait > 0) await sleep(wait);
    next = Math.max(next, Date.now()) + gap;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return { retry: res.status === 429 || res.status >= 500, error: `HTTP ${res.status}` };
    const body = await res.json();
    if (body.error) return { retry: retryCodes.has(body.error.code), error: `${body.error.code}: ${body.error.message}`, rpcError: true };
    return { result: body.result };
  }
  /** One JSON-RPC call; transport errors and rate limits are retried, then the next endpoint is tried. */
  return async function rpc(method, params, { fallBackOnError = false } = {}) {
    const errors = [];
    for (const [i, url] of urls.entries()) {
      for (let attempt = 0; attempt < 5; attempt++) {
        let r;
        try {
          r = await once(url, method, params);
        } catch (e) {
          r = { retry: true, error: e.message };
        }
        if ('result' in r) return r.result;
        errors.push(`RPC ${i + 1}: ${r.error}`);
        if (r.rpcError && !r.retry) {
          if (fallBackOnError) break;
          throw new Error(`${method}: ${r.error}`);
        }
        if (!r.retry) break;
        await sleep(1000 * 2 ** attempt);
      }
    }
    throw new Error(`${method} failed: ${errors.slice(-3).join('; ')}`);
  };
}

async function xplUsd(profile) {
  for (const feed of profile.gasUsdFeeds ?? []) {
    try {
      const res = await fetch(feed.url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      let v = await res.json();
      for (const k of feed.path.split('.')) v = v?.[k];
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      // try the next feed
    }
  }
  return undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  for (const f of flags) if (!['--json', '--no-logs', '--no-price'].includes(f)) usage(`unknown option ${f}`);
  const positional = args.filter((a) => !a.startsWith('--'));
  const id = positional[0] && !positional[0].endsWith('.json') ? positional.shift() : betaNetworkId();
  const profile = loadNetwork(id);
  const files = [deploymentFiles(id).record, ...positional.map((f) => path.resolve(f))];
  const records = [...new Map(files.map((f) => [f, readDeployment(id, f)])).entries()];
  const rpc = makeRpc(profile);
  const progress = (m) => flags.has('--json') || process.stderr.write(m);

  const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
  const callUint = async (to, data) => BigInt(await call(to, data));
  const tryUint = (to, data) => callUint(to, data).catch(() => null);

  const banks = [];
  for (const [file, d] of records) {
    const bank = d.bank;
    const treasury = lower(`0x${(await call(bank, SELECTORS.treasury)).slice(26)}`);
    if (d.treasury && lower(d.treasury) !== treasury) throw new Error(`${path.relative(ROOT, file)}: recorded treasury ${d.treasury}, the bank says ${treasury}`);
    banks.push({
      record: path.relative(ROOT, file),
      bank,
      core: d.core,
      token: d.token,
      treasury,
      startBlock: d.startBlock,
      deployedAt: d.deployedAt,
      totalForfeited: await tryUint(bank, SELECTORS.totalForfeited),
      free: await callUint(bank, SELECTORS.balanceOf + addrWord(treasury)),
      totalLocked: await tryUint(bank, SELECTORS.totalLocked),
      totalChips: await tryUint(bank, SELECTORS.totalChips),
    });
  }
  banks.sort((a, b) => a.startBlock - b.startBlock);
  const treasuries = [...new Set(banks.map((b) => b.treasury))];

  let logs;
  let latest;
  if (!flags.has('--no-logs')) {
    latest = Number(BigInt(await rpc('eth_blockNumber', [])));
    const from = Math.min(...banks.map((b) => b.startBlock));
    const list = pages(from, latest, profile.rpc.logsBlockRange);
    const address = banks.map((b) => b.bank);
    logs = [];
    for (const [i, [a, b]] of list.entries()) {
      if (i % 10 === 0) progress(`\rreading bank events: block ${a} of ${latest} (${Math.round((100 * i) / list.length)} %)`);
      const range = { fromBlock: hex(a), toBlock: hex(b), address };
      const opt = { fallBackOnError: true };
      logs.push(...(await rpc('eth_getLogs', [{ ...range, topics: [[TOPICS.Forfeited, TOPICS.Swept]] }], opt)));
      logs.push(...(await rpc('eth_getLogs', [{ ...range, topics: [[TOPICS.Deposited, TOPICS.Withdrawn], treasuries.map((t) => `0x${addrWord(t)}`)] }], opt)));
    }
    progress(`\r${' '.repeat(72)}\r`);
    logs = logs.map(decodeLog).filter(Boolean).sort((x, y) => x.block - y.block);
    const times = new Map();
    for (const l of logs) {
      if (!times.has(l.block)) times.set(l.block, Number(BigInt((await rpc('eth_getBlockByNumber', [hex(l.block), false])).timestamp)));
      l.time = new Date(times.get(l.block) * 1000).toISOString().replace('.000Z', 'Z');
    }
  }

  // Wallets and gas. A transaction pays the base fee plus the priority fee the profile's clients offer
  // (networks/<id>.json fees), at least the profile's floor for the fee cap.
  const latestBlock = await rpc('eth_getBlockByNumber', ['latest', false]);
  const baseFee = BigInt(latestBlock.baseFeePerGas ?? (await rpc('eth_gasPrice', [])));
  const offered = baseFee + BigInt(profile.fees.priorityFeeWei);
  const floor = BigInt(profile.fees.minMaxFeePerGasWei);
  const gasPrice = offered > floor ? offered : floor;
  const money = profile.money;
  const wallets = [];
  for (const t of treasuries) {
    const native = BigInt(await rpc('eth_getBalance', [t, 'latest']));
    const nonce = Number(BigInt(await rpc('eth_getTransactionCount', [t, 'latest'])));
    const token = money.token ? await callUint(money.token, SELECTORS.balanceOf + addrWord(t)) : null;
    let spent = 0n;
    let ownTxs = 0;
    for (const tx of new Set((logs ?? []).filter((l) => l.player === t).map((l) => l.tx))) {
      const r = await rpc('eth_getTransactionReceipt', [tx]);
      if (lower(r.from) !== t) continue;
      ownTxs++;
      spent += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
    }
    const withdrawals = [];
    for (const b of banks.filter((x) => x.treasury === t && x.free > 0n)) {
      const data = SELECTORS.withdraw + addrWord(t) + word(b.free);
      try {
        const gas = BigInt(await rpc('eth_estimateGas', [{ from: t, to: b.bank, data }]));
        withdrawals.push({ bank: b.bank, record: b.record, chips: b.free, gas, cost: gas * gasPrice });
      } catch (e) {
        withdrawals.push({ bank: b.bank, record: b.record, chips: b.free, error: e.message });
      }
    }
    wallets.push({ treasury: t, native, nonce, token, ownTxs: logs ? ownTxs : undefined, gasSpent: logs ? spent : undefined, withdrawals });
  }
  const price = flags.has('--no-price') ? undefined : await xplUsd(profile);
  const summary = summarize(banks, logs);

  if (flags.has('--json')) {
    const out = { network: id, latestBlock: latest, baseFeeWei: baseFee, gasPriceWei: gasPrice, gasUsd: price, ...summary, wallets, events: logs };
    process.stdout.write(`${JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1)}\n`);
    return;
  }

  const gasSym = profile.nativeCurrency.symbol;
  const gasDec = profile.nativeCurrency.decimals;
  const gasFmt = (wei) => `${units(wei, gasDec)} ${gasSym}${price ? ` (~${usd(Number(units(wei, gasDec)) * price)})` : ''}`;
  const lines = [];
  const p = (s = '') => lines.push(s);
  p(`Treasury of ${profile.name} (${id})${latest ? `, block ${latest}` : ''}`);
  for (const t of treasuries) p(`  treasury ${t}  ${profile.explorerUrl}/address/${t}`);
  p();
  p('Banks (1 chip = $0.01):');
  for (const r of summary.rows) {
    const bits = [
      `forfeited ${dollars(r.totalForfeited)}${r.forfeitEvents !== undefined ? ` in ${r.forfeitEvents} forfeit${r.forfeitEvents === 1 ? '' : 's'}` : ''}`,
      r.swept !== undefined ? `swept ${dollars(r.swept)}` : null,
      `free now ${dollars(r.free)}`,
      r.deposited !== undefined ? `its deposits ${dollars(r.deposited)}, withdrawals ${dollars(r.withdrawn)}` : null,
    ].filter(Boolean);
    p(`  ${r.record}  bank ${r.bank}  ${r.deployedAt?.slice(0, 10) ?? ''}`);
    p(`    ${bits.join('; ')}`);
    if (r.forfeitedLogged !== undefined && r.totalForfeited !== null && r.forfeitedLogged !== r.totalForfeited) {
      p(`    WARNING: Forfeited events sum to ${dollars(r.forfeitedLogged)}, totalForfeited() says ${dollars(r.totalForfeited)}`);
    }
  }
  const T = summary.totals;
  p();
  p(`Forfeited to the treasury, all banks: ${dollars(T.forfeited)}${T.swept !== undefined ? `; swept: ${dollars(T.swept)}; received in all: ${dollars(T.received)}` : ''}`);
  p(`Free balance in the banks now: ${dollars(T.free)}${T.deposited !== undefined ? ` (its own deposits ${dollars(T.deposited)}, withdrawals ${dollars(T.withdrawn)}: the address also plays)` : ''}`);
  if (logs) {
    const fx = logs.filter((l) => l.event === 'Forfeited' || l.event === 'Swept');
    if (fx.length) {
      p();
      p('Forfeits and sweeps:');
      for (const l of fx) p(`  ${l.time}  ${l.event.padEnd(9)} ${dollars(l.amount).padStart(8)}  ${banks.find((b) => lower(b.bank) === l.bank).record}  ${profile.explorerUrl}/tx/${l.tx}`);
    }
  }
  p();
  p(`Wallet and gas (base fee ${units(baseFee, 9)} gwei, a transaction pays ${units(gasPrice, 9)} gwei${price ? `; ${gasSym} at its market price ~$${price}` : ''}):`);
  for (const w of wallets) {
    p(`  ${w.treasury}`);
    p(`    ${gasSym}: ${gasFmt(w.native)}; transactions sent: ${w.nonce}`);
    if (w.token !== null) p(`    ${money.symbol} in the wallet: ${units(w.token, money.decimals)}`);
    if (w.gasSpent !== undefined) p(`    gas spent on its own deposits and withdrawals: ${gasFmt(w.gasSpent)} in ${w.ownTxs} transaction${w.ownTxs === 1 ? '' : 's'}`);
    for (const x of w.withdrawals) {
      if (x.error) p(`    withdrawing ${dollars(x.chips)} from ${x.record}: estimate failed (${x.error})`);
      else {
        const enough = w.native >= x.cost;
        p(`    withdrawing ${dollars(x.chips)} from ${x.record}: ${x.gas} gas, ${gasFmt(x.cost)}; ${enough ? 'enough gas' : `NOT enough ${gasSym}`}`);
      }
    }
    if (!w.withdrawals.length) p('    nothing to withdraw');
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`\n${e.message}\n`);
    process.exit(1);
  });
}
