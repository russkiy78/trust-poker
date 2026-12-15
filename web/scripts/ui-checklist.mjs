#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// docs/TEST_UI.md §10 rows 1–9 through the real UI: two headless Chrome tabs (A = seat 0,
// B = seat 1) click the same buttons a human would (switches, Join, Start hand, betting,
// developer-panel time travel, Call timeout(), Muck, Top up bond, Sit in) and check the
// decoded contract events in each tab's log. Real proofs in the tabs' Web Workers.
//
// Needs a running `make dev` (anvil + deployment + Vite) and an installed Chrome. It plays on
// that chain (creates hands, penalties); run it on a throwaway session.
//   node scripts/ui-checklist.mjs [--url http://127.0.0.1:5173/] [--table 1] [--players 1,2]
//                                 [--rows 1,2,7] [--headed]
// Env CHROME=<path> overrides the Chrome executable (default: Playwright's "chrome" channel).
import { chromium } from 'playwright-core';

const opt = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = opt('url', 'http://127.0.0.1:5173/');
const tableId = opt('table', '1');
const [pa, pb] = opt('players', '1,2').split(',');
const only = opt('rows', '');
const browser = await chromium.launch({
  headless: !process.argv.includes('--headed'),
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
});
const context = await browser.newContext();
const errors = [];
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s`;
const say = (s) => console.log(`${ts()} ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tab(player, label, seat) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${label} [pageerror] ${e.message}`));
  await page.goto(`${base}#/table/${tableId}`);
  await page.locator('header select').first().selectOption(player);
  await page.waitForSelector('text=hand #');
  return { page, label, seat };
}
const A = await tab(pa, 'A', 0);
const B = await tab(pb, 'B', 1);
const tabs = [A, B];

const header = (t) => t.page.locator('.table-header').innerText();
async function hdr(t = A) {
  const txt = await header(t);
  const m = txt.match(/hand #(\d+) · (\w+)(?: (\w+))?/);
  return { hand: Number(m[1]), state: m[2], street: m[3] ?? '', txt };
}
const logText = (t) => t.page.locator('.log').innerText();
async function until(cond, what, ms = 240000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(500);
  }
}
const logHas = (t, re, what, ms) => until(async () => re.test(await logText(t)), what ?? String(re), ms);
async function toggle(t, label, on) {
  const cb = t.page.getByLabel(label, { exact: true });
  if ((await cb.isChecked()) !== on) await cb.click();
}
async function warp(t, secs) {
  for (const s of [120, 60, 30]) while (secs >= s) { await t.page.getByRole('button', { name: `+${s} s` }).click(); secs -= s; await sleep(400); }
}
async function callTimeout(t) {
  const btn = t.page.getByRole('button', { name: 'Call timeout()' });
  await until(() => btn.isEnabled(), 'Call timeout() enabled', 30000);
  await btn.click();
}
async function startHand() {
  const { hand: prev } = await hdr();
  await A.page.getByRole('button', { name: 'Start hand' }).click();
  await until(async () => (await hdr()).hand > prev, 'hand started');
  return prev + 1;
}
const actor = async () => {
  for (const t of tabs) if (await t.page.locator('section.betting').count()) return t;
  return null;
};
/** The tab with betting controls; waits for it (the other tab may see `Bet` one poll earlier). */
async function waitActor(what = 'betting controls in a tab') {
  let t = null;
  await until(async () => (t = await actor()) !== null, what, 30000);
  return t;
}
async function bet(t, policy) {
  const s = t.page.locator('section.betting');
  if (policy === 'allin') return s.getByRole('button', { name: 'All-in' }).click();
  if (policy === 'fold') return s.getByRole('button', { name: 'Fold' }).click();
  const check = s.getByRole('button', { name: 'Check' });
  return ((await check.isEnabled()) ? check : s.getByRole('button', { name: /^Call \d/ })).click();
}
/** Bets passively until `done()`; `policy(t)` may return 'allin' / 'fold' / 'skip'. */
async function play(done, what, policy = () => 'passive') {
  await until(async () => {
    if (await done()) return true;
    const t = await actor();
    if (t) {
      const p = policy(t);
      if (p !== 'skip') {
        await bet(t, p);
        await sleep(1500);
      }
    }
    return false;
  }, what);
}
const idle = (hand) => async () => { const h = await hdr(); return h.hand === hand && h.state === 'Idle'; };
const holeReveals = (txt, hand) => (txt.match(new RegExp(`CardRevealed handId=${hand} deckIndex=[0-3] `, 'g')) ?? []).length;

/** Both seats ready again: switches back to defaults, Top up bond + Sit in where needed. */
async function restore() {
  for (const t of tabs) {
    await toggle(t, 'Offline', false);
    await toggle(t, 'Auto protocol', true);
    await toggle(t, 'Auto reveal at showdown', true);
    await toggle(t, 'Auto settle', true);
  }
  // Finish any hand left over by a failed row.
  for (let i = 0; i < 8; i++) {
    const h = await hdr();
    if (h.state === 'Idle') break;
    if (h.state === 'Settle') await A.page.getByRole('button', { name: 'Settle' }).click().catch(() => {});
    else { await warp(A, 150); await callTimeout(A).catch(() => {}); }
    await sleep(3000);
  }
  await sleep(3000); // let both tabs poll the end-of-hand state (seat vacated / sitting out)
  for (const t of tabs) {
    if ((await t.page.locator('tr.me').count()) === 0) {
      // Vacated (strike limit): join again.
      await t.page.locator('section:has(h3:text-is("Seat")) select').selectOption(String(t.seat));
      await t.page.getByRole('button', { name: 'Join', exact: true }).click();
      await logHas(t, new RegExp(`join seat ${t.seat} \\S+ · success`), 'rejoin', 60000);
      say(`${t.label} re-joined seat ${t.seat}`);
      continue;
    }
    const me = await t.page.locator('tr.me').first().innerText();
    if (/sitting out/.test(me) && Number(me.split('\t')[2].replace(/,/g, '')) === 0) {
      // Busted (S8: no sitIn with stack 0): top up the stack to the minimum buy-in first.
      const min = (await header(t)).match(/buy-in ([\d,]+)/)[1].replace(/,/g, '');
      const seatBox = t.page.locator(`section:has(h3:text-is("Seat ${t.seat}"))`);
      await seatBox.locator('input[type=number]').fill(min);
      await seatBox.getByRole('button', { name: 'Top up', exact: true }).click();
      await logHas(t, /topUp \S+ · success/, 'top up', 30000);
      say(`${t.label} topped up the stack (${min})`);
    }
    if (/sitting out/.test(me)) {
      const bond = Number(me.split('\t')[3].replace(/,/g, ''));
      const full = Number((await header(t)).match(/bond ([\d,]+)/)[1].replace(/,/g, ''));
      if (bond < full) { await t.page.getByRole('button', { name: 'Top up bond' }).click(); await sleep(2500); }
      await t.page.getByRole('button', { name: 'Sit in' }).click();
      await sleep(2500);
      say(`${t.label} topped up bond / sat in`);
    }
  }
  await sleep(3000); // let both tabs poll the joins / sit-ins before the next row reads the table
}

/** Σ stack + bond of the seats, as tab A shows them. */
async function chipsOnTable() {
  const rows = (await A.page.locator('section:has(h3:text-is("Seats")) tbody tr').allInnerTexts()).map((r) => r.split('\t'));
  const num = (v) => Number((v || '0').replace(/,/g, '')) || 0;
  return rows.reduce((a, c) => a + num(c[2]) + num(c[3]), 0);
}
const myCards = async (t) => (await t.page.locator('section:has(h3:text-is("My hand"))').innerText()).match(/(10|[2-9JQKA])[♣♦♥♠]/g) ?? [];

const results = [];
async function row(name, fn) {
  if (only && !only.split(',').some((r) => name.startsWith(r))) return;
  const start = Date.now();
  say(`--- ${name}`);
  try {
    await fn();
    results.push(`${name}: PASSED (${((Date.now() - start) / 1000).toFixed(0)} s)`);
  } catch (e) {
    results.push(`${name}: FAILED: ${e.message.split('\n')[0]}`);
    say(`FAILED ${e.message}`);
    for (const t of tabs) {
      // Diagnostics: what each tab saw when the row failed.
      const head = (await header(t).catch(() => '')).split('\n').find((l) => l.startsWith('hand #')) ?? '';
      const auto = await t.page.locator('text=/^Automation:/').innerText().catch(() => '');
      const tail = (await logText(t).catch(() => '')).split('\n').slice(1, 16).join('\n    ');
      say(`${t.label}: ${head}\n  ${auto}\n  log (newest first):\n    ${tail}`);
    }
  }
  await restore().catch((e) => say(`restore failed: ${e.message}`));
}

await restore();

await row('1 T6 hand to showdown + 3 reload mid-hand', async () => {
  const before = await chipsOnTable();
  const hand = await startHand();
  await until(async () => (await myCards(B)).length === 2, 'B hole cards');
  const cardsB = (await myCards(B)).join(' ');
  await B.page.reload();
  await B.page.waitForSelector('text=hand #');
  await until(async () => (await myCards(B)).join(' ') === cardsB, `B hole cards after reload (${cardsB})`, 60000);
  say(`row 3: B's cards ${cardsB} reappeared after reload`);
  await play(idle(hand), 'Idle');
  await logHas(A, new RegExp(`HandEnded handId=${hand} outcome=0`));
  const show = await A.page.locator('section:has(h3:has-text("Showdown"))').innerText();
  for (const c of cardsB.split(' ')) if (!show.includes(c)) throw new Error(`showdown block lacks ${c}: ${show}`);
  const after = await chipsOnTable();
  if (after !== before) throw new Error(`chips ${before} → ${after}`);
});

await row('2 B8 fold preflop (release shares)', async () => {
  const hand = await startHand();
  await until(async () => (await hdr()).state === 'Bet', 'Bet');
  const t = await waitActor();
  await bet(t, 'fold');
  await logHas(t, /act Fold \+ release \S+ · success/, 'fold + release success');
  await until(idle(hand), 'Idle');
  await logHas(A, new RegExp(`HandEnded handId=${hand} outcome=0`));
  if (holeReveals(await logText(A), hand)) throw new Error('hole cards revealed');
});

await row('8 T5 muck at showdown', async () => {
  for (const t of tabs) await toggle(t, 'Auto reveal at showdown', false);
  const hand = await startHand();
  await play(async () => (await hdr()).state === 'Showdown', 'Showdown');
  await B.page.getByRole('button', { name: 'Muck' }).click();
  await until(idle(hand), 'Idle after muck');
  await logHas(A, new RegExp(`Mucked handId=${hand} seat=1 forced=false`));
  if (holeReveals(await logText(A), hand)) throw new Error('hole cards revealed after muck');
});

await row('7 B11 both all-in preflop → runout', async () => {
  const hand = await startHand();
  let shoved = false;
  await play(idle(hand), 'Idle', () => (shoved ? 'passive' : ((shoved = true), 'allin')));
  const txt = await logText(A);
  if (!new RegExp(`StateChanged handId=${hand} state=6 `).test(txt)) throw new Error('no Runout state');
  const n = (txt.match(new RegExp(`CardRevealed handId=${hand} `, 'g')) ?? []).length;
  if (n !== 9) throw new Error(`${n} CardRevealed, expected 9 (5 board + 4 hole)`);
  const show = await A.page.locator('section:has(h3:has-text("Showdown"))').innerText();
  if ((show.match(/[♣♦♥♠]/g) ?? []).length !== 4) throw new Error(`showdown block: ${show}`);
});

await row('4 F1 missed KeyGen', async () => {
  await toggle(B, 'Auto protocol', false);
  const hand = await startHand();
  await sleep(5000);
  const h = await hdr();
  if (h.state !== 'KeyGen') throw new Error(`state ${h.state}`);
  await warp(A, 90);
  await callTimeout(A);
  await logHas(A, new RegExp(`HandEnded handId=${hand} outcome=2`));
  await logHas(A, new RegExp(`OffenderPenalized handId=${hand} seat=1 penalty=10 `));
  // The offender sits out; at the third strike (F9) the seat is vacated instead.
  await until(async () => (await B.page.locator('tr.me').count()) === 0 || /sitting out/.test(await B.page.locator('tr.me').first().innerText()), 'B sitting out or vacated');
});

await row('5a F2 missed shuffle round', async () => {
  const hand = await startHand();
  await until(async () => (await hdr()).state === 'Shuffle', 'Shuffle');
  await toggle(B, 'Auto protocol', false); // B shuffles round 1 (or did round 0 already: then wait)
  await until(async () => /round 1\/2/.test((await hdr()).txt), 'round 1', 120000);
  await sleep(3000);
  if ((await hdr()).state !== 'Shuffle') throw new Error('B shuffled anyway');
  await warp(A, 150);
  await callTimeout(A);
  await logHas(A, new RegExp(`HandEnded handId=${hand} outcome=2`));
  await logHas(A, new RegExp(`OffenderPenalized handId=${hand} seat=1 penalty=10 `));
});

await row('5b F5 missed DealHole', async () => {
  const hand = await startHand();
  await until(async () => (await hdr()).state === 'Shuffle', 'Shuffle');
  // B proves round 1; switch Auto protocol off once that is in flight, so B misses DealHole.
  await until(async () => /pending: \S*shuffle\/1/.test(await B.page.locator('section:has(h3:text-is("Obligations"))').innerText()), 'B shuffle in flight', 120000);
  await toggle(B, 'Auto protocol', false);
  await until(async () => (await hdr()).state === 'DealHole', 'DealHole', 120000);
  await sleep(4000);
  const h = await hdr();
  if (h.state !== 'DealHole') throw new Error(`state ${h.state} (B already sent its hole shares?)`);
  await warp(A, 90);
  await callTimeout(A);
  await logHas(A, new RegExp(`HandEnded handId=${hand} outcome=2`));
  await logHas(A, new RegExp(`OffenderPenalized handId=${hand} seat=1 penalty=20 `));
});

await row('6 D1 offline on the flop reveal', async () => {
  const hand = await startHand();
  await until(async () => (await hdr()).state === 'Bet', 'Bet');
  await toggle(B, 'Auto protocol', false); // betting stays manual; B will not send flop shares
  await play(async () => (await hdr()).state === 'Reveal', 'Reveal flop');
  await toggle(B, 'Offline', true);
  await sleep(4000);
  await warp(A, 90);
  await callTimeout(A);
  await logHas(A, new RegExp(`OffenderPenalized handId=${hand} seat=1 penalty=50 strikes=\\d+ folded=true`));
  await until(idle(hand), 'Idle');
  await logHas(A, new RegExp(`PotAwarded handId=${hand} level=\\d+ amount=\\d+ winners=\\[0\\]`));
});

await row('9a B9 action clock, facing a bet → fold', async () => {
  const hand = await startHand();
  await until(async () => (await hdr()).state === 'Bet', 'Bet');
  const x = await waitActor();
  const y = x === A ? B : A;
  await warp(y, 60);
  await callTimeout(y);
  await logHas(A, new RegExp(`ActionTaken handId=${hand} seat=${x.seat} action=0 streetTotal=\\d+ timedOut=true`));
  await until(idle(hand), 'Idle');
});

await row('9b B10 action clock, check available → check', async () => {
  const hand = await startHand();
  await play(async () => { const h = await hdr(); return h.state === 'Bet' && h.street === 'Flop'; }, 'Bet Flop', () => 'passive');
  let x = null;
  await until(async () => (x = await actor()) !== null, 'flop actor', 30000);
  const y = x === A ? B : A;
  await warp(y, 60);
  await callTimeout(y);
  await logHas(A, new RegExp(`ActionTaken handId=${hand} seat=${x.seat} action=1 streetTotal=0 timedOut=true`));
  await play(idle(hand), 'Idle');
});

console.log('\n' + results.join('\n'));
console.log(`page errors: ${errors.join('\n') || 'none'}`);
await browser.close();
process.exit(results.some((r) => r.includes('FAILED')) || errors.length ? 1 : 0);
