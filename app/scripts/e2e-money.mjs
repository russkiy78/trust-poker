// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end test of the switch between test and real money (docs/CLIENT.md §1.1) in the BUILT app,
// against two local chains (scripts/e2e.sh prepares them: the default network and one that stands
// for the network with real money, its dollar token replaced by a TestDollar). Player A sets up for
// test money → switches → sets up again for real money with the same wallet → private table, its
// window and invite link → a seat that waits for a hand holds the switch. Player B, a new device,
// opens the invite → sets up → joins → A and B play a hand for real money to the showdown. A seat
// that sits out does not hold the switch → invites and links of either money → the app remembers the
// choice → the real network goes down and A still gets back to test money.
//
//   node scripts/e2e-money.mjs --url http://127.0.0.1:4190/ --real-rpc <url> --real-token <address> --real-pid <pid of its anvil>
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const BASE = arg('url');
const REAL_RPC = arg('real-rpc');
const SHOTS = path.join(APP, 'screenshots');
const PASSWORD = 'correct horse battery staple';
fs.mkdirSync(SHOTS, { recursive: true });
const t0 = Date.now();
const say = (m) => console.log(`[money] ${m} (${Math.round((Date.now() - t0) / 1000)} s)`);
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }) });
const errors = [];
/** One device: a browser profile of its own. */
async function device() {
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', locale: 'en-US' });
  c.on('page', (p) => {
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('dialog', (d) => void d.accept());
  });
  return c;
}
const context = await device();
const page = await context.newPage();
const id = (x) => `[data-testid="${x}"]`;
const money = (p = page) => new URL(p.url()).searchParams.get('money');
const go = (hash, p = page) => p.evaluate((h) => void (location.hash = h), hash);
const pressed = (p = page) => p.locator(`${id('money-switch')} button[aria-pressed="true"]`).first().textContent();
/** Clicks the other money in the top bar and confirms. */
async function clickSwitch() {
  await page.locator('.topbar__right > .money-switch button[aria-pressed="false"]').click();
  await page.click(id('money-confirm'));
}
const step = (n, p = page) => p.waitForSelector(`${id('wiz-step')}[data-step="${n}"]`, { timeout: 30_000 });
/** Wizard step 1 with a new built-in wallet, from the welcome screen or the overview. */
async function createWallet(p) {
  await p.waitForSelector(id('wiz-start'), { timeout: 30_000 });
  await p.click(id('wiz-start'));
  await p.click(id('opt-builtin'));
  await p.fill(id('create-password'), PASSWORD);
  await p.fill(id('create-password2'), PASSWORD);
  await p.click(id('create-submit'));
  await p.click(`${id('wiz-step')}[data-step="1"][data-done="true"] ${id('wiz-next')}`, { timeout: 30_000 });
}
/** The rest of the wizard with real money: fees and dollars arrive from outside, then $40 go into the game. */
async function fundAndDeposit(p, check) {
  await p.waitForSelector(id('wiz-funds'), { timeout: 30_000 });
  const funds = await p.textContent(id('wiz-funds'));
  const owner = /0x[0-9a-fA-F]{40}/.exec(funds)?.[0];
  await check(funds, owner);
  const pub = createPublicClient({ transport: http(REAL_RPC) });
  await pub.request({ method: 'anvil_setBalance', params: [owner, '0xde0b6b3a7640000'] });
  // Public dev account 1 of the well-known anvil mnemonic: never a secret.
  const minter = createWalletClient({ account: privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'), transport: http(REAL_RPC) });
  await minter.writeContract({ chain: null, address: arg('real-token'), abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [owner, 50_000_000n] });
  await step(7, p);
  await p.fill(id('deposit-amount'), '40');
  await p.click(id('deposit-send'));
  await p.waitForSelector(id('wiz-ready'), { timeout: 60_000 });
  await go('#/lobby', p);
  await p.waitForFunction((s) => document.querySelector(s)?.textContent.includes('$40.00'), id('top-chips'), { timeout: 30_000 });
}
/** Takes the free seat of the table shown in `p` with the suggested buy-in. */
async function sit(p) {
  await p.click('button.seat-empty', { timeout: 30_000 });
  await p.waitForSelector(id('join-submit'));
  if (await p.$(id('unlock-here'))) {
    await p.fill(id('unlock-here-password'), PASSWORD);
    await p.click(id('unlock-here-submit'));
  }
  await p.click(`${id('join-submit')}:not([disabled])`, { timeout: 30_000 });
  await p.waitForSelector('.seat--mine', { timeout: 60_000 });
}

let failed = null;
try {
  // ------------------------------------------------------------ test money is the default
  await page.goto(`${BASE}#/welcome`);
  await page.waitForSelector(id('wiz-start'), { timeout: 30_000 });
  check(money() === 'test' && /Test/.test(await pressed()), `a new device starts with ${page.url()}`);
  await createWallet(page);
  await step(3);
  await page.click(id('dev-faucet'));
  await page.waitForSelector(`${id('wiz-funds')}.is-ok`, { timeout: 30_000 });
  await page.fill(id('name-input'), `e2e_money${Date.now() % 1e6}`);
  await page.waitForSelector(`${id('name-status')}[data-state="ok"]`, { timeout: 30_000 });
  await page.click(id('register-name'));
  await step(7);
  await page.fill(id('deposit-amount'), '100');
  await page.click(id('deposit-send'));
  await page.waitForSelector(id('wiz-ready'), { timeout: 60_000 });
  await go('#/lobby');
  await page.waitForSelector(id('top-chips'));
  await page.waitForFunction((s) => document.querySelector(s)?.textContent.includes('$100.00'), id('top-chips'), { timeout: 30_000 });
  const owner = await page.getAttribute(id('top-account'), 'title');
  say(`set up for test money, $100 in the game, wallet ${owner}`);

  // ------------------------------------------------------------ the switch, and a second setup with the same wallet
  await clickSwitch();
  await page.waitForURL(/money=real/, { timeout: 30_000 });
  await step(1);
  check((await page.content()).includes('Real money'), 'no word of real money after the switch');
  await page.fill(id('unlock-password'), PASSWORD);
  await page.click(id('unlock-submit'));
  await fundAndDeposit(page, async (funds, address) => {
    check(address === owner, `real money asks to fund another wallet: ${funds}`);
    check(!/faucet|\btest\b/i.test(funds) && (await page.$(id('dev-faucet'))) === null, `real money speaks of test money: ${funds}`);
    await page.screenshot({ path: path.join(SHOTS, 'money-01-real-needs-funds.png') });
  });
  check((await page.getAttribute(id('top-account'), 'title')) === owner, 'another wallet with real money');
  say('set up for real money with the same wallet, $40 in the game');

  // ------------------------------------------------------------ a table of real money: link, window, seat
  await go('#/lobby/create');
  await page.locator('.dialog .seg').first().locator('button', { hasText: /^2$/ }).click();
  await page.click(id('create-submit'));
  await page.waitForSelector(id('invite-link'), { timeout: 60_000 });
  const invite = (await page.textContent(id('invite-link'))).trim();
  check(/\?money=real#\/join\/\d+\/0x/.test(invite), `the invite link does not name real money: ${invite.split('#')[0]}`);
  const [win] = await Promise.all([context.waitForEvent('page'), page.click(id('open-created'))]);
  await win.waitForSelector(id('real-money-badge'), { timeout: 30_000 });
  check(money(win) === 'real' && /^tp-table-real-\d+$/.test(await win.evaluate(() => window.name)), `table window ${win.url()}`);
  await sit(win);
  await win.screenshot({ path: path.join(SHOTS, 'money-02-real-table.png') });
  say('seated at a table of real money, in a window of its own');

  // ------------------------------------------------------------ a seat waiting for a hand holds the switch
  await win.close();
  await page.waitForFunction((s) => document.querySelector(s)?.textContent.includes('$'), id('top-chips'));
  await page.waitForFunction(() => /automation on/.test(window.__trustPoker.diagnostics()), null, { timeout: 30_000 });
  await clickSwitch();
  await page.waitForSelector(id('money-needed'), { timeout: 30_000 });
  await page.screenshot({ path: path.join(SHOTS, 'money-03-needed.png') });
  await page.click(id('money-needed-close'));
  check(money() === 'real', 'switched away from a seat that waits for a hand');
  const tableId = /join\/(\d+)/.exec(invite)[1];
  await go(`#/table/${tableId}`);
  await page.waitForSelector('.seat--mine', { timeout: 30_000 });
  say('a seat that waits for a hand holds the switch');

  // ------------------------------------------------------------ a new device joins by the invite; a hand to the showdown
  const guest = await device();
  const lobby = await guest.newPage();
  await lobby.goto(invite);
  await lobby.waitForSelector(id('invite-callout'), { timeout: 30_000 });
  check(money(lobby) === 'real' && /Real/.test(await pressed(lobby)), `the invite opened ${lobby.url().split('#')[0]}`);
  await go('#/setup/overview', lobby);
  await createWallet(lobby);
  await fundAndDeposit(lobby, async (_funds, address) => check(address && address !== owner, 'the new device has the wallet of the other one'));
  await go(new URL(invite).hash, lobby);
  const [table] = await Promise.all([guest.waitForEvent('page'), lobby.click(id('invite-open'))]);
  await sit(table);
  say('a new device opened the invite, set up for real money and joined');
  const acting = '.abtn--call';
  await Promise.race([page.waitForSelector(acting, { timeout: 60_000 }), table.waitForSelector(acting, { timeout: 60_000 })]);
  await clickSwitch();
  await page.waitForSelector(id('money-needed'), { timeout: 30_000 });
  await page.click(id('money-needed-close'));
  // From here A sits out: no second hand, so the seat ends in no hand.
  await page.locator('.switch', { hasText: 'Sit out next hand' }).click();
  /** Checks and calls until the result shows. */
  const play = async (p) => {
    const over = p.waitForSelector('.banner', { timeout: 120_000 }).then(() => true);
    for (;;) {
      const turn = p.waitForSelector(acting, { timeout: 120_000 }).then(() => false);
      turn.catch(() => {});
      if (await Promise.race([over, turn])) return;
      await p.keyboard.press('c');
      await p.waitForFunction(() => !document.querySelector('.abtn--call') && !document.querySelector('[data-testid="action-sending"]'), null, { timeout: 60_000 });
    }
  };
  await Promise.all([play(page), play(table)]);
  const faces = await table.$$eval('.seat .pcard[aria-label]', (els) => els.filter((e) => !/Face-down/.test(e.getAttribute('aria-label') ?? '')).length);
  check(faces === 4, `the hand did not reach the showdown: ${faces} hole cards shown, ${await table.textContent('.banner')}`);
  await table.screenshot({ path: path.join(SHOTS, 'money-04-real-showdown.png') });
  say(`a hand for real money went to the showdown: ${(await table.textContent('.banner')).trim()}`);
  await page.waitForSelector('button.btn--green:has-text("Sit in")', { timeout: 60_000 });
  // The seat's last step of the hand may still be on its way: then the switch waits a moment longer.
  for (const end = Date.now() + 20_000; ; ) {
    await clickSwitch();
    const needed = page.waitForSelector(id('money-needed'), { timeout: 30_000 }).then(() => true, () => false);
    if (!(await Promise.race([needed, page.waitForURL(/money=test/, { timeout: 30_000 }).then(() => false)]))) break;
    check(Date.now() < end, 'a seat that sits out holds the switch');
    await page.click(id('money-needed-close'));
    await page.waitForTimeout(1000);
  }
  await page.waitForSelector(id('money-switch'), { timeout: 30_000 });
  check(new URL(page.url()).hash.indexOf('/table/') < 0, `a table of the other money after the switch: ${page.url()}`);
  await go('#/lobby');
  await page.waitForFunction((s) => document.querySelector(s)?.textContent.includes('$100.00'), id('top-chips'), { timeout: 30_000 });
  say('a seat that sits out does not hold the switch; test money is as it was');

  // ------------------------------------------------------------ invites and links of either money
  await page.fill('form.invite input', invite);
  await page.click('form.invite button');
  await page.waitForSelector(id('money-to-real'));
  await page.click(id('money-confirm'));
  await page.waitForURL(/money=real#\/join\//, { timeout: 30_000 });
  await page.waitForSelector(id('invite-callout'), { timeout: 30_000 });
  // The choice is remembered by an address that names no money; a link to a table or an invite of test money needs no name.
  const other = await context.newPage();
  await other.goto(BASE);
  await other.waitForSelector(id('money-switch'), { timeout: 30_000 });
  check(money(other) === 'real', `the choice is not remembered: ${other.url()}`);
  await other.close();
  const old = await context.newPage();
  await old.goto(`${BASE}#/join/1/0x${'ab'.repeat(32)}`);
  await old.waitForSelector(id('money-switch'), { timeout: 30_000 });
  check(money(old) === 'test', `an invite that names no money opened ${old.url()}`);
  await old.close();
  say('an invite of real money asks and opens there; the choice is remembered; an unnamed link is test money');

  // ------------------------------------------------------------ the dialogs of the top bar cover the window
  await go('#/lobby');
  await page.click(id('top-account'));
  await page.click(id('account-disconnect'));
  const box = await page.locator('.dialog-backdrop').boundingBox();
  check(box.width === 1440 && box.height === 900, `the disconnect dialog's backdrop is ${box.width}x${box.height}, not the window`);
  await page.keyboard.press('Escape');

  // ------------------------------------------------------------ the real network is down: back to test money
  process.kill(Number(arg('real-pid')));
  await page.reload();
  await page.waitForSelector(`.boot__error ${id('money-switch')}`, { timeout: 45_000 });
  await page.screenshot({ path: path.join(SHOTS, 'money-05-real-network-down.png') });
  await page.locator(`${id('money-switch')} button[aria-pressed="false"]`).click();
  await page.click(id('money-confirm'));
  await page.waitForURL(/money=test/, { timeout: 30_000 });
  await go('#/lobby');
  await page.waitForFunction((s) => document.querySelector(s)?.textContent.includes('$100.00'), id('top-chips'), { timeout: 30_000 });
  say('the real network is down: the error screen leads back to test money');
  check(errors.length === 0, `page errors: ${errors.join('; ')}`);
} catch (e) {
  failed = e;
  await page.screenshot({ path: path.join(SHOTS, 'money-failure.png') }).catch(() => {});
  console.error(`[money] FAILED at ${page.url().replace(/0x[0-9a-f]{64}/i, '0x<key>')}: ${e.message}`);
} finally {
  await browser.close();
}
if (failed) process.exit(1);
say('ok');
