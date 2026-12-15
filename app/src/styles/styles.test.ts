// SPDX-License-Identifier: MIT OR Apache-2.0
// Layout rules that tests of rendered markup cannot see (renderToString applies no CSS).
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const css = read('./screens.css');
const tableCss = read('./table.css');
const baseCss = read('./base.css');
/** Declarations of the first rule whose selector is exactly `selector`. */
const rule = (selector: string, sheet = css): string => {
  const i = sheet.split('\n').findIndex((l) => l.trim() === `${selector} {`);
  if (i < 0) return '';
  const rest = sheet.split('\n').slice(i + 1);
  return rest.slice(0, rest.findIndex((l) => l.trim() === '}')).join('\n');
};

describe('funds callout (wizard, Add money, gas low)', () => {
  // Regression (Plasma beta, 2026-12-01): with two gas faucets the row "address + faucet buttons"
  // widened the grid track past the box, so the text and the buttons ran over its right edge.
  it('keeps its content inside the box: one shrinkable column, wrapping rows', () => {
    expect(rule('.wiz-funds')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(rule('.wiz-funds > .row')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.wiz-funds .invite-box')).toMatch(/min-width:\s*0/);
    expect(rule('.wiz-funds > .row:first-child > svg')).toMatch(/flex:\s*none/);
    expect(rule('.faucet-links__actions')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.wallet-faucet-address')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.wallet-faucet-address code')).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

// Regression (five languages, 2026-12-02): at the minimum width of 1024 px longer German, Spanish and
// Russian texts widened grid tracks sized by their content, so Settings and the table scrolled
// sideways, and the wizard cut step names off.
describe('long translations at 1024 px', () => {
  it('Settings: the sections column and the session blocks shrink, their rows wrap', () => {
    expect(rule('.settings')).toMatch(/grid-template-columns:\s*clamp\([^)]*\) minmax\(0,\s*1fr\)/);
    expect(rule('.sections__col')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(rule('.rpc')).toMatch(/grid-template-columns:\s*24px minmax\(0,\s*1fr\)/);
    expect(rule('.session')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(rule('.session > .row')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.session__grid')).toMatch(/repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  });

  it('table: the screen keeps the window width and the narrow hand rail names only the current step', () => {
    expect(rule('.tscreen', tableCss)).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(rule('.tbar__title h1', tableCss)).toMatch(/white-space:\s*nowrap/);
    const narrow = tableCss.slice(tableCss.indexOf('@media (max-width: 1199px)'));
    expect(narrow).toMatch(/\.rail-step:not\(\.rail-step--now\) \.rail-step__label \{\s*display:\s*none/);
  });

  it('wizard: step names wrap instead of being cut off', () => {
    expect(rule('.wiz-bar__name')).not.toMatch(/nowrap|ellipsis/);
    expect(rule('.wiz-bar__name')).toMatch(/overflow-wrap:\s*break-word/);
  });
});

// Fluid layout: the app stretches with the window, side columns grow
// within bounds, and a table list too wide for its panel scrolls inside it instead of spilling out.
// Regression (2026-12-03): only the lobby took the window; History, Settings and Help stopped at
// 1600 px with fixed columns. Every page now takes the window, wide windows get more columns.
describe('fluid layout', () => {
  /** The rules inside `@media (min-width: <px>px) { … }`. */
  const wide = (px: number) => {
    const at = css.indexOf(`@media (min-width: ${px}px) {`);
    expect(at).toBeGreaterThan(-1);
    return css.slice(at, css.indexOf('\n}\n', at));
  };

  it('every page takes the window: no page width, one side margin and one side column for all', () => {
    expect(rule('.page')).not.toMatch(/max-width/);
    expect(rule('.page')).toMatch(/padding:\s*28px var\(--gutter\) 60px/);
    expect(css).not.toMatch(/page--wide/);
    expect(baseCss).toMatch(/--gutter:\s*clamp\(/);
    expect(baseCss).toMatch(/--aside:\s*clamp\(/);
  });

  it('the lobby has the side column that grows with the window', () => {
    expect(rule('.lobby')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\) var\(--aside\)/);
    expect(rule('.panel:has(> .tlist)')).toMatch(/overflow-x:\s*auto/);
    expect(rule('.hstreets')).toMatch(/repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  });

  it('Settings: the menu grows, the sections stand in two columns on a wide window', () => {
    expect(rule('.settings')).toMatch(/clamp\(/);
    expect(wide(1760)).toMatch(/\.sections \{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  });

  it('Help: two shrinkable columns, four on a wide window, the cost list in two halves', () => {
    expect(rule('.help')).toMatch(/grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    expect(wide(1880)).toMatch(/\.help \{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
    expect(wide(1440)).toMatch(/\.help \.kv \{\s*grid-template-columns:\s*repeat\(2,\s*auto minmax\(0,\s*1fr\)\)/);
    expect(rule('.pub')).toMatch(/repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  });

  it('the wizard and the welcome screen grow with the window within a readable width', () => {
    expect(rule('.wiz')).toMatch(/max-width:\s*clamp\(/);
    expect(rule('.welcome__main')).toMatch(/max-width:\s*clamp\(/);
    expect(rule('.welcome__hero h1')).toMatch(/font-size:\s*clamp\(/);
  });

  it("the table's side panel grows with the window", () => {
    expect(rule('.tmain', tableCss)).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\) clamp\(/);
  });
});

// Regression (2026-12-03): with the Chat tab the side panel has four tabs, and "Ход раздачи" wrapped
// onto two lines; the tabs stay on one line and the panel is at least 312 px wide.
describe('side panel tabs', () => {
  it('stay on one line', () => {
    expect(rule('.tside__tabs button', tableCss)).toMatch(/white-space:\s*nowrap/);
    expect(rule('.tmain', tableCss)).toMatch(/clamp\(312px/);
  });
});

// Phones (2026-12-06): the app had a minimum width of 1024 px, so a phone showed a desktop page
// scrolling sideways; the table was cut off and the top bar covered the language menu.
describe('phones and narrow windows (CLIENT.md §6)', () => {
  const kitCss = read('./kit.css');
  /** The rules inside the first `@media <query> {` block of a sheet. */
  const media = (query: string, sheet: string) => {
    const at = sheet.indexOf(`@media ${query} {`);
    expect(at).toBeGreaterThan(-1);
    return sheet.slice(at, sheet.indexOf('\n}\n', at));
  };
  const PHONE = '(max-width: 760px), (max-height: 500px)';

  it('the page has no desktop minimum width; the table takes the visible window', () => {
    expect(rule('body', baseCss)).toMatch(/min-width:\s*320px/);
    expect(rule('.tscreen', tableCss)).toMatch(/height:\s*calc\(100dvh - var\(--topbar-h\)\)/);
  });

  it('a phone hides the top bar at a table, whose header leads back; the table fills the window', () => {
    const phone = media(PHONE, tableCss);
    expect(phone).toMatch(/\.topbar\.topbar--table \{\s*display:\s*none/);
    expect(phone).toMatch(/\.tbar__back \{\s*display:\s*inline-flex/);
    expect(phone).toMatch(/height:\s*100dvh/);
  });

  it('below 1200 px the side panel opens over the table', () => {
    const narrow = media('(max-width: 1199px)', tableCss);
    expect(narrow).toMatch(/\.tbar__panel \{\s*display:\s*inline-flex/);
    expect(narrow).toMatch(/\.tside\.tside--open \{\s*display:\s*flex;\s*position:\s*absolute/);
  });

  it('dialogs rise from the bottom across the width; text fields do not make iOS zoom', () => {
    const phone = media(PHONE, kitCss);
    expect(phone).toMatch(/\.dialog-backdrop \{\s*padding:\s*0;\s*place-items:\s*end stretch/);
    expect(media('(hover: none) and (pointer: coarse)', kitCss)).toMatch(/font-size:\s*16px/);
    // no tooltip left standing over a tapped control
    expect(media('(hover: none)', kitCss)).toMatch(/\.tip__bubble \{\s*display:\s*none/);
  });

  // Regression (2026-12-06): a switch's hidden checkbox in the seat controls' sideways-scrolling row
  // stuck out of the page, which then scrolled sideways on an iPhone SE.
  it('a switch holds its hidden checkbox', () => {
    expect(rule('.switch', kitCss)).toMatch(/position:\s*relative/);
  });

  // Regression (2026-12-06): on a phone the status under the board ran to three lines and a progress
  // bar and covered the player's own cards; a side pot's name wrapped onto a seat.
  it("the compact table's status is one line; pots never wrap", () => {
    const main = rule('.scene--compact .status__main', tableCss);
    expect(main).toMatch(/height:\s*16px/);
    expect(main).toMatch(/overflow:\s*hidden/);
    expect(rule('.scene--compact .status .progress', tableCss)).toMatch(/position:\s*absolute/);
    expect(rule('.scene--compact .center', tableCss)).toMatch(/width:\s*max-content/);
    expect(rule('.scene--compact .pot', tableCss)).toMatch(/white-space:\s*nowrap/);
    expect(rule('.scene--compact .pots:has(.pot + .pot) .chipstack', tableCss)).toMatch(/display:\s*none/);
  });

  it('one column below 900 px; the table list turns into cards in a narrow panel', () => {
    expect(media('(max-width: 899px)', css)).toMatch(/\.lobby \{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    const at = css.indexOf('@container (max-width: 600px) {');
    expect(at).toBeGreaterThan(-1);
    expect(css.slice(at)).toMatch(/\.tlist thead \{\s*display:\s*none/);
  });
});
