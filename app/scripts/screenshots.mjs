// SPDX-License-Identifier: MIT OR Apache-2.0
// Builds the app, serves app/dist/ with `vite preview`, and captures PNG screenshots of the mock
// review states (`?mock`) with headless Chrome (playwright-core; the browser itself is not
// downloaded). Screenshots of the real flow come from the end-to-end test (scripts/e2e.mjs).
//
//   npm run screenshots                 all shots into app/screenshots/
//   npm run screenshots -- table-hu     only shots whose name contains "table-hu"
//   CHROME=/path/to/chrome npm run screenshots
//   SKIP_BUILD=1 npm run screenshots    reuse an existing dist/
//   LANGS=de,es,zh npm run screenshots  every shot again in these languages, as <name>-<lang>.png
//   npm run screenshots -- phone        only the phone shots (upright and sideways)
//
// Default browser: Playwright's "chrome" channel (an installed Google Chrome).
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(APP, 'screenshots');
const VIEWPORT = { width: 1440, height: 900 };
/** The browser locale of each app language (app/src/i18n/index.tsx LANG_INFO). */
const LOCALES = { en: 'en-US', de: 'de-DE', es: 'es-ES', ru: 'ru-RU', zh: 'zh-CN' };

/** The part of a phone's browser window a page gets: upright, sideways (CLIENT.md §6). */
const PHONE = { width: 390, height: 664 };
const PHONE_SIDEWAYS = { width: 844, height: 390 };
const TABLET = { width: 768, height: 1024 };

/** name, hash route, options: lang, fullPage, viewport, touch (a phone or tablet), dev, before(page) */
const SHOTS = [
  ['01-welcome', '#/welcome'],
  ['02-setup-overview', '#/setup/overview', { fullPage: true }],
  ['02b-setup-ready', '#/setup/ready', { fullPage: true }],
  ['03-lobby', '#/lobby'],
  ['04-create-table', '#/lobby/create'],
  [
    '05-create-table-advanced',
    '#/lobby/create',
    {
      before: async (p) => {
        await p.click('details.adv summary');
        await p.evaluate(() => document.querySelector('.dialog__body')?.scrollTo(0, 99999));
      },
    },
  ],
  [
    '06-invite-link',
    '#/lobby/create',
    {
      before: async (p) => {
        await p.click('.dialog__foot .btn--primary');
        await p.waitForSelector('.invite-box');
      },
    },
  ],
  ['07-table-headsup-preflop', '#/table/7/4'],
  ['08-table-6max-sidepots-showdown', '#/table/3/2'],
  ['09-table-protocol-shuffling', '#/table/12/2'],
  ['10-settings', '#/settings', { fullPage: true }],
  ['11-table-6max-raise-closed', '#/table/3/0'],
  ['12-table-6max-showdown-revealing', '#/table/3/1'],
  ['13-table-protocol-dealing', '#/table/12/3'],
  ['14-table-protocol-cancelled', '#/table/12/4'],
  ['15-table-headsup-shuffle-opponent', '#/table/7/2'],
  ['16-table-headsup-flop-bet', '#/table/7/7'],
  ['17-table-headsup-result', '#/table/7/10'],
  ['18-table-new-deck-shuffle', '#/table/9/0'],
  ['18b-table-new-deck-check', '#/table/9/1'],
  ['18c-table-reveal-designated', '#/table/9/2'],
  ['18d-table-recovery-helper', '#/table/25/0'],
  ['18e-table-recovery-designated', '#/table/25/1'],
  ['18f-table-recovery-continues-ru', '#/table/25/2', { lang: 'ru' }],
  ['18g-table-recovery-helper-1024px', '#/table/25/0', { viewport: { width: 1024, height: 768 } }],
  ['18h-table-recovery-continues-2560px', '#/table/25/2', { lang: 'de', viewport: { width: 2560, height: 1300 } }],
  ['19-table-timeout-my-clock', '#/table/15/0'],
  ['20-table-timeout-claim', '#/table/15/2'],
  ['21-table-sitout-states', '#/table/21/0'],
  ['22-table-sitting-out-idle', '#/table/21/1'],
  ['23-table-9max-watching', '#/table/31/0'],
  ['25-help', '#/help', { fullPage: true }],
  ['26-table-headsup-flop-ru', '#/table/7/7', { lang: 'ru' }],
  ['28-table-allin-runout', '#/table/44/0'],
  ['29-table-allin-runout-hands', '#/table/44/1'],
  ['30-table-allin-result', '#/table/44/2'],
  ['31-table-9max-1024px', '#/table/9/3', { viewport: { width: 1024, height: 768 } }],
  ['32-dev-scenario-switcher', '#/table/7/4', { dev: true }],
  ['33-table-folded-stay-online', '#/table/9/4'],
  ['34-leave-mid-hand-confirm', '#/table/9/4', { before: (p) => p.click('.seatctl .btn--danger') }],
  ['27-lobby-ru', '#/lobby', { lang: 'ru' }],
  ['35-wallet-add-money-ru', '#/settings/wallet', { lang: 'ru', before: (p) => p.click('[data-testid="wallet-deposit"]') }],
  ['36-wallet-withdraw', '#/settings/wallet', { before: (p) => p.click('[data-testid="wallet-withdraw"]') }],
  ['37-table-pre-actions', '#/table/18/0', { before: (p) => p.click('[data-testid="pre-checkFold"]') }],
  ['38-table-pre-actions-bet-ru', '#/table/18/1', { lang: 'ru', before: (p) => p.click('[data-testid="pre-callAny"]') }],
  ['39-language-menu', '#/lobby', { before: (p) => p.click('[data-testid="lang-menu"]') }],
  ['40-lobby-de', '#/lobby', { lang: 'de' }],
  ['41-table-6max-showdown-es', '#/table/3/2', { lang: 'es' }],
  ['42-table-headsup-flop-zh', '#/table/7/7', { lang: 'zh' }],
  // Fluid layout on wide windows (CLIENT.md §6): every page takes the window, more columns.
  ['43-lobby-2560px', '#/lobby', { fullPage: true, viewport: { width: 2560, height: 1200 } }],
  ['44-settings-2560px', '#/settings', { fullPage: true, viewport: { width: 2560, height: 1200 } }],
  ['45-help-1920px', '#/help', { fullPage: true, viewport: { width: 1920, height: 1080 } }],
  ['46-lobby-1024px', '#/lobby', { fullPage: true, viewport: { width: 1024, height: 768 } }],
  // CLIENT §3 "Closing a private table": the host's "Close table", an invited player's "Remove from list".
  ['47-lobby-private-close-1024px', '#/lobby', { fullPage: true, viewport: { width: 1024, height: 768 }, before: (p) => p.click('[data-testid="private-row-41"]') }],
  ['48-lobby-private-close-2560px', '#/lobby', { lang: 'ru', viewport: { width: 2560, height: 1300 }, before: (p) => p.click('[data-testid="private-row-41"]') }],
  ['49-lobby-private-remove', '#/lobby', { before: async (p) => { await p.click('[data-testid="private-row-40"]'); await p.locator('[data-testid="private-hide"]').scrollIntoViewIfNeeded(); } }],
  ['50-table-info-private-close', '#/table/41', { before: async (p) => { await p.click('[data-testid="side-tab-info"]'); await p.locator('[data-testid="private-close"]').scrollIntoViewIfNeeded(); } }],
  // Phones and tablets (CLIENT.md §6): touch, and the window a phone's browser leaves the page.
  ['60-phone-welcome', '#/welcome', { viewport: PHONE, touch: true }],
  ['61-phone-setup-overview', '#/setup/overview', { viewport: PHONE, touch: true, fullPage: true }],
  ['62-phone-lobby', '#/lobby', { viewport: PHONE, touch: true, fullPage: true }],
  ['63-phone-lobby-preview-sheet', '#/lobby', { viewport: PHONE, touch: true, before: (p) => p.locator('.tlist tbody tr').first().locator('td').first().click() }],
  ['64-phone-create-table', '#/lobby/create', { viewport: PHONE, touch: true }],
  ['65-phone-table-headsup-flop', '#/table/7/7', { viewport: PHONE, touch: true }],
  ['66-phone-table-6max-showdown-ru', '#/table/3/2', { lang: 'ru', viewport: PHONE, touch: true }],
  ['67-phone-table-9max-watching', '#/table/31/0', { viewport: PHONE, touch: true }],
  ['68-phone-table-side-panel', '#/table/7/7', { viewport: PHONE, touch: true, before: (p) => p.click('[data-testid="table-panel"]') }],
  ['69-phone-wallet-de', '#/settings/wallet', { lang: 'de', viewport: PHONE, touch: true, fullPage: true }],
  ['70-phone-help', '#/help', { viewport: PHONE, touch: true }],
  ['71-phone-sideways-table-headsup', '#/table/7/7', { viewport: PHONE_SIDEWAYS, touch: true }],
  ['72-phone-sideways-table-9max', '#/table/9/3', { viewport: PHONE_SIDEWAYS, touch: true }],
  ['73-phone-sideways-lobby', '#/lobby', { viewport: PHONE_SIDEWAYS, touch: true }],
  ['74-tablet-table-6max', '#/table/3/2', { viewport: TABLET, touch: true }],
  ['75-tablet-lobby', '#/lobby', { viewport: TABLET, touch: true }],
];

/** `LANGS=de,es`: each shot again in each of these languages (shots with a language of their own once). */
function shotList() {
  const langs = (process.env.LANGS ?? '').split(',').filter(Boolean);
  for (const l of langs) if (!(l in LOCALES)) throw new Error(`LANGS: unknown language ${l}`);
  if (!langs.length) return SHOTS;
  return SHOTS.filter(([, , o = {}]) => !o.lang).flatMap(([name, hash, o = {}]) => langs.map((lang) => [`${name}-${lang}`, hash, { ...o, lang }]));
}

async function main() {
  const filter = process.argv[2];
  if (!process.env.SKIP_BUILD) {
    console.log('building app/dist …');
    await build({ root: APP, logLevel: 'warn' });
  }
  const server = await preview({ root: APP, logLevel: 'warn', preview: { port: 4180, strictPort: false, host: '127.0.0.1' } });
  const base = server.resolvedUrls?.local[0];
  if (!base) throw new Error('vite preview did not report a URL');
  console.log(`serving ${base}`);

  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
  });
  console.log(`browser: ${browser.version()}`);
  await mkdir(OUT, { recursive: true });
  const written = [];
  try {
    for (const [name, hash, opts = {}] of shotList()) {
      if (filter && !name.includes(filter)) continue;
      const context = await browser.newContext({
        viewport: opts.viewport ?? VIEWPORT,
        // A phone's screen has two or three pixels per CSS pixel; at one the shots are hard to read.
        deviceScaleFactor: opts.touch ? 2 : 1,
        isMobile: !!opts.touch,
        hasTouch: !!opts.touch,
        colorScheme: 'dark',
        locale: LOCALES[opts.lang ?? 'en'],
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      // `?shot` hides the dev switcher and freezes the clock; `dev` shots show the switcher instead.
      await page.goto(`${base}?mock&${opts.dev ? 'dev' : 'shot'}&lang=${opts.lang ?? 'en'}${hash}`, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      if (opts.before) await opts.before(page);
      await page.waitForTimeout(250);
      // No page may be wider than its window (CLIENT.md §6): nothing to scroll sideways.
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (wide > 0) errors.push(`the page is ${wide} px wider than the window`);
      const file = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: file, fullPage: !!opts.fullPage });
      await context.close();
      if (errors.length) throw new Error(`${name}: page errors:\n  ${errors.join('\n  ')}`);
      written.push(file);
      console.log(`  ${path.relative(APP, file)}`);
    }
  } finally {
    await browser.close();
    await server.close();
  }
  console.log(`${written.length} screenshots in ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
