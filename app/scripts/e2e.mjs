// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end test of the BUILT app (vite preview) in two headless Chrome contexts against a local
// anvil deployment (scripts/e2e.sh prepares chain, config.json and the build). Two players with
// built-in wallets go through the connection wizard (incl. the wallet backup file) → (A) create a
// private table → invite link → (B) join by the link → (A) join → one heads-up hand to showdown
// (with pre-actions: a ticked Check preflop, a ticked "Call any" on the flop) →
// one hand ended by a fold (with release shares) → one hand with B's window hidden and a stale
// click from a second window (StaleAction) and a single A press (all-in only armed). A third player with a browser wallet (EIP-6963 stub)
// walks the wizard step by step — including a declined prompt — and takes a free seat from the
// lobby; a fourth wallet signs non-deterministically (random master key: backup, then restore on
// another device). Timings go to e2e-results/timings.json, screenshots to
// screenshots/real-*.png and screenshots/wizard-*.png.
//
//   node scripts/e2e.mjs --url http://127.0.0.1:4190/ [--headed] [--out <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { bytesToHex, createWalletClient, http, toFunctionSelector } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
// With the network in it, as the app writes it into the address (CLIENT §1.1): a `goto` then changes the
// route only and the built-in wallet stays unlocked. An address without it: scripts/e2e-money.mjs.
const BASE = `${arg('url', 'http://127.0.0.1:4190/')}?money=test`;
const SHOTS = path.join(APP, 'screenshots');
const OUT = arg('out', path.join(APP, 'e2e-results'));
const HEADED = process.argv.includes('--headed');
const PASSWORD = 'correct horse battery staple';
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

const t0 = Date.now();
const timings = {};
const mark = (name, since) => {
  timings[name] = Math.round((Date.now() - since) / 100) / 10;
  console.log(`[e2e] ${name}: ${timings[name]} s (total ${Math.round((Date.now() - t0) / 1000)} s)`);
};

const browser = await chromium.launch({
  headless: !HEADED,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
});
console.log(`[e2e] browser ${browser.version()}, app ${BASE}`);

async function player(label) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', locale: 'en-US' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || /\[trust-poker\]/.test(m.text())) console.log(`[${label}] ${m.type()}: ${m.text().slice(0, 300)}`);
  });
  return { label, context, page, errors };
}

/**
 * Clicks something that opens a table in its own window (tables in separate
 * windows): the player's page becomes that window; the previous one (`p.main`) keeps running and
 * would take the table's protocol over if the table window closed.
 */
async function openTableWindow(p, selector) {
  const [popup] = await Promise.all([p.context.waitForEvent('page', { timeout: 30_000 }), p.page.click(selector)]);
  await popup.waitForLoadState('domcontentloaded');
  popup.on('dialog', (d) => void d.accept());
  popup.on('pageerror', (e) => p.errors.push(`${p.label} (table window): ${e.message}`));
  p.main ??= p.page;
  p.page = popup;
  return popup;
}

async function shot(p, name, opts = {}) {
  await p.page.waitForTimeout(400); // let entrance animations (banner, dialog) finish
  await p.page.screenshot({ path: path.join(SHOTS, `real-${name}.png`), ...opts });
}


/** The connection wizard step on screen (CLIENT §4.1): its number and whether it is done. */
async function wizStep(p, n, timeout = 120_000) {
  await p.page.waitForSelector(`[data-testid="wiz-step"][data-step="${n}"]`, { timeout });
}

/** Nicknames registered by the players (fresh anvil per run: always free). */
const NICK = { A: 'e2e_alice', B: 'e2e_bob', C: 'e2e_carol' };

/** Types a nickname in the wizard's step 3 (or Settings) and waits for "free". */
async function typeNickname(p, name) {
  await p.page.fill('[data-testid="name-input"]', name);
  await p.page.waitForSelector('[data-testid="name-status"][data-state="ok"]', { timeout: 30_000 });
}

/**
 * A built-in wallet through the connection wizard: overview → step 1 (create; the backup file is
 * offered, not required) → step 2 automatic → step 3 nickname (owner USDC from the anvil dev faucet
 * first) → steps 4–6 silently → step 7 adds the suggested $10 to the game balance (the last step).
 * `backup`: 'skip' goes on without the file; 'locked' reloads first (the wallet is then stored but
 * locked, with no master key on this device yet), saves the file and unlocks.
 */
async function onboard(p, { screenshots = false, backup = 'skip' } = {}) {
  const page = p.page;
  await page.goto(`${BASE}#/welcome`, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="wiz-start"]', { timeout: 60_000 });
  if (screenshots) await shot(p, '01-welcome');
  await page.click('[data-testid="wiz-start"]');
  await wizStep(p, 1);
  await page.click('[data-testid="opt-builtin"]');
  await page.fill('[data-testid="create-password"]', PASSWORD);
  await page.fill('[data-testid="create-password2"]', PASSWORD);
  await page.click('[data-testid="create-submit"]');
  // Step 1 offers the wallet's backup file and is done without it (CLIENT §4.1): "Next" is there.
  await page.waitForSelector('[data-testid="wallet-backup"]', { timeout: 60_000 });
  await page.waitForSelector('[data-testid="wiz-step"][data-step="1"][data-done="true"] [data-testid="wiz-next"]', { timeout: 30_000 });
  if (backup === 'skip') {
    await page.click('[data-testid="wiz-next"]');
  } else {
    // Regression (desktop 0.4.180, 2026-12-02): a stored, locked wallet with no master key on this
    // device has no session; its saved backup was written down but the step never showed it.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="wallet-backup"]', { timeout: 60_000 });
    await page.waitForSelector('[data-testid="unlock-password"]', { timeout: 30_000 });
    await page.fill('[data-testid="backup-password"]', PASSWORD);
    await page.click('[data-testid="backup-export"]');
    await page.waitForSelector('[data-testid="backup-download"]', { timeout: 60_000 });
    if (screenshots) await shot(p, '01b-wallet-backup');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid="backup-download"]')]);
    const file = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    if (!file.address) throw new Error(`${p.label}: the wallet backup file has no address`);
    await page.waitForSelector('[data-testid="wallet-backup"]', { state: 'detached', timeout: 30_000 });
    await page.fill('[data-testid="unlock-password"]', PASSWORD);
    await page.click('[data-testid="unlock-submit"]');
  }
  // Step 2 is automatic with the built-in wallet; step 3 needs a nickname (and owner gas).
  await wizStep(p, 3);
  await page.click('[data-testid="dev-faucet"]');
  await page.waitForSelector('[data-testid="wiz-funds"].is-ok', { timeout: 60_000 });
  await typeNickname(p, NICK[p.label]);
  await page.click('[data-testid="register-name"]');
  // Steps 4–6 complete silently; step 7 needs the amount: $100, enough for the buy-ins below. (A
  // table window starts with the built-in wallet locked, so a join there cannot add money first.)
  await wizStep(p, 7);
  await page.fill('[data-testid="deposit-amount"]', '100');
  await page.click('[data-testid="deposit-send"]');
  // Nothing to download: step 7 is the last one.
  await page.waitForSelector('[data-testid="wiz-ready"]', { timeout: 120_000 });
  if (screenshots) await shot(p, '02-setup-ready');
}

/** Sits at the first empty seat of the open table. */
async function sit(p) {
  const page = p.page;
  await page.waitForSelector('button.seat-empty', { timeout: 60_000 });
  await page.click('button.seat-empty');
  await page.waitForSelector('[data-testid="join-submit"]');
  // The buy-in ($24 + $2 bond) is more than the game balance ($10): the rest comes from the wallet.
  // A built-in wallet is locked in a new window and a table window has no menu: the buy-in dialog
  // asks for the password in place.
  if (await page.$('[data-testid="unlock-here"]')) {
    await page.fill('[data-testid="unlock-here-password"]', PASSWORD);
    await page.click('[data-testid="unlock-here-submit"]');
    await page.waitForSelector('[data-testid="unlock-here"]', { state: 'detached', timeout: 60_000 });
    console.log(`[e2e] ${p.label}: built-in wallet unlocked in the buy-in dialog of the table window`);
  }
  await page.click('[data-testid="join-submit"]:not([disabled])', { timeout: 60_000 });
  await page.waitForSelector('.seat--mine', { timeout: 120_000 });
}

/**
 * Plays until the result banner shows on both pages; `policy(label, i)` returns 'C' or 'F' per turn;
 * a turn is recognised by the Check/Call button (CLIENT §4: no Fold button while checking is free);
 * `after(i)` runs after the i-th action (e.g. a reload mid-hand).
 */
async function playHand(players, policy, timeoutMs = 600_000, after = async () => {}) {
  const end = Date.now() + timeoutMs;
  const acted = [];
  for (;;) {
    if (Date.now() > end) throw new Error('hand did not finish in time');
    let busy = false;
    for (const p of players) {
      const bar = await p.page.$('.abtn--call');
      if (bar) {
        const key = policy(p.label, acted.length);
        acted.push(`${p.label}:${key}`);
        await p.page.keyboard.press(key);
        busy = true;
        // The bar is locked while the action is built and mined; wait until it is sent and gone.
        await p.page.waitForFunction(() => !document.querySelector('.abtn--call') && !document.querySelector('[data-testid="action-sending"]'), null, { timeout: 120_000 });
        await after(acted.length);
      }
    }
    const banners = await Promise.all(players.map((p) => p.page.$('.banner')));
    if (banners.every(Boolean)) return acted;
    if (!busy) await players[0].page.waitForTimeout(700);
  }
}

/**
 * A browser wallet for the page: an EIP-6963 provider whose requests are answered in Node with a
 * local key (signing and sending through the anvil RPC). Every request that a real wallet would
 * show as a prompt is counted.
 */
async function withFakeWallet(p, privateKey, rpcUrl, chainId, { declineFirst = null, randomMaster = false } = {}) {
  const account = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({ account, transport: http(rpcUrl) });
  const prompts = [];
  // Like a fresh MetaMask: on Ethereum mainnet, the network not added yet (switch → 4902 → add).
  let current = 1;
  let added = false;
  let declined = false;
  // Errors cross exposeFunction as messages; "[code] message" is turned back into an EIP-1193 error.
  const rpcError = (code, message) => new Error(`[${code}] ${message}`);
  await p.context.exposeFunction('__fakeWallet', async (method, paramsJson) => {
    const params = JSON.parse(paramsJson ?? '[]');
    switch (method) {
      case 'eth_requestAccounts':
        prompts.push('connect');
        return [account.address];
      case 'eth_accounts':
        return [account.address];
      case 'eth_chainId':
        return `0x${current.toString(16)}`;
      case 'wallet_switchEthereumChain':
        if (Number(params[0].chainId) !== chainId) throw rpcError(4902, 'Unrecognized chain ID');
        if (!added) throw rpcError(4902, 'Unrecognized chain ID. Try adding the chain using wallet_addEthereumChain first.');
        prompts.push(method);
        current = chainId;
        return null;
      case 'wallet_addEthereumChain':
        prompts.push(method);
        added = true;
        current = Number(params[0].chainId);
        return null;
      case 'eth_signTypedData_v4': {
        const typed = JSON.parse(params[1]);
        if (current !== Number(typed.domain.chainId)) throw rpcError(-32602, `Provided chainId "${typed.domain.chainId}" must match the active chainId "${current}"`);
        if (declineFirst === typed.primaryType && !declined) {
          declined = true;
          prompts.push(`declined ${typed.primaryType}`);
          throw rpcError(4001, 'User rejected the request.');
        }
        prompts.push(`sign ${typed.primaryType}`);
        // A wallet whose signatures are not deterministic (some contract wallets): the two
        // MasterKey signatures differ, so the app falls back to a random master key (PROTOCOL §11).
        if (randomMaster && typed.primaryType === 'MasterKey') return `${bytesToHex(crypto.getRandomValues(new Uint8Array(64)))}1b`;
        const { EIP712Domain: _d, ...types } = typed.types;
        // Over EIP-1193 numbers arrive as decimal strings; viem's signer wants bigints for (u)int fields.
        const message = Object.fromEntries(
          Object.entries(typed.message).map(([k, v]) => [k, /^u?int/.test(types[typed.primaryType].find((f) => f.name === k)?.type ?? '') ? BigInt(v) : v]),
        );
        const domain = { ...typed.domain, ...(typed.domain.chainId !== undefined ? { chainId: Number(typed.domain.chainId) } : {}) };
        return account.signTypedData({ domain, types, primaryType: typed.primaryType, message });
      }
      case 'eth_sendTransaction': {
        const tx = params[0];
        prompts.push(`send ${tx.data ? tx.data.slice(0, 10) : 'value'}`);
        const big = (v) => (v === undefined || v === null ? undefined : BigInt(v));
        return wallet.sendTransaction({ to: tx.to, data: tx.data, value: big(tx.value), gas: big(tx.gas), nonce: tx.nonce === undefined ? undefined : Number(tx.nonce), chain: null });
      }
      default:
        throw new Error(`fake wallet: unsupported ${method}`);
    }
  });
  await p.context.addInitScript(() => {
    const listeners = {};
    const call = async (method, params) => {
      try {
        return await window.__fakeWallet(method, JSON.stringify(params ?? [], (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v)));
      } catch (e) {
        const m = /\[(-?\d+)\] ([^\n]*)/.exec(String(e?.message ?? e));
        throw m ? Object.assign(new Error(m[2]), { code: Number(m[1]) }) : e;
      }
    };
    const provider = {
      request: async ({ method, params }) => {
        const r = await call(method, params);
        if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
          const id = await call('eth_chainId');
          for (const f of listeners.chainChanged ?? []) f(id);
        }
        return r;
      },
      on: (event, f) => void (listeners[event] ??= []).push(f),
      removeListener: (event, f) => void (listeners[event] = (listeners[event] ?? []).filter((x) => x !== f)),
    };
    const announce = () =>
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: { uuid: 'e2e', name: 'E2E Wallet', icon: '', rdns: 'test.e2e' }, provider }) }));
    window.addEventListener('eip6963:requestProvider', announce);
  });
  return prompts;
}

/**
 * The page's document reports itself hidden (or visible again) and fires visibilitychange: the
 * app's background mode (seated tables poll every 3 s, lobby polls pause). Headless Chrome keeps
 * every page visible, so the state is set from the page.
 */
async function setHidden(page, hidden) {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/** Selectors of the snapshot reads (tableView, handView, obligations): held back to make a window stale. */
const SNAPSHOT_SELECTORS = ['tableView', 'handView', 'obligations'].map((f) => toFunctionSelector(`function ${f}(uint256)`));
const DEPOSIT_WITH_PERMIT = toFunctionSelector('function depositWithPermit(uint256,uint256,uint8,bytes32,bytes32)');

/** Fails this page's snapshot reads (its view stays on the last snapshot); other RPC calls pass. */
async function freezeSnapshot(page, rpcUrl) {
  await page.route(
    (u) => u.href.startsWith(rpcUrl),
    (route) => {
      let body;
      try {
        body = JSON.parse(route.request().postData() ?? 'null');
      } catch {
        body = null;
      }
      const calls = Array.isArray(body) ? body : [body];
      const read = calls.some((c) => c?.method === 'eth_call' && SNAPSHOT_SELECTORS.some((sel) => String(c.params?.[0]?.data ?? c.params?.[0]?.input ?? '').startsWith(sel)));
      return read ? route.abort() : route.continue();
    },
  );
}

let failed = null;
const A = await player('A');
const B = await player('B');
try {
  // ------------------------------------------------------------ connection wizard (both players in parallel)
  const tOnb = Date.now();
  await Promise.all([onboard(A, { screenshots: true, backup: 'locked' }), onboard(B, { backup: 'skip' })]);
  mark('connection wizard, both players', tOnb);

  // ------------------------------------------------------------ A creates a private heads-up table
  const tCreate = Date.now();
  await A.page.goto(`${BASE}#/lobby/create`);
  await A.page.waitForSelector('.dialog');
  await A.page.locator('.dialog .seg').first().locator('button', { hasText: /^2$/ }).click();
  await shot(A, '03-create-table');
  await A.page.click('[data-testid="create-submit"]');
  await A.page.waitForSelector('[data-testid="invite-link"]', { timeout: 120_000 });
  const invite = (await A.page.textContent('[data-testid="invite-link"]')).trim();
  mark('create private table', tCreate);
  console.log(`[e2e] invite link ${invite.replace(/0x[0-9a-f]{64}/i, '0x<key>')}`);
  await shot(A, '04-invite-link');
  await openTableWindow(A, '[data-testid="open-created"]');

  // ------------------------------------------------------------ joins
  const tJoin = Date.now();
  await sit(A);
  mark('A join (key proof + tx)', tJoin);
  // A table's own window shows only the table: no app menu (CLIENT §4).
  await A.page.waitForSelector('.tscreen--window');
  if (await A.page.$('.topbar')) throw new Error('A: the table window shows the app menu');
  const tJoinB = Date.now();
  await B.page.goto(invite);
  await B.page.waitForSelector('[data-testid="invite-open"]', { timeout: 60_000 });
  await shot(B, '05-invite-received');
  await openTableWindow(B, '[data-testid="invite-open"]');
  await sit(B);
  mark('B join by invite (key proof + tx)', tJoinB);

  // ------------------------------------------------------------ table windows: one engine per table
  // Each player's table window leads its table (Web Locks); the lobby window behind it queues and
  // would continue the protocol if the table window closed — the note under the seat says so.
  await A.page.waitForSelector('[data-testid="window-note"][data-state="window.handover"]', { timeout: 60_000 });
  await shot(A, '05b-table-window-note');
  // A link to another page in the table window (regression: browsing the app there broke it)
  // opens in the main window, during key generation / shuffling; the table window stays on its
  // table and the hand goes on.
  const tTrip = Date.now();
  await A.page.evaluate(() => {
    location.hash = '#/lobby';
  });
  await A.main.waitForSelector('.tlist', { timeout: 30_000 });
  if (new URL(A.main.url()).hash !== '#/lobby') throw new Error(`A: the main window shows ${A.main.url()}, not the lobby`);
  await A.page.waitForFunction(() => /^#\/table\/\d+$/.test(location.hash), null, { timeout: 10_000 });
  if (await A.page.$('.tlist, .topbar')) throw new Error('A: the table window showed the lobby');
  await A.page.waitForSelector('.seat--mine', { timeout: 60_000 });
  mark('A table window: a lobby link opens in the main window during the hand', tTrip);

  // ------------------------------------------------------------ hand 1: to showdown (check / call)
  const tHand1 = Date.now();
  await A.page.waitForSelector('.status, .abtn--call', { timeout: 120_000 });
  await shot(A, '06-protocol-progress');
  await Promise.race([A.page.waitForSelector('.abtn--call', { timeout: 300_000 }), B.page.waitForSelector('.abtn--call', { timeout: 300_000 })]);
  mark('hand 1: keys, shuffles and deal', tHand1);
  const acting = (await A.page.$('.abtn--call')) ? A : B;
  await shot(acting, '07-headsup-preflop-action');

  // Pre-actions (CLIENT §4) on the real engine. Preflop the big blind ticks Check while the button
  // acts; the button calls (the bet stays the big blind), so the big blind's check is sent by the
  // tick and its buttons never appear. On the flop the button ticks "Call any" while the big blind
  // acts first: it checks for the button. On the turn the boxes are back, nothing ticked.
  const tPre = Date.now();
  const bigBlind = acting === A ? B : A;
  const actTxs = (p) => p.page.evaluate(() => window.__trustPoker.txs().filter((t) => /^act /.test(t.label)).length);
  const watchButtons = (p) =>
    p.page.evaluate(() => {
      window.__sawButtons = !!document.querySelector('.abtn--call');
      new MutationObserver(() => {
        if (document.querySelector('.abtn--call')) window.__sawButtons = true;
      }).observe(document.body, { subtree: true, childList: true });
    });
  const preLabels = (p) => p.page.$$eval('[data-testid="pre-actions"] button', (b) => b.map((x) => x.querySelector('span:nth-child(2)').textContent));
  const tick = async (p, kind) => {
    await p.page.click(`[data-testid="pre-${kind}"]`);
    await p.page.waitForSelector(`[data-testid="pre-${kind}"][aria-checked="true"]`, { timeout: 5_000 });
  };
  await bigBlind.page.waitForSelector('[data-testid="pre-actions"]', { timeout: 60_000 });
  if ((await preLabels(bigBlind)).join('|') !== 'Check/Fold|Check|Call any') throw new Error(`${bigBlind.label}: pre-actions ${await preLabels(bigBlind)}`);
  await tick(bigBlind, 'checkCall');
  await shot(bigBlind, '07a-pre-action-check');
  await watchButtons(bigBlind);
  const bbActs = await actTxs(bigBlind);
  await acting.page.keyboard.press('C'); // the button calls the big blind
  await bigBlind.page.waitForFunction((n) => window.__trustPoker.txs().filter((t) => /^act /.test(t.label)).length > n, bbActs, { timeout: 120_000 });
  if (await bigBlind.page.evaluate(() => window.__sawButtons)) throw new Error(`${bigBlind.label}: buttons shown although Check was ticked`);
  console.log(`[e2e] hand 1: ${bigBlind.label} (big blind) checked by a ticked pre-action`);
  // Flop: the big blind acts first, the button waits.
  await bigBlind.page.waitForSelector('.abtn--call', { timeout: 180_000 });
  await acting.page.waitForSelector('[data-testid="pre-actions"]', { timeout: 60_000 });
  await tick(acting, 'callAny');
  await watchButtons(acting);
  const buttonActs = await actTxs(acting);
  await bigBlind.page.keyboard.press('C'); // the big blind checks
  await acting.page.waitForFunction((n) => window.__trustPoker.txs().filter((t) => /^act /.test(t.label)).length > n, buttonActs, { timeout: 120_000 });
  if (await acting.page.evaluate(() => window.__sawButtons)) throw new Error(`${acting.label}: buttons shown although "Call any" was ticked`);
  console.log(`[e2e] hand 1: ${acting.label} (button) checked on the flop by "Call any"`);
  // Turn: the tick did not carry over to the new betting round.
  await bigBlind.page.waitForSelector('.abtn--call', { timeout: 180_000 });
  await acting.page.waitForSelector('[data-testid="pre-actions"]', { timeout: 60_000 });
  if (await acting.page.$('[data-testid="pre-actions"] [aria-checked="true"]')) throw new Error(`${acting.label}: a pre-action carried over to the turn`);
  mark('hand 1: pre-actions (preflop check, flop "Call any")', tPre);
  // CLIENT §9: reload mid-hand recovers the cards. After the first two actions B reloads (the
  // stay-online guard asks; the test confirms). The built-in wallet is then locked, but the master
  // secret on the device keeps the session key and the automation running.
  // (B.page is B's table window, which accepts dialogs already: openTableWindow.)
  let reloadedCards = 0;
  const acts1 = await playHand([A, B], () => 'C', 600_000, async (n) => {
    if (n !== 2) return;
    const tReload = Date.now();
    // Not 'networkidle': a seated client polls every 0.5 s during its hands, so the network is
    // rarely idle and the wait measured that, not the recovery (22–27 s, near the 30 s timeout).
    await B.page.reload({ waitUntil: 'domcontentloaded' });
    await B.page.waitForSelector('.seat--mine', { timeout: 60_000 });
    await B.page.waitForFunction(() => [...document.querySelectorAll('.seat--mine .pcard[aria-label]')].filter((e) => !/Face-down/.test(e.getAttribute('aria-label') ?? '')).length >= 2, null, { timeout: 60_000 });
    reloadedCards = await B.page.$$eval('.seat--mine .pcard[aria-label]', (els) => els.length);
    mark('B reload mid-hand → own hole cards back', tReload);
    await shot(B, '07b-after-reload-mid-hand');
  });
  const tShown = Date.now(); // both result banners are up
  if (reloadedCards < 2) throw new Error('B did not get its hole cards back after the reload');
  mark('hand 1 to showdown (total, incl. the lobby round trip and the reload)', tHand1);
  console.log(`[e2e] hand 1 actions: ${acts1.join(' ')}`);
  for (const p of [A, B]) {
    // Showdown: both hands shown (four face-up hole cards on the felt).
    const faces = await p.page.$$eval('.seat .pcard[aria-label]', (els) => els.filter((e) => !/Face-down/.test(e.getAttribute('aria-label') ?? '')).length);
    if (faces < 4) throw new Error(`${p.label}: expected both hands shown at showdown, found ${faces} face-up hole cards`);
  }
  await shot(A, '08-showdown-result');
  await shot(B, '08b-showdown-result-other-player');
  // Nicknames instead of addresses (CLIENT §4.2): on the seats and in the hand log of both players.
  for (const [p, own, other] of [[A, NICK.A, NICK.B], [B, NICK.B, NICK.A]]) {
    const seatNames = await p.page.$$eval('.seat [data-testid="player-name"]', (els) => els.map((e) => e.textContent));
    if (!seatNames.includes(own) || !seatNames.includes(other)) throw new Error(`${p.label}: nicknames missing on the seats (${seatNames.join(', ')})`);
    const log = await p.page.textContent('.tside__body');
    if (!(log ?? '').includes(other)) throw new Error(`${p.label}: the hand log does not name ${other}`);
    if (/0x[0-9a-f]{4}…/i.test(seatNames.join(' '))) throw new Error(`${p.label}: an address shown instead of a nickname`);
  }
  console.log(`[e2e] nicknames on seats and in the hand log: ${NICK.A}, ${NICK.B}`);

  // The finished hand stays on screen for 4 s after its banner appeared: the next hand starts no
  // sooner than 5 s after it ended (this client's startHand pause, START_PAUSE_SHOWDOWN_S) and the
  // showdown is held 6 s. Counted from the banner, not from here: a prepared next hand deals
  // within about a second of its start, and the new hole cards end the hold.
  await A.page.waitForTimeout(Math.max(0, tShown + 4000 - Date.now()));
  for (const p of [A, B]) if (!(await p.page.$('.banner'))) throw new Error(`${p.label}: the showdown vanished within 4 s`);

  // ------------------------------------------------------------ hand 2: first player to act folds
  const tHand2 = Date.now();
  await Promise.race([A.page.waitForSelector('.abtn--call', { timeout: 300_000 }), B.page.waitForSelector('.abtn--call', { timeout: 300_000 })]);
  mark('hand 2: keys, shuffles and deal (incl. the 5–8 s pause)', tHand2);
  // After the fold: "You folded" (regression: it said "Deadline passed — anyone may call timeout()").
  let overdueSeen = '';
  let watching = true;
  const watchOverdue = (async () => {
    while (watching) {
      for (const p of [A, B]) {
        const w = await p.page.$eval('.status--warn', (e) => e.textContent).catch(() => null);
        if (w && /Deadline passed/.test(w)) overdueSeen = `${p.label}: ${w}`;
      }
      await A.page.waitForTimeout(250);
    }
  })();
  // The folder sees "You folded" while the hand waits, or — when the designated seat settles at once
  // (CLIENT §4) — the result banner right after its fold: both are fine; "Deadline passed" is not.
  const foldSeen = Promise.any(
    [A, B].map((p) =>
      p.page
        .waitForFunction(() => !!document.querySelector('[data-testid="status-folded"]') || /Everyone else folded/.test(document.querySelector('.banner')?.textContent ?? ''), null, { timeout: 120_000 })
        .then(() => p),
    ),
  );
  void foldSeen.then((p) => shot(p, '09a-you-folded')).catch(() => {});
  const acts2 = await playHand([A, B], (_l, i) => (i === 0 ? 'F' : 'C'));
  watching = false;
  await watchOverdue;
  await foldSeen.catch(async () => {
    const seen = await Promise.all([A, B].map(async (p) => `${p.label}: ${(await p.page.textContent('.banner').catch(() => null)) ?? (await p.page.textContent('[role="status"]').catch(() => '?'))}`));
    throw new Error(`no "You folded" status after the fold (actions ${acts2.join(' ')}; ${seen.join(' | ')})`);
  });
  if (overdueSeen) throw new Error(`"Deadline passed" shown after a fold (${overdueSeen})`);
  mark('hand 2 fold (total)', tHand2);
  console.log(`[e2e] hand 2 actions: ${acts2.join(' ')}`);
  if (acts2.length !== 1 || !acts2[0].endsWith(':F')) throw new Error(`hand 2: expected exactly one action (a fold), got ${acts2.join(' ')}`);
  for (const p of [A, B]) {
    const banner = await p.page.textContent('.banner');
    if (!/Everyone else folded/.test(banner ?? '')) throw new Error(`${p.label}: fold result banner missing (${banner})`);
    // Own cards stay to the end, faded after the fold; nobody sees the other's (CLIENT §4 "Own cards").
    const seen = await p.page.evaluate(() => {
      const faces = (sel) => [...document.querySelectorAll(`${sel} .pcard[aria-label]`)].filter((e) => !/Face-down/.test(e.getAttribute('aria-label') ?? '')).length;
      return `own ${faces('.seat--mine .seat__cards:not(.seat__cards--folded)')}, own folded ${faces('.seat--mine .seat__cards--folded')}, others ${faces('.seat:not(.seat--mine)')}`;
    });
    const want = acts2[0].startsWith(p.label) ? 'own 0, own folded 2, others 0' : 'own 2, own folded 0, others 0';
    if (seen !== want) throw new Error(`${p.label}: hole cards after the fold: ${seen} (expected ${want})`);
  }
  await shot(A, '09-fold-result');

  // ------------------------------------------------------------ hand 3: hidden tab + a stale click
  // B's table window is hidden for the whole hand (the app's background mode; the poll loop and
  // retries run on Worker timers, which a hidden tab does not throttle). The player first to act
  // also opens the table in its lobby window, whose snapshot reads are then held back: after the
  // preflop is over there, a click in that stale window names an old turn (PROTOCOL §7.2),
  // the contract answers StaleAction and the client shows the fresh state without an error.
  const tHand3 = Date.now();
  const rpcUrl = (await (await fetch(new URL('config.json', BASE))).json()).network.rpcUrls[0];
  await setHidden(B.page, true);
  if (!B.page.workers().some((w) => w.url().startsWith('blob:'))) throw new Error('B: no timer worker (blob:) in the table window');
  await Promise.race([A.page.waitForSelector('.abtn--call', { timeout: 300_000 }), B.page.waitForSelector('.abtn--call', { timeout: 300_000 })]);
  mark('hand 3 (B hidden): keys, shuffles and deal', tHand3);
  const X = (await A.page.$('.abtn--call')) ? A : B;
  const Y = X === A ? B : A;
  await X.main.goto(`${BASE}${new URL(X.page.url()).hash}`);
  await X.main.waitForSelector('.abtn--call', { timeout: 60_000 });
  await freezeSnapshot(X.main, rpcUrl);
  const actIn = async (p, page, key) => {
    await page.keyboard.press(key);
    await page.waitForFunction(() => !document.querySelector('.abtn--call') && !document.querySelector('[data-testid="action-sending"]'), null, { timeout: 120_000 });
    console.log(`[e2e] hand 3: ${p.label} ${key}`);
  };
  await actIn(X, X.page, 'C'); // preflop: call
  await Y.page.waitForSelector('.abtn--call', { timeout: 120_000 });
  await actIn(Y, Y.page, 'C'); // preflop: check → the flop is revealed
  // Flop betting has started (the big blind acts first after the flop).
  await Promise.race([X.page.waitForSelector('.abtn--call', { timeout: 180_000 }), Y.page.waitForSelector('.abtn--call', { timeout: 180_000 })]);
  if (!(await X.main.$('.abtn--call'))) throw new Error(`${X.label}: the frozen window no longer shows the preflop turn`);
  const toastsBefore = await X.main.$$eval('[data-testid="toast-error"]', (els) => els.length);
  await X.main.keyboard.press('C');
  await X.main.waitForFunction(() => window.__trustPoker.diagnostics().includes('StaleAction'), null, { timeout: 60_000 });
  await X.main.waitForFunction(() => !document.querySelector('[data-testid="action-sending"]'), null, { timeout: 60_000 });
  const toastsAfter = await X.main.$$eval('[data-testid="toast-error"]', (els) => els.length);
  if (toastsAfter > toastsBefore) throw new Error(`${X.label}: StaleAction showed an error toast`);
  if (await X.main.evaluate(() => window.__trustPoker.txs().some((t) => /^act /.test(t.label)))) throw new Error(`${X.label}: the stale click sent a transaction`);
  await X.main.unrouteAll({ behavior: 'ignoreErrors' });
  console.log(`[e2e] hand 3: ${X.label}'s stale window click → StaleAction, no transaction, no error`);
  await X.main.goto(`${BASE}#/lobby`);
  // Keyboard all-in needs a second A within 2 s: one press only arms it.
  const onTurn = (await Y.page.$('.abtn--call')) ? Y : X;
  await onTurn.page.waitForSelector('.abtn--call', { timeout: 60_000 });
  await onTurn.page.keyboard.press('A');
  await onTurn.page.waitForSelector('[data-testid="allin-armed"]', { timeout: 5_000 });
  await shot(onTurn, '09c-allin-press-again');
  await onTurn.page.waitForSelector('[data-testid="allin-armed"]', { state: 'detached', timeout: 5_000 });
  if (!(await onTurn.page.$('.abtn--call')) || (await onTurn.page.$('[data-testid="action-sending"]'))) throw new Error(`${onTurn.label}: a single A sent an action`);
  console.log(`[e2e] hand 3: ${onTurn.label} pressed A once → "press A again", nothing sent`);
  const acts3 = await playHand([A, B], () => 'C');
  mark('hand 3 with B hidden (total)', tHand3);
  console.log(`[e2e] hand 3 remaining actions: ${acts3.join(' ')}`);
  await setHidden(B.page, false);

  // ------------------------------------------------------------ the table's hand history (side panel)
  // The hand history of this table in the table window's side panel, next to the
  // hand log; one hand's details there too, with nicknames of the players at hand start.
  await A.page.click('[data-testid="side-tab-history"]');
  await A.page.waitForFunction(() => document.querySelectorAll('[data-testid="table-history"] .hitem').length >= 3, null, { timeout: 120_000 });
  await shot(A, '09d-table-history');
  await A.page.click('[data-testid="table-history"] .hitem >> nth=-1'); // hand 1: the showdown
  await A.page.waitForSelector('[data-testid="hand-detail"]');
  const handText = (await A.page.textContent('[data-testid="hand-detail"]')) ?? '';
  if (!handText.includes(NICK.B) || !handText.includes('You')) throw new Error(`table history: hand 1 does not name the players (${handText.slice(0, 200)})`);
  await shot(A, '09e-table-history-hand');
  await A.page.click('[data-testid="table-history-back"]');
  await A.page.click('[data-testid="side-tab-log"]');
  console.log('[e2e] table history: three hands in the side panel, hand 1 with both players');

  // ------------------------------------------------------------ amounts in big blinds (table footer toggle)
  await A.page.click('[data-testid="units-toggle"] .switch');
  await A.page.waitForFunction(() => /BB/.test(document.querySelector('.seat--mine .seat__stack')?.textContent ?? ''), null, { timeout: 10_000 });
  await shot(A, '09b-amounts-in-bb');
  await A.page.click('[data-testid="units-toggle"] .switch');
  await A.page.waitForFunction(() => !/BB/.test(document.querySelector('.seat--mine .seat__stack')?.textContent ?? 'BB'), null, { timeout: 10_000 });

  // ------------------------------------------------------------ Settings → Nickname: change
  // A renames in the main window (the table window's built-in wallet is locked: owner actions need
  // the password there). Nicknames are read once per session (CLIENT §4.2): B (seated at the same
  // table) sees the new name after reloading its main window.
  const tRename = Date.now();
  await A.main.goto(`${BASE}#/settings/nickname`);
  await typeNickname({ ...A, page: A.main }, 'e2e_alice2');
  await A.main.click('[data-testid="settings-name-save"]');
  await A.main.waitForFunction(() => document.querySelector('[data-testid="settings-nickname"]')?.textContent?.includes('e2e_alice2'), null, { timeout: 60_000 });
  await shot({ ...A, page: A.main }, '10-settings-nickname');
  await B.main.goto(`${BASE}#/lobby`);
  await B.main.reload();
  await B.main.waitForFunction(() => [...document.querySelectorAll('[data-testid="players-now"] [data-testid="player-name"]')].some((e) => e.textContent === 'e2e_alice2'), null, { timeout: 60_000 });
  mark('A renames in Settings → B sees the new name after a reload', tRename);
  NICK.A = 'e2e_alice2';

  // ------------------------------------------------------------ Wallet panel and account menu
  // In the main window: a table window has no app menu.
  const AM = { ...A, page: A.main };
  await A.main.goto(`${BASE}#/settings/wallet`);
  await A.main.waitForSelector('[data-testid="wallet-panel"] [data-testid="wallet-seats"]', { timeout: 30_000 });
  const seatsText = await A.main.textContent('[data-testid="wallet-seats"]');
  if (!/#2/.test(seatsText ?? '')) throw new Error(`wallet panel: table #2 missing from money at tables (${seatsText})`);
  await A.main.evaluate(() => document.getElementById('s-wallet')?.scrollIntoView());
  await shot(AM, '11-wallet-panel');
  await A.main.click('[data-testid="top-account"]');
  await A.main.waitForSelector('[data-testid="account-menu"]');
  await shot(AM, '12-account-menu');
  await A.main.keyboard.press('Escape');

  // ------------------------------------------------------------ Settings → Export
  // Regression (2026-12-02): a dialog took the focus back on every app state update, so a password
  // could not be typed. A is seated, so the state changes every few seconds (the table is read every
  // second, balances every 15 s). The export then downloads the encrypted backup.
  const tExport = Date.now();
  await A.main.click('[data-testid="export-wallet"]');
  const exportPw = A.main.locator('.dialog form input[type="password"]');
  await exportPw.click();
  await exportPw.pressSequentially('correct', { delay: 50 });
  await A.main.waitForTimeout(20_000);
  if (!(await exportPw.evaluate((el) => el === document.activeElement))) throw new Error('export dialog: the password field lost the focus while the app state changed');
  await exportPw.fill(PASSWORD);
  await A.main.click('.dialog form button');
  const [exported] = await Promise.all([A.main.waitForEvent('download'), A.main.click('[data-testid="export-download"]')]);
  if (!JSON.parse(fs.readFileSync(await exported.path(), 'utf8')).address) throw new Error('export: the backup file has no address');
  await A.main.keyboard.press('Escape');
  await A.main.waitForSelector('.dialog', { state: 'detached', timeout: 5000 });
  mark('Settings → Export keeps the focus, downloads the backup, Escape closes', tExport);

  // ------------------------------------------------------------ leaving closes the table window
  // After the player leaves, the table window closes itself once everything is done
  // (the seat is free, its money back on the game balance, nothing of this window needed). During a
  // hand the leave waits for its end: the running hand is folded out.
  const tLeave = Date.now();
  const bClosed = B.page.waitForEvent('close', { timeout: 600_000 });
  await B.page.click('[data-testid="leave-table"]');
  const inHand = await B.page.waitForSelector('[data-testid="leave-confirm"]', { timeout: 2000 }).catch(() => null);
  if (inHand) await B.page.click('[data-testid="leave-confirm"]');
  // Fold whatever hand is still running for B (one may also start before the leave is mined).
  let leaveDone = null;
  const leftShown = B.page.waitForSelector('[data-testid="left-table"]', { timeout: 600_000 }).then(
    () => (leaveDone = { ok: true }),
    (e) => (leaveDone = { ok: false, e }),
  );
  while (!leaveDone) {
    for (const p of [A, B]) {
      if (!(await p.page.$('.abtn--call').catch(() => null))) continue;
      await p.page.keyboard.press('F').catch(() => {});
      await p.page.waitForFunction(() => !document.querySelector('.abtn--call') && !document.querySelector('[data-testid="action-sending"]'), null, { timeout: 120_000 }).catch(() => {});
    }
    if (!leaveDone) await A.page.waitForTimeout(700);
  }
  await leftShown;
  if (!leaveDone.ok) throw new Error(`B: no "You left the table" in the table window (${leaveDone.e.message})`);
  await shot(B, '12b-left-table-closing');
  await bClosed;
  B.page = B.main;
  // B's seat is free on A's table (shown as "Empty": A is seated and cannot take a second seat).
  await A.page.waitForFunction(() => document.querySelectorAll('.seat--mine').length === 1 && document.querySelectorAll('.seat-empty').length >= 1, null, { timeout: 60_000 });
  mark(`B leaves${inHand ? ' after the running hand' : ''} → B's table window closes itself`, tLeave);

  // ------------------------------------------------------------ browser wallet: prompts to a seat
  // Player C onboards with a browser wallet (EIP-6963) and sits at the public table #1 of
  // Deploy.s.sol. Counts what a real wallet would show (CLIENT §4.1, §9: eight confirmations
  // after connecting; the master key is signed twice by protocol).
  const C = await player('C');
  const cfg = await (await fetch(new URL('config.json', BASE))).json();
  // anvil dev key 9 (public test key, "test … junk" mnemonic).
  const prompts = await withFakeWallet(C, '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6', cfg.network.rpcUrls[0], cfg.network.chainId, { declineFirst: 'SessionGrant' });
  // The connection wizard (CLIENT §4.1), one screenshot per step: wizard-*.png.
  const wshot = async (name) => {
    await C.page.evaluate(() => window.scrollTo(0, 0));
    await C.page.waitForTimeout(300);
    await C.page.screenshot({ path: path.join(SHOTS, `wizard-${name}.png`), fullPage: true });
  };
  const tC = Date.now();
  await C.page.goto(`${BASE}#/welcome`, { waitUntil: 'networkidle' });
  await C.page.waitForSelector('[data-testid="wiz-start"]');
  await wshot('00-welcome');
  // Regression (2026-12-01): without a wallet the gas price was never read, so every cost in Help
  // read "…". C has no wallet yet: the costs must show amounts.
  await C.page.goto(`${BASE}#/help`);
  await C.page.waitForFunction(() => {
    const dl = document.querySelector('[data-testid="help-costs"] dl');
    return !!dl && dl.textContent.length > 0 && !dl.textContent.includes('…');
  }, null, { timeout: 30_000 });
  console.log(`[e2e] C without a wallet: Help prices the actions (${await C.page.locator('[data-testid="help-costs"] dd').first().innerText()} to create a table)`);
  await C.page.goto(`${BASE}#/setup/overview`);
  await C.page.waitForSelector('[data-testid="wiz-overview"]');
  await wshot('01-overview');
  await C.page.click('[data-testid="wiz-start"]');
  await wizStep(C, 1);
  await wshot('02-step1-connect');
  await C.page.click('[data-testid="connect-browser"]');
  await wizStep(C, 2);
  await wshot('03-step2-network');
  await C.page.click('[data-testid="wiz-network"]');
  await wizStep(C, 3);
  // Step 3: a taken name is refused while typing, then a free one is registered.
  await C.page.fill('[data-testid="name-input"]', NICK.B);
  await C.page.waitForSelector('[data-testid="name-status"][data-state="error"]', { timeout: 30_000 });
  await C.page.fill('[data-testid="name-input"]', '\u0430lice');
  await C.page.waitForSelector('[data-testid="name-status"][data-state="error"]', { timeout: 30_000 });
  await wshot('04a-step3-nickname-lookalike');
  await typeNickname(C, NICK.C);
  await wshot('04-step3-nickname');
  await C.page.click('[data-testid="register-name"]');
  await wizStep(C, 4);
  await wshot('05-step4-master-key');
  await C.page.click('[data-testid="sign-master"]');
  await wizStep(C, 5);
  await wshot('06-step5-session-permission');
  // The first SessionGrant prompt is declined in the wallet: the step says so and offers a retry.
  await C.page.click('[data-testid="sign-grant"]');
  await C.page.waitForSelector('[data-testid="wiz-declined"]', { timeout: 60_000 });
  await wshot('07-step5-declined');
  await C.page.click('[data-testid="sign-grant"]');
  await wizStep(C, 6);
  await wshot('08-step6-session-gas');
  await C.page.click('[data-testid="fund-session"]');
  await wizStep(C, 7);
  // C's wallet holds anvil ETH for gas but no dollars: the local faucet mints TestDollars (no wallet
  // prompt), then C adds $100.
  await C.page.click('[data-testid="dev-faucet"]');
  await C.page.waitForSelector('[data-testid="deposit-amount"]', { timeout: 60_000 });
  await C.page.fill('[data-testid="deposit-amount"]', '100');
  await wshot('09-step7-add-money');
  await C.page.click('[data-testid="deposit-send"]');
  await C.page.waitForSelector('[data-testid="wiz-ready"]', { timeout: 120_000 });
  await wshot('10-ready');
  mark('C (browser wallet) connection wizard, 7 steps', tC);
  // CLIENT §4 "Empty public tables": the public table #1, created minutes ago and never sat at, is
  // listed until it has been empty longer than "Hide empty for more than" (1 h by default). Its link
  // opens it with the buy-in dialog for seat 0.
  await C.page.goto(`${BASE}#/lobby`);
  await C.page.waitForSelector('[data-testid="lobby-stat-tables"]', { timeout: 30_000 });
  await C.page.waitForSelector('[data-testid="lobby-row-1"]', { timeout: 30_000 }).catch(() => {
    throw new Error('C: the lobby does not list the empty public table #1 created minutes ago');
  });
  const [popupC] = await Promise.all([C.context.waitForEvent('page', { timeout: 30_000 }), C.page.evaluate((href) => void window.open(href, '_blank'), `${BASE}#/table/1?seat=0`)]);
  await popupC.waitForLoadState('domcontentloaded');
  popupC.on('dialog', (d) => void d.accept());
  popupC.on('pageerror', (e) => C.errors.push(`C (table window): ${e.message}`));
  C.main = C.page;
  C.page = popupC;
  await C.page.waitForSelector('[data-testid="join-submit"]', { timeout: 60_000 });
  await C.page.click('[data-testid="join-submit"]');
  await C.page.waitForSelector('.seat--mine', { timeout: 120_000 });
  mark('C (browser wallet) welcome → seated', tC);
  console.log(`[e2e] C wallet requests shown as prompts: ${prompts.join(', ')}`);
  timings.browserWalletPrompts = prompts;
  // CLIENT §4.1: eight confirmations after connecting (network, nickname, master key ×2, grant,
  // move fees, adding money: the TestDollar permit and depositWithPermit). setName(string) is
  // selector 0xc47f0027; DEPOSIT_WITH_PERMIT below.
  const confirmations = prompts.filter((x) => x !== 'connect' && !x.startsWith('declined'));
  const wizardConfirmations = confirmations.slice(0, 8);
  const expected = ['wallet_addEthereumChain', 'send 0xc47f0027', 'sign MasterKey', 'sign MasterKey', 'sign SessionGrant', 'send value', 'sign Permit', `send ${DEPOSIT_WITH_PERMIT}`];
  if (!wizardConfirmations.every((x, i) => x.startsWith(expected[i]))) throw new Error(`unexpected wallet confirmations: ${confirmations.join(', ')}`);
  if (!prompts.includes('declined SessionGrant')) throw new Error('the declined prompt was not exercised');
  await shot(C, '13-browser-wallet-seated');

  // ------------------------------------------------------------ disconnect and reconnect (account menu)
  // C disconnects this device (master secret and session data forgotten), connects again: the
  // wizard asks for the master key (twice) and the session permission again, move fees, money and nickname
  // are already there; the seat at table #1 is still C's.
  const tRe = Date.now();
  const before = prompts.length;
  // The account menu is in the main window (a table window has none); the table window stays open.
  C.page = C.main;
  await C.page.click('[data-testid="top-account"]');
  await C.page.click('[data-testid="account-disconnect"]');
  await C.page.waitForSelector('[data-testid="signout-confirm"]');
  await shot(C, '14-disconnect-dialog');
  await C.page.click('[data-testid="signout-confirm"]');
  await C.page.waitForSelector('[data-testid="wiz-start"]', { timeout: 30_000 });
  await C.page.click('[data-testid="wiz-start"]');
  await wizStep(C, 1);
  await C.page.click('[data-testid="connect-browser"]');
  await wizStep(C, 4);
  await C.page.click('[data-testid="sign-master"]');
  await wizStep(C, 5);
  await C.page.click('[data-testid="sign-grant"]');
  await C.page.waitForSelector('[data-testid="wiz-ready"]', { timeout: 60_000 });
  await C.page.goto(`${BASE}#/table/1`);
  await C.page.waitForSelector('.seat--mine', { timeout: 60_000 });
  mark('C disconnect → reconnect → seat back', tRe);
  const again = prompts.slice(before).filter((x) => x !== 'connect');
  if (again.join(',') !== 'sign MasterKey,sign MasterKey,sign SessionGrant') throw new Error(`reconnect prompts: ${again.join(', ')}`);
  await C.context.close();

  // ------------------------------------------------------------ random master key (PROTOCOL §11)
  // D's wallet signs MasterKey differently each time: the app creates a random master key, keeps
  // step 4 open until its encrypted backup is downloaded (no deposit before), and on another device
  // (D2, same wallet) restores it from that file instead of signing: same session key.
  const tD = Date.now();
  const dKey = generatePrivateKey();
  const D = await player('D');
  const dPrompts = await withFakeWallet(D, dKey, cfg.network.rpcUrls[0], cfg.network.chainId, { randomMaster: true });
  await D.page.goto(`${BASE}#/setup/1`, { waitUntil: 'networkidle' });
  await wizStep(D, 1);
  await D.page.click('[data-testid="connect-browser"]');
  await wizStep(D, 2);
  await D.page.click('[data-testid="wiz-network"]');
  await wizStep(D, 3);
  await D.page.click('[data-testid="dev-faucet"]');
  await D.page.waitForSelector('[data-testid="wiz-funds"].is-ok', { timeout: 60_000 });
  await typeNickname(D, 'e2e_dave');
  await D.page.click('[data-testid="register-name"]');
  await wizStep(D, 4);
  await D.page.click('[data-testid="sign-master"]');
  await D.page.waitForSelector('[data-testid="master-backup"]', { timeout: 60_000 });
  // Still step 4, and the gas step cannot run before the backup.
  await D.page.waitForSelector('[data-testid="wiz-step"][data-step="4"][data-done="false"]');
  await D.page.fill('[data-testid="mbackup-password"]', PASSWORD);
  await D.page.fill('[data-testid="mbackup-password2"]', PASSWORD);
  await D.page.click('[data-testid="mbackup-create"]');
  await D.page.waitForSelector('[data-testid="mbackup-download"]', { timeout: 60_000 });
  await shot({ ...D }, '15-master-key-backup');
  const [mfile] = await Promise.all([D.page.waitForEvent('download'), D.page.click('[data-testid="mbackup-download"]')]);
  const masterFile = path.join(OUT, 'master-backup-D.json');
  await mfile.saveAs(masterFile);
  const mb = JSON.parse(fs.readFileSync(masterFile, 'utf8'));
  if (mb.kind !== 'TrustPoker master secret' || mb.owner.toLowerCase() !== privateKeyToAccount(dKey).address.toLowerCase()) throw new Error('master backup file: wrong kind or owner');
  await wizStep(D, 5);
  const sessionOf = async (page) => /session address: (0x[0-9a-fA-F]{40})/.exec(await page.evaluate(() => window.__trustPoker.diagnostics()))?.[1];
  const dSession = await sessionOf(D.page);
  mark('D (random master key): wizard to the backup', tD);
  const D2 = await player('D2');
  await withFakeWallet(D2, dKey, cfg.network.rpcUrls[0], cfg.network.chainId, { randomMaster: true });
  await D2.page.goto(`${BASE}#/setup/1`, { waitUntil: 'networkidle' });
  await wizStep(D2, 1);
  await D2.page.click('[data-testid="connect-browser"]');
  await wizStep(D2, 2);
  await D2.page.click('[data-testid="wiz-network"]');
  await wizStep(D2, 4);
  await D2.page.click('[data-testid="mrestore"] summary');
  await D2.page.setInputFiles('[data-testid="mrestore-file"]', masterFile);
  await D2.page.fill('[data-testid="mrestore-password"]', PASSWORD);
  await D2.page.click('[data-testid="mrestore-submit"]');
  // Step 4 is done with the restored key: the wizard moves on to the session permission.
  await wizStep(D2, 5, 60_000);
  const d2Session = await sessionOf(D2.page);
  if (!dSession || dSession !== d2Session) throw new Error(`restored master key: session ${d2Session} ≠ ${dSession}`);
  mark('D2 (another device): master key restored from the backup file', tD);
  console.log(`[e2e] D random master key: prompts ${dPrompts.join(', ')}; same session key ${dSession} after restore`);
  fs.rmSync(masterFile, { force: true });
  if (D.errors.length || D2.errors.length) throw new Error(`page errors:\n${[...D.errors, ...D2.errors].join('\n')}`);
  await D.context.close();
  await D2.context.close();

  // ------------------------------------------------------------ lobby, settings, diagnostics
  A.page = A.main;
  await A.page.goto(`${BASE}#/lobby`);
  await A.page.waitForSelector('.pcardrow', { timeout: 30_000 });
  // PROTOCOL §4.6: the header counts the tables the lobby lists.
  const lobbyCount = await A.page.evaluate(() => ({
    shown: Number(document.querySelector('[data-testid="lobby-stat-tables"]')?.textContent),
    listed: document.querySelectorAll('.pcardrow').length + document.querySelectorAll('[data-testid^="lobby-row-"]').length,
  }));
  if (lobbyCount.shown !== lobbyCount.listed) throw new Error(`lobby header counts ${lobbyCount.shown} tables, the lists show ${lobbyCount.listed}`);
  await shot(A, '10-lobby');
  await A.page.goto(`${BASE}#/settings`);
  await A.page.waitForSelector('[data-testid="copy-diagnostics"]');
  await shot(A, '12-settings');
  const diag = await A.page.evaluate(() => window.__trustPoker.diagnostics());
  fs.writeFileSync(path.join(OUT, 'diagnostics-A.txt'), diag);
  if (/0x[0-9a-fA-F]{64}/.test(diag.replace(/^.*(success|reverted) .*$/gm, ''))) throw new Error('diagnostics contain a 64-hex value outside the transaction list');

  for (const p of [A, B]) fs.writeFileSync(path.join(OUT, `diagnostics-${p.label}.txt`), await p.page.evaluate(() => window.__trustPoker.diagnostics()));
  const errors = [...A.errors, ...B.errors];
  if (errors.length) throw new Error(`page errors:\n${errors.join('\n')}`);
} catch (e) {
  failed = e;
  console.error(`[e2e] FAILED: ${e.message}`);
  await shot(A, 'zz-failure-A').catch(() => {});
  await shot(B, 'zz-failure-B').catch(() => {});
  for (const p of [A, B]) {
    const diag = await p.page.evaluate(() => window.__trustPoker?.diagnostics()).catch(() => null);
    if (diag) fs.writeFileSync(path.join(OUT, `diagnostics-${p.label}.txt`), diag);
  }
} finally {
  timings.total = Math.round((Date.now() - t0) / 1000);
  fs.writeFileSync(path.join(OUT, 'timings.json'), JSON.stringify({ when: new Date().toISOString(), ok: !failed, timings }, null, 2) + '\n');
  await browser.close();
}
if (failed) process.exit(1);
console.log(`[e2e] passed in ${timings.total} s`);
