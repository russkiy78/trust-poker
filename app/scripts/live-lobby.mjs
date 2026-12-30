// SPDX-License-Identifier: MIT OR Apache-2.0
// Live lobby run on a test network of networks/ (LOBBY_NETWORK, default the beta network of
// networks/index.json) with the BUILT app (vite preview) and the deployed contracts:
// three built-in wallets go through the connection wizard; A creates a public heads-up table, B
// sees it appear in the lobby and takes a free seat from the lobby preview, C watches; A and B play
// one hand to showdown and leave. A creates a private table, C does not see it in the lobby, opens
// the invite link and joins; A leaves during the hand (CLIENT §4): back in the lobby at once,
// the table listed under "Finishing hands", the hand ends with A's automatic fold. A rotates the
// invite: the old link is refused for B before anything is signed. Lobby filters and "my tables"
// are checked along the way.
//
// Keys come from the environment file only (default ~/.config/trust-poker/<network>-lobby.env,
// PLAYER1..3_PRIVATE_KEY) and reach the page only by being typed into the wizard's import form.
// The three wallets need the network's gas token and dollar token (faucets: the profile).
// They are never printed or written anywhere. Sends real testnet transactions: run it only with
// the owner's permission (CLAUDE.md, Networks).
//
//   node scripts/live-lobby.mjs [--skip-build] [--headed]
//
// Output: e2e-results/live-lobby-<network>.json (timings, RPC metering, gas and fees per action),
// screenshots/live-*.png.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { betaConfig, betaNetworkId, loadNetwork } from '../../scripts/lib/networks.mjs';
import { chromium } from 'playwright-core';
import { createPublicClient, fallback, formatUnits, http } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(APP, '..');
const OUT = path.join(APP, 'e2e-results');
const SHOTS = path.join(APP, 'screenshots');
const NETWORK = process.env.LOBBY_NETWORK ?? betaNetworkId();
const PROFILE = loadNetwork(NETWORK);
if (!PROFILE.testnet) {
  console.error(`live-lobby: ${PROFILE.name} is a network with real money: this run plays on test networks only`);
  process.exit(2);
}
const ENV_FILE = process.env.LOBBY_ENV ?? path.join(os.homedir(), `.config/trust-poker/${NETWORK}-lobby.env`);
const PASSWORD = 'live-lobby-run-password';
const PORT = 4300 + Math.floor(Math.random() * 500);
const args = new Set(process.argv.slice(2));
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

const T0 = Date.now();
const report = { startedAt: new Date().toISOString(), steps: [], timings: {}, lobby: {}, rpc: {}, txs: {}, checks: [], errors: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => Math.round(ms / 100) / 10;
const players = [];
function mark(name, since, extra = {}) {
  const ms = Date.now() - since;
  // RPC requests and HTTP 429s per player so far: rates per phase come from the differences.
  const rpc = Object.fromEntries(players.map((p) => [p.label, { http: p.rpc.http, r429: p.rpc.status[429] ?? 0 }]));
  report.steps.push({ name, s: secs(ms), atS: secs(Date.now() - T0), rpc, ...extra });
  console.log(`[live] ${name}: ${secs(ms)} s (total ${secs(Date.now() - T0)} s)`);
  return ms;
}
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`[live] ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`check failed: ${name} ${detail}`);
}

// ------------------------------------------------------------------ keys (never printed)
function readEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*['"]?([^'"\s#]*)['"]?/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
const env = readEnv(ENV_FILE);
const KEYS = {};
for (const [label, n] of [['A', 1], ['B', 2], ['C', 3]]) {
  const k = env[`PLAYER${n}_PRIVATE_KEY`] ?? '';
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) throw new Error(`PLAYER${n}_PRIVATE_KEY missing or malformed in ${ENV_FILE}`);
  KEYS[label] = k.startsWith('0x') ? k : `0x${k}`;
}
const ADDR = Object.fromEntries(Object.entries(KEYS).map(([l, k]) => [l, privateKeyToAddress(k)]));
/** Nicknames of the three lobby players (registered once on the live registry; kept afterwards). */
const NICK = { A: 'tp_lobby_a', B: 'tp_lobby_b', C: 'tp_lobby_c' };

// ------------------------------------------------------------------ config.json as publish-beta.sh writes it
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO }).toString().trim();
// The same builder as scripts/publish-beta.sh (profile, deployment and names records).
const config = betaConfig({ id: NETWORK, commit: `${commit}-local` });
const deployment = config.deployment;
// The network in the address, as the app writes it when it has two (CLIENT §1.1): a `goto` then changes
// the route only and the built-in wallet stays unlocked.
const BASE = `http://127.0.0.1:${PORT}/${config.real ? '?money=test' : ''}`;
const RPC_URLS = PROFILE.rpcUrls;
const CONFIG_PATH = path.join(APP, '.dev', `${NETWORK}-config.json`);
fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');

// ------------------------------------------------------------------ build and serve
if (!args.has('--skip-build')) {
  const tb = Date.now();
  execFileSync(process.execPath, [path.join(APP, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'warn'], { cwd: APP, stdio: 'inherit' });
  mark('build', tb);
}
const preview = spawn(process.execPath, [path.join(APP, 'node_modules/vite/bin/vite.js'), 'preview', '--port', String(PORT), '--strictPort', '--bypass-lock'], {
  cwd: APP,
  env: { ...process.env, APP_CONFIG: CONFIG_PATH },
  stdio: ['ignore', 'pipe', 'pipe'],
});
preview.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`));
for (let i = 0; ; i++) {
  try {
    if ((await fetch(new URL('config.json', BASE))).ok) break;
  } catch {
    // not up yet
  }
  if (i > 100) throw new Error('vite preview did not start');
  await sleep(200);
}

// The core's ABI from the forge build (contracts/out), for the final on-chain checks.
const CORE_ABI = JSON.parse(fs.readFileSync(path.join(REPO, 'contracts/out/ITrustPoker.sol/ITrustPoker.json'), 'utf8')).abi;
// The harness's own reads (final checks, receipts): every endpoint, patient retries.
const chain = createPublicClient({ transport: fallback(RPC_URLS.map((u) => http(u, { retryCount: 4, retryDelay: 1500 })), { rank: false }) });
const bankAbi = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }];
const DEPOSITED = { type: 'event', name: 'Deposited', inputs: [{ name: 'player', type: 'address', indexed: true }, { name: 'amount', type: 'uint256', indexed: false }] };
const freeChips = (a) => chain.readContract({ address: deployment.bank, abi: bankAbi, functionName: 'balanceOf', args: [a] });

// ------------------------------------------------------------------ browser and players
process.env.TMPDIR = '/tmp'; // Chrome's socket path must stay short
const browser = await chromium.launch({ channel: 'chrome', headless: !args.has('--headed') });
console.log(`[live] ${PROFILE.name}: chrome ${browser.version()}, app ${BASE}, core ${deployment.core}`);
const RPC_HOSTS = RPC_URLS.map((u) => new URL(u).host);

async function player(label) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const p = { label, context, page, txs: new Map(), rpc: { http: 0, calls: 0, byHost: {}, methods: {}, status: {}, errors: {}, since: Date.now() } };
  page.on('dialog', (d) => void d.accept());
  // Tables open in their own windows: accept their dialogs too (RPC metering is per context).
  context.on('page', (w) => w.on('dialog', (d) => void d.accept()));
  players.push(p);
  context.on('request', (req) => {
    const host = new URL(req.url()).host;
    if (!RPC_HOSTS.includes(host)) return;
    p.rpc.http++;
    p.rpc.byHost[host] = (p.rpc.byHost[host] ?? 0) + 1;
    try {
      const j = JSON.parse(req.postData() ?? 'null');
      for (const x of Array.isArray(j) ? j : [j]) {
        p.rpc.calls++;
        p.rpc.methods[x.method] = (p.rpc.methods[x.method] ?? 0) + 1;
      }
    } catch {
      // not JSON
    }
  });
  context.on('response', async (res) => {
    const host = new URL(res.url()).host;
    if (!RPC_HOSTS.includes(host)) return;
    const st = res.status();
    p.rpc.status[st] = (p.rpc.status[st] ?? 0) + 1;
    if (st !== 200) {
      const k = `HTTP ${st} ${host}`;
      p.rpc.errors[k] = (p.rpc.errors[k] ?? 0) + 1;
      return;
    }
    try {
      const j = await res.json();
      for (const x of Array.isArray(j) ? j : [j])
        if (x?.error) {
          const k = `${x.error.code} ${String(x.error.message).slice(0, 70)} (${host})`;
          p.rpc.errors[k] = (p.rpc.errors[k] ?? 0) + 1;
        }
    } catch {
      // body not available
    }
  });
  context.on('requestfailed', (req) => {
    const host = new URL(req.url()).host;
    if (!RPC_HOSTS.includes(host)) return;
    const k = `failed ${req.failure()?.errorText ?? '?'} (${host})`;
    p.rpc.errors[k] = (p.rpc.errors[k] ?? 0) + 1;
  });
  page.on('pageerror', (e) => report.errors.push(`${label} pageerror: ${String(e.message).slice(0, 200)}`));
  return p;
}

/** Clicks what opens a table in its own window: the player's page becomes that window (p.main stays). */
async function openTableWindow(p, selector) {
  const [popup] = await Promise.all([p.context.waitForEvent('page', { timeout: 30_000 }), p.page.click(selector)]);
  await popup.waitForLoadState('domcontentloaded');
  p.main ??= p.page;
  p.page = popup;
  return popup;
}

async function shot(p, name) {
  await p.page.waitForTimeout(400);
  await p.page.screenshot({ path: path.join(SHOTS, `live-${name}.png`) });
}

/** The app's own tx log (hash, label, status), polled: it keeps only the last 30. */
async function collectTxs(p) {
  const list = await p.page.evaluate(() => window.__trustPoker?.txs?.() ?? []).catch(() => []);
  for (const x of list) if (!p.txs.has(x.hash)) p.txs.set(x.hash, x);
}

/** The connection wizard with the built-in wallet: import, steps 2–6 run silently, step 7 adds the suggested amount when the game balance is empty. */
async function onboard(p) {
  const page = p.page;
  const t = { };
  let s = Date.now();
  await page.goto(`${BASE}#/welcome`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="wiz-start"]', { timeout: 60_000 });
  t.boot = secs(Date.now() - s);
  await page.click('[data-testid="wiz-start"]');
  await page.waitForSelector('[data-testid="wiz-step"][data-step="1"]');
  await page.click('[data-testid="opt-import"]');
  await page.fill('[data-testid="import-key"]', KEYS[p.label]);
  await page.fill('[data-testid="import-password"]', PASSWORD);
  s = Date.now();
  await page.click('[data-testid="import-submit"]');
  // Step transitions (built-in wallet: no prompts) until the wizard is done; step 3 needs a nickname once.
  const seen = {};
  for (;;) {
    if (await page.$('[data-testid="wiz-ready"]')) {
      seen.ready = Date.now();
      break;
    }
    const n = await page.getAttribute('[data-testid="wiz-step"]', 'data-step', { timeout: 1000 }).catch(() => null);
    if (n && seen[n] === undefined) seen[n] = Date.now();
    if (n === '3' && (await page.$('[data-testid="name-input"]'))) {
      await page.fill('[data-testid="name-input"]', NICK[p.label]);
      await page.waitForSelector('[data-testid="name-status"][data-state="ok"]', { timeout: 60_000 });
      await page.click('[data-testid="register-name"]');
      await page.waitForSelector('[data-testid="wiz-step"]:not([data-step="3"])', { timeout: 120_000 });
    }
    // Step 7 (Add money) waits for the player when the game balance is empty: take the suggested amount once.
    if (n === '7' && !seen.deposit && (await page.$('[data-testid="deposit-send"]:not([disabled])'))) {
      seen.deposit = Date.now();
      await page.click('[data-testid="deposit-send"]');
    }
    if (await page.$('[data-testid="wiz-error"]')) throw new Error(`${p.label}: wizard step ${n}: ${await page.textContent('[data-testid="wiz-error"]')}`);
    if (Date.now() - s > 240_000) throw new Error(`${p.label}: wizard stuck at step ${n}`);
    await sleep(100);
  }
  const order = Object.entries(seen).sort((a, b) => a[1] - b[1]);
  for (let i = 0; i < order.length; i++) {
    const [n, at] = order[i];
    const next = order[i + 1]?.[1] ?? seen.ready;
    if (n !== 'ready' && n !== 'deposit') t[`step${n}`] = secs(next - at);
  }
  t.importToReady = secs(seen.ready - s);
  // The wallet's registered nickname (an account registered in an earlier run keeps its own name).
  const shown = ((await page.textContent('[data-testid="top-account"]').catch(() => '')) ?? '').trim();
  if (shown && !/^0x/i.test(shown)) NICK[p.label] = shown;
  report.timings[`wizard ${p.label}`] = t;
  console.log(`[live] ${p.label} wizard: ${JSON.stringify(t)}`);
  await collectTxs(p);
}

/** Leaves every seat a previous run left behind (found on chain), so the run starts clean. */
async function cleanupSeats(p) {
  const n = Number(await chain.readContract({ address: deployment.core, abi: CORE_ABI, functionName: 'nextTableId' }));
  for (let id = 1; id < n; id++) {
    const tv = await chain.readContract({ address: deployment.core, abi: CORE_ABI, functionName: 'tableView', args: [BigInt(id)] });
    if (!tv.seats.some((x) => Number(x.status) !== 0 && x.owner.toLowerCase() === ADDR[p.label].toLowerCase())) continue;
    console.log(`[live] ${p.label} still seated at table #${id} from an earlier run: leaving`);
    await p.page.goto(`${BASE}#/table/${id}`);
    await p.page.waitForSelector('[data-testid="leave-table"]', { timeout: 60_000 });
    // Leaving may already be requested (the button is then disabled): the seat frees itself when
    // the abandoned hand ends (its obligations time out); just wait for that.
    if (await p.page.$('[data-testid="leave-table"]:not([disabled])')) {
      await p.page.click('[data-testid="leave-table"]');
      if (await p.page.$('[data-testid="leave-confirm"]')) await p.page.click('[data-testid="leave-confirm"]');
    }
    // During a hand the page goes back to the lobby and finishes the hand there (CLIENT §4).
    await waitSeatFreed(id, p.label);
    await collectTxs(p);
  }
}

const rowOf = (page, id) => page.locator(`.tlist tr:has-text("#${id} ·"), .pcardrow:has-text("#${id} ·")`);

async function createTable(p, { seats, isPrivate }) {
  const page = p.page;
  await page.goto(`${BASE}#/lobby/create`);
  // If setup became incomplete (session gas below 0.2 after a hand), the wizard tops up silently
  // and comes back here: wait until the dialog stays.
  for (let i = 0; ; i++) {
    await page.waitForSelector('.dialog [data-testid="create-submit"]', { timeout: 120_000 });
    await sleep(1500);
    if (await page.$('.dialog [data-testid="create-submit"]')) break;
    if (i > 5) throw new Error('the create dialog does not stay open');
  }
  await page.locator('.dialog .seg').first().locator('button', { hasText: new RegExp(`^${seats}$`) }).click();
  const sw = page.locator('[data-testid="create-private"] input');
  if ((await sw.isChecked()) !== isPrivate) await page.click('[data-testid="create-private"] .switch');
  await shot(p, `${isPrivate ? '05' : '01'}-create-${isPrivate ? 'private' : 'public'}`);
  const s = Date.now();
  await page.click('[data-testid="create-submit"]');
  await page.waitForSelector('[data-testid="open-created"]', { timeout: 180_000 });
  const ms = Date.now() - s;
  const title = await page.textContent('.dialog h2');
  const id = /#(\d+)/.exec(title ?? '')?.[1];
  if (!id) throw new Error(`no table id in "${title}"`);
  const invite = isPrivate ? (await page.textContent('[data-testid="invite-link"]')).trim() : null;
  await collectTxs(p);
  return { id, ms, at: Date.now(), invite };
}

/** Joins via `#/table/<id>?seat=n` or a click on a free seat; chooses the buy-in on the slider. */
async function joinOpenDialog(p, bbFraction = 0.25) {
  const page = p.page;
  await page.waitForSelector('[data-testid="join-submit"]', { timeout: 120_000 });
  const range = page.locator('.dialog input[type=range]');
  const min = Number(await range.getAttribute('min'));
  const max = Number(await range.getAttribute('max'));
  // The wallets play from their game balance; a buy-in above it would need the owner wallet,
  // which is locked in a table window (the dialog asks to unlock it): take less in that case.
  let v = min;
  const pick = async () => {
    for (const f of [bbFraction, bbFraction / 2, 0]) {
      v = Math.round(min + (max - min) * f);
      await range.fill(String(v));
      await sleep(300);
      if (await page.$('[data-testid="join-submit"]:not([disabled])')) return true;
    }
    return false;
  };
  // Even the minimum is above the game balance: unlock the wallet here (the run's own password) so
  // the dialog adds the shortfall from the wallet first, then choose the buy-in again.
  if (!(await pick()) && (await page.$('[data-testid="unlock-here-password"]'))) {
    await page.fill('[data-testid="unlock-here-password"]', PASSWORD);
    await page.click('[data-testid="unlock-here-submit"]');
    await page.waitForSelector('[data-testid="unlock-here-password"]', { state: 'detached', timeout: 60_000 });
    if (!(await pick())) throw new Error(`${p.label}: not enough money for the minimum buy-in, even with the wallet`);
    console.log(`[live] ${p.label}: game balance below the buy-in: unlocked the wallet in the dialog to add the rest`);
  }
  const s = Date.now();
  await page.click('[data-testid="join-submit"]');
  await page.waitForSelector('.seat--mine', { timeout: 300_000 });
  await collectTxs(p);
  return { ms: Date.now() - s, buyInSteps: v };
}

/** `label` holds a seat at table `id` (read on chain). */
async function seatedAt(id, label) {
  const tv = await chain.readContract({ address: deployment.core, abi: CORE_ABI, functionName: 'tableView', args: [BigInt(id)] });
  return tv.seats.some((x) => Number(x.status) !== 0 && x.owner.toLowerCase() === ADDR[label].toLowerCase());
}

/** Waits until `label` no longer holds a seat at table `id`. */
async function waitSeatFreed(id, label, timeoutMs = 600_000) {
  const end = Date.now() + timeoutMs;
  while (await seatedAt(id, label)) {
    if (Date.now() > end) throw new Error(`${label} is still seated at table #${id}`);
    await sleep(3000);
  }
}

/**
 * Leave from the player's table window (CLIENT §4). Between hands the seat goes at once; during
 * a hand (`duringHand`: wait for the hand to run first) Leave asks for confirmation, the leave
 * request goes on chain and the main window finishes the hand. Either way the table window closes
 * itself ("Close now" skips its countdown) and the player continues in the main window. Returns the
 * time from the click to the window closing and whether it was during a hand.
 */
async function leaveTable(p, { duringHand = false } = {}) {
  const page = p.page;
  if (duringHand) await page.waitForFunction(() => /leave now/i.test(document.querySelector('[data-testid="leave-table"]')?.textContent ?? ''), null, { timeout: 300_000 });
  await page.waitForSelector('[data-testid="leave-table"]:not([disabled])', { timeout: 300_000 });
  const s = Date.now();
  await page.click('[data-testid="leave-table"]');
  const confirm = await page.waitForSelector('[data-testid="leave-confirm"]', { timeout: 3_000 }).catch(() => null);
  if (confirm) await confirm.click();
  const end = Date.now() + 180_000;
  while (!page.isClosed()) {
    if (Date.now() > end) throw new Error(`${p.label}: the table window did not close after leaving`);
    await page.click('[data-testid="window-close-now"]', { timeout: 1_000 }).catch(() => {});
    await sleep(500);
  }
  p.page = p.main ?? p.page;
  return { ms: Date.now() - s, inHand: confirm !== null };
}

/** Plays until the result banner shows for every player; `policy(label, i)` → 'C' (check/call) or 'F'. */
async function playHand(players, policy, timeoutMs = 900_000) {
  const end = Date.now() + timeoutMs;
  const acted = [];
  for (;;) {
    if (Date.now() > end) throw new Error('hand did not finish in time');
    let busy = false;
    for (const p of players) {
      if (p.page.isClosed()) continue;
      if (await p.page.$('.abtn--fold')) {
        const key = policy(p.label, acted.length);
        acted.push({ who: p.label, key, at: Date.now() });
        await p.page.keyboard.press(key);
        busy = true;
        await p.page.waitForFunction(() => !document.querySelector('.abtn--fold') && !document.querySelector('[data-testid="action-sending"]'), null, { timeout: 180_000 });
        acted.at(-1).sentMs = Date.now() - acted.at(-1).at;
      }
    }
    // A table window closes itself once its player has left (CLIENT §4).
    const banners = await Promise.all(players.map((p) => (p.page.isClosed() ? true : p.page.$('.banner'))));
    if (banners.every(Boolean)) return acted;
    if (!busy) await sleep(500);
  }
}

/** Samples the protocol status line of a page (what a spectator sees) until `stop()` is true. */
function watchStatus(p, stop) {
  const seen = [];
  const run = (async () => {
    while (!stop()) {
      const s = await p.page
        .evaluate(() => [document.querySelector('.status__title')?.textContent, document.querySelector('.status__sub')?.textContent].filter(Boolean).join(' — '))
        .catch(() => '');
      if (s && seen.at(-1)?.text !== s) seen.push({ t: secs(Date.now() - T0), text: s });
      await sleep(700);
    }
  })();
  return { seen, done: run };
}

let failure = null;
const A = await player('A');
const B = await player('B');
const C = await player('C');
const all = [A, B, C];
const poll = setInterval(() => void Promise.all(all.map(collectTxs)), 5000);
try {
  for (const [l, a] of Object.entries(ADDR)) report.rpc[`${l} owner`] = a;

  // ---------------------------------------------------------------- (1) all three onboard
  let s = Date.now();
  await Promise.all(all.map(onboard));
  mark('(1) three players through the connection wizard (parallel)', s);
  await shot(A, '00-wizard-ready');
  for (const p of all) await cleanupSeats(p);
  const blockAtStart = await chain.getBlockNumber();
  const chipsAtStart = Object.fromEntries(await Promise.all(Object.entries(ADDR).map(async ([l, a]) => [l, (await freeChips(a)).toString()])));
  report.chipsAtStart = chipsAtStart;

  // ---------------------------------------------------------------- (2) public heads-up table
  await B.page.goto(`${BASE}#/lobby`);
  await C.page.goto(`${BASE}#/lobby`);
  await B.page.waitForSelector('.tlist', { timeout: 60_000 });
  const T1 = await createTable(A, { seats: 2, isPrivate: false });
  report.timings['(2) create public table (click → created)'] = secs(T1.ms);
  console.log(`[live] public table #${T1.id} created in ${secs(T1.ms)} s`);
  await rowOf(B.page, T1.id).first().waitFor({ timeout: 120_000 });
  report.lobby.publicVisibleToB = secs(Date.now() - T1.at);
  console.log(`[live] B sees #${T1.id} in the lobby ${report.lobby.publicVisibleToB} s after A got the receipt (no reload)`);
  await rowOf(C.page, T1.id).first().waitFor({ timeout: 120_000 });
  report.lobby.publicVisibleToC = secs(Date.now() - T1.at);
  await shot(B, '02-lobby-public-table-appears');

  // B takes a free seat straight from the lobby preview, choosing a buy-in.
  await rowOf(B.page, T1.id).first().click();
  await openTableWindow(B, '[data-testid="preview-seat-1"]');
  const jB = await joinOpenDialog(B, 0.25);
  report.timings['(2) B join from the lobby (click join → seated)'] = secs(jB.ms);
  // "My tables": B's lobby lists #T1 first, marked as seated, with "Open".
  const seatedAt = Date.now();
  // B.page is now B's table window, which shows only its table (CLIENT §4): the lobby is in the main window.
  const bTable = B.page;
  B.page = B.main ?? B.page;
  await B.page.goto(`${BASE}#/lobby`);
  await rowOf(B.page, T1.id).first().waitFor();
  let firstRow = '';
  for (let i = 0; i < 60; i++) {
    firstRow = (await B.page.locator('.tlist tbody tr:not(.tlist__note)').first().textContent()) ?? '';
    if (firstRow.includes(`#${T1.id} ·`) && /You are seated/.test(firstRow)) break;
    await sleep(500);
  }
  report.lobby.mineMarkedAfterJoin = secs(Date.now() - seatedAt);
  check('B lobby: own table first and marked', firstRow.includes(`#${T1.id} ·`) && /You are seated/.test(firstRow), `${report.lobby.mineMarkedAfterJoin} s after the join; ${firstRow.replace(/\s+/g, ' ').slice(0, 70)}`);
  await shot(B, '03-lobby-my-table');
  B.page = bTable;
  await B.page.waitForSelector('.seat--mine', { timeout: 60_000 });

  // A sits too (the hand then starts by itself).
  await openTableWindow(A, '[data-testid="open-created"]');
  await A.page.waitForSelector('button.seat-empty', { timeout: 60_000 });
  await A.page.click('button.seat-empty');
  const jA = await joinOpenDialog(A, 0.5);
  report.timings['(2) A join (click join → seated)'] = secs(jA.ms);

  // C watches without a seat.
  await rowOf(C.page, T1.id).first().click();
  await openTableWindow(C, '[data-testid="preview-open"]');
  await C.page.waitForSelector('.tscreen, .table-scene, .seat', { timeout: 60_000 });
  let handOver = false;
  const spectator = watchStatus(C, () => handOver);

  const tHand = Date.now();
  await Promise.race([A.page.waitForSelector('.abtn--fold', { timeout: 600_000 }), B.page.waitForSelector('.abtn--fold', { timeout: 600_000 })]);
  report.timings['(2) hand 1: keys, shuffles, deal → first action'] = secs(Date.now() - tHand);
  await shot(C, '04-spectator-during-hand');
  // Nicknames, not addresses, for the spectator (CLIENT §4.2).
  const specNames = await C.page.$$eval('.seat [data-testid="player-name"]', (els) => els.map((e) => e.textContent));
  check('spectator sees both nicknames on the seats', specNames.includes(NICK.A) && specNames.includes(NICK.B), specNames.join(', '));
  const acts1 = await playHand([A, B], () => 'C');
  report.timings['(2) hand 1: total to showdown banner'] = secs(Date.now() - tHand);
  report.hand1Actions = acts1.map((x) => `${x.who}:${x.key}:${secs(x.sentMs)}s`);
  await C.page.waitForSelector('.banner', { timeout: 120_000 });
  handOver = true;
  await spectator.done;
  report.spectatorStatus = spectator.seen;
  check('C (spectator) saw the hand progress', spectator.seen.length >= 3, `${spectator.seen.length} status changes`);
  for (const p of [A, B]) if (p.page.isClosed()) p.page = p.main ?? p.page;
  await shot(A, '04b-showdown-A');
  await shot(C, '04c-showdown-spectator');
  const bannerC = await C.page.textContent('.banner');
  check('spectator banner does not say "You win"', !/You win/i.test(bannerC ?? ''), (bannerC ?? '').slice(0, 80));
  // Both leave after the showdown: between hands the seats go at once; if the next hand has started
  // meanwhile, they leave during it and their main windows finish it (each folds at its turn).
  s = Date.now();
  const left1 = await Promise.all([leaveTable(A), leaveTable(B)]);
  await Promise.all([waitSeatFreed(T1.id, 'A'), waitSeatFreed(T1.id, 'B')]);
  mark('(4) A and B left after hand 1 (seats freed)', s, { duringNextHand: left1.map((x) => x.inHand) });

  // ---------------------------------------------------------------- (3) private heads-up table
  A.page = A.main ?? A.page; // the create dialog opens in the main window, not in A's table window
  const T2 = await createTable(A, { seats: 2, isPrivate: true });
  report.timings['(3) create private table (click → created, incl. setInviteSigner)'] = secs(T2.ms);
  console.log(`[live] private table #${T2.id} created in ${secs(T2.ms)} s; invite link ${T2.invite.replace(/0x[0-9a-f]{64}/i, '0x<key>')}`);
  // C does not see it in the lobby (two lobby refreshes later); the lobby is in C's main window.
  C.page = C.main ?? C.page;
  await C.page.goto(`${BASE}#/lobby`);
  await C.page.waitForSelector('.tlist', { timeout: 60_000 });
  await sleep(25_000);
  check('private table hidden from C before the invite', (await rowOf(C.page, T2.id).count()) === 0);
  await shot(C, '06-lobby-private-hidden');
  // Filters: heads-up only, then 3–6 max (none of the heads-up tables).
  await C.page.locator('.seg button', { hasText: 'Heads-up' }).click();
  const huRows = await C.page.locator('.tlist tbody tr:not(.tlist__note)').allTextContents();
  check('filter "Heads-up" lists heads-up tables only', huRows.length > 0 && huRows.every((r) => /Heads-up/.test(r)), `${huRows.length} rows`);
  await C.page.locator('.seg button', { hasText: '3–6 max' }).click();
  const sixRows = await C.page.locator('.tlist tbody tr:not(.tlist__note)').allTextContents();
  check('filter "3–6 max" hides the heads-up tables', sixRows.every((r) => !r.includes(`#${T1.id} ·`)), `${sixRows.length} rows`);
  await C.page.locator('.seg button', { hasText: 'All' }).first().click();
  // C opens the invite link and joins.
  s = Date.now();
  await C.page.goto(T2.invite);
  await C.page.waitForSelector('[data-testid="invite-callout"]', { timeout: 60_000 });
  await shot(C, '07-invite-received');
  await openTableWindow(C, '[data-testid="invite-open"]');
  await C.page.waitForSelector('button.seat-empty', { timeout: 60_000 });
  await C.page.click('button.seat-empty');
  const jC = await joinOpenDialog(C, 0.1);
  report.timings['(3) C join by invite (click join → seated)'] = secs(jC.ms);
  mark('(3) C invite link → seated', s);
  const cMain = C.main ?? C.page;
  await cMain.goto(`${BASE}#/lobby`);
  await rowOf(cMain, T2.id).first().waitFor({ timeout: 60_000 });
  const privRow = await rowOf(cMain, T2.id).first().textContent();
  check('C lobby: the private table appears once invited and seated', /Seated|Invited/.test(privRow), privRow.replace(/\s+/g, ' ').slice(0, 80));
  await C.page.waitForSelector('.seat--mine', { timeout: 60_000 });
  await openTableWindow(A, '[data-testid="open-created"]');
  await A.page.waitForSelector('button.seat-empty', { timeout: 60_000 });
  await A.page.click('button.seat-empty');
  const jA2 = await joinOpenDialog(A, 0.1);
  report.timings['(3) A join own private table'] = secs(jA2.ms);
  const tHand2 = Date.now();
  // A leaves during the hand (CLIENT §4): its table window closes, the lobby in its main window
  // lists the table under "Finishing hands" and finishes the hand (A folds when its turn comes).
  const leftA = await leaveTable(A, { duringHand: true });
  report.timings['(3) A leaves during hand 2 (click → back in the lobby)'] = secs(leftA.ms);
  check('A left during hand 2 and is back in the lobby', leftA.inHand, `${secs(leftA.ms)} s`);
  const finishing = await A.page.waitForSelector(`[data-testid="finishing-${T2.id}"]`, { timeout: 60_000 }).catch(() => null);
  check('A lobby: hand 2 listed under "Finishing hands"', finishing !== null);
  await shot(A, '08a-finishing-hands');
  const acts2 = await playHand([C], () => 'C');
  report.timings['(3) hand 2: total to the result banner'] = secs(Date.now() - tHand2);
  report.hand2Actions = acts2.map((x) => `${x.who}:${x.key}:${secs(x.sentMs)}s`);
  const bannerC2 = (await C.page.textContent('.banner')) ?? '';
  check('hand 2 ended with A\'s automatic fold: C wins without folding', /You win/i.test(bannerC2) && acts2.every((x) => x.key === 'C'), `${report.hand2Actions.join(' ')} | ${bannerC2.slice(0, 60)}`);
  await shot(C, '08-fold-result');
  const rowGone = await A.page.waitForSelector(`[data-testid="finishing-${T2.id}"]`, { state: 'detached', timeout: 180_000 }).then(() => true, () => false);
  check('A lobby: the "Finishing hands" row went away when hand 2 ended (no penalty)', rowGone);
  s = Date.now();
  await waitSeatFreed(T2.id, 'A');
  await leaveTable(C);
  await waitSeatFreed(T2.id, 'C');
  mark('(4) A and C left after hand 2', s);

  // ---------------------------------------------------------------- (6) rotate the invite; the old link fails for B
  A.page = A.main ?? A.page;
  await A.page.goto(`${BASE}#/lobby`);
  await rowOf(A.page, T2.id).first().click();
  await A.page.waitForSelector('[data-testid="preview-invite"]', { timeout: 60_000 });
  const before = (await A.page.textContent('[data-testid="preview-invite"] code')).trim();
  s = Date.now();
  await A.page.click('[data-testid="preview-rotate"]');
  await A.page.waitForFunction((old) => document.querySelector('[data-testid="preview-invite"] code')?.textContent?.trim() !== old, before, { timeout: 180_000 });
  report.timings['(6) rotate invite (setInviteSigner)'] = secs(Date.now() - s);
  await shot(A, '09-invite-rotated');
  await collectTxs(A);
  s = Date.now();
  B.page = B.main ?? B.page;
  await B.page.goto(T2.invite);
  await B.page.waitForSelector('[data-testid="invite-stale"]', { timeout: 60_000 });
  report.timings['(6) old link refused for B (no prompt, proof or tx)'] = secs(Date.now() - s);
  check('old invite link: no "Open" button for B', (await B.page.$('[data-testid="invite-open"]')) === null);
  await shot(B, '10-old-invite-refused');

  // ---------------------------------------------------------------- (4) chips back in the free balances
  await sleep(4000);
  const chipsAtEnd = Object.fromEntries(await Promise.all(Object.entries(ADDR).map(async ([l, a]) => [l, (await freeChips(a)).toString()])));
  report.chipsAtEnd = chipsAtEnd;
  await Promise.all(all.map(collectTxs));
  // Money the wallets added to their game balances meanwhile (a buy-in above the game balance adds
  // the rest from the wallet): the bank's Deposited events, in chips.
  const deposits = await chain.getLogs({ address: deployment.bank, event: DEPOSITED, args: { player: Object.values(ADDR) }, fromBlock: blockAtStart, toBlock: 'latest' });
  const deposited = deposits.reduce((x, l) => x + l.args.amount, 0n);
  const sumStart = Object.values(chipsAtStart).reduce((x, y) => x + BigInt(y), 0n);
  const sumEnd = Object.values(chipsAtEnd).reduce((x, y) => x + BigInt(y), 0n);
  check('every chip is back in a free balance (sum = start + deposits; no penalties, nobody seated)', sumEnd === sumStart + deposited, `start ${sumStart}, deposited ${deposited}, end ${sumEnd}`);
  for (const id of [T1.id, T2.id]) {
    const tv = await chain.readContract({ address: deployment.core, abi: CORE_ABI, functionName: 'tableView', args: [BigInt(id)] }).catch(() => null);
    if (tv) check(`table #${id}: all seats empty`, tv.seats.every((x) => Number(x.status) === 0));
  }
} catch (e) {
  failure = e;
  console.error(`[live] FAILED: ${e.stack ?? e}`);
  for (const p of all) await p.page.screenshot({ path: path.join(SHOTS, `live-zz-failure-${p.label}.png`) }).catch(() => {});
  for (const p of all) report.errors.push(`${p.label} diagnostics:\n${await p.page.evaluate(() => window.__trustPoker?.diagnostics?.() ?? '').catch(() => '')}`);
} finally {
  clearInterval(poll);
  await Promise.all(all.map(collectTxs));
  // Gas and fees (in the gas token) per transaction, from the receipts.
  for (const p of all) {
    const rows = [];
    for (const x of p.txs.values()) {
      const r = await chain.getTransactionReceipt({ hash: x.hash }).catch(() => null);
      await sleep(300);
      if (!r) {
        rows.push({ label: x.label, hash: x.hash, status: 'no receipt' });
        continue;
      }
      rows.push({ label: x.label, hash: x.hash, status: r.status, gasUsed: Number(r.gasUsed), gwei: Number(formatUnits(r.effectiveGasPrice, 9)), fee: Number(formatUnits(r.gasUsed * r.effectiveGasPrice, PROFILE.nativeCurrency.decimals)) });
    }
    report.txs[p.label] = rows;
    const total = rows.reduce((x, r) => x + (r.fee ?? 0), 0);
    console.log(`[live] ${p.label}: ${rows.length} transactions, ${total.toFixed(4)} ${PROFILE.nativeCurrency.symbol} in fees`);
    const minutes = (Date.now() - p.rpc.since) / 60_000;
    report.rpc[p.label] = { ...p.rpc, perSecond: Math.round((p.rpc.http / (minutes * 60)) * 100) / 100 };
    console.log(`[live] ${p.label} RPC: ${p.rpc.http} HTTP requests (${report.rpc[p.label].perSecond}/s), ${p.rpc.calls} calls, errors ${JSON.stringify(p.rpc.errors)}`);
  }
  // The app's own view of RPC trouble (diagnostics: no keys or secrets, unit-tested).
  report.diagnostics = {};
  for (const p of all) {
    const d = await p.page.evaluate(() => window.__trustPoker?.diagnostics?.() ?? '').catch(() => '');
    report.diagnostics[p.label] = d.split('\n').filter((l) => /rpc|error|429|-320|rate/i.test(l)).slice(-40);
  }
  report.totalSeconds = secs(Date.now() - T0);
  fs.writeFileSync(path.join(OUT, `live-lobby-${NETWORK}.json`), JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  await browser.close();
  preview.kill();
}
if (failure) process.exit(1);
console.log(`[live] passed in ${secs(Date.now() - T0)} s; report ${path.join(OUT, `live-lobby-${NETWORK}.json`)}`);
