// SPDX-License-Identifier: MIT OR Apache-2.0
// Smoke test: every screen and every scenario frame renders (server-side) in every language
// without throwing and without untranslated placeholders.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { I18nProvider, LANGS, localeOf, translate, type Lang } from '../i18n';
import { MockPort, allFrames } from '../mock/mockPort';
import { networkVars } from '../model/costs';
import { AppProvider } from './app/store';
import { PrefsProvider, usePrefs, type CenterMessage } from './prefs';
import { MoneySwitch } from './app/MoneySwitch';
import { LangMenu } from './app/Shell';
import { BootScreen, WalletPrompt } from './app/App';
import { ArticleScreen } from './screens/ArticleScreen';
import { HelpScreen } from './screens/HelpScreen';
import { LobbyScreen } from './screens/LobbyScreen';
import { SetupWizard } from './screens/SetupWizard';
import { SettingsScreen } from './screens/SettingsScreen';
import { WelcomeScreen } from './screens/WelcomeScreen';
import { CreateTableDialog } from './screens/CreateTableDialog';
import { TableRulesDialog } from './screens/TableRules';
import { PrivateTableActions } from './screens/PrivateTableActions';
import { ActionBar } from './table/ActionBar';
import { SidePanel } from './table/SidePanel';
import { TableScene } from './table/TableScene';
import { JoinDialog, SeatControls } from './table/SeatControls';
import { needsOwnerFor } from './screens/MoneyForms';
import { HandDetail } from './history/HandHistory';
import { LeftTableDialog } from './table/LeftTableDialog';
import { TableScreen } from './screens/TableScreen';
import { ME } from '../mock/build';
import { SeatStatus, sameAddress } from '../model/types';
import { FaucetLinks } from './kit/money';

function render(lang: Lang, node: ReactNode, port = new MockPort()): string {
  // As App does: every text may use the network's names and fees (model/costs.ts).
  const s = port.getState();
  const defaults = networkVars(s.network, s.setup.sessionGasTarget, localeOf(lang));
  return renderToString(
    <PrefsProvider initialLang={lang}>
      <I18nProvider lang={lang} showBB={false} defaults={defaults} real={s.network.real}>
        <AppProvider port={port}>{node}</AppProvider>
      </I18nProvider>
    </PrefsProvider>,
  );
}

/** Text as renderToString escapes it. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const noPlaceholders = (html: string) => {
  expect(html).not.toMatch(/\{[a-z]+\}/i);
  expect(html).not.toMatch(/\b(table|phase|log|lobby|create|set|hist|onb|welcome|wiz)\.[a-z]+\.?[a-z]*\b(?![\w-]*=)/);
};

describe.each([
  ['en', 'Important: select the Plasma Testnet network on the faucet site.'],
  ['ru', 'Важно: на сайте крана выберите сеть Plasma Testnet.'],
] as const)('faucet links (%s)', (lang, note) => {
  it('remind the player which network to choose', () => {
    const html = render(lang, <FaucetLinks asset="gas" />);
    expect(html.match(/data-testid="faucet-link"/g)?.length).toBeGreaterThan(0);
    expect(html).toContain('data-testid="faucet-network-note"');
    expect(html).toContain(note);
  });
});

describe.each([
  ['en', 'Get test USDC', 'Get test XPL', 'Wallet address to paste into a faucet:'],
  ['ru', 'Получить тестовые USDC', 'Получить тестовые XPL', 'Адрес кошелька для вставки на сайте крана:'],
] as const)('wallet faucets (%s)', (lang, money, gas, address) => {
  it('always offers separate ways to fund the wallet with money and gas tokens', () => {
    const html = render(lang, <SettingsScreen section="wallet" />);
    expect(html).toContain('data-testid="wallet-faucet-address"');
    expect(html).toContain('data-testid="wallet-money-faucet"');
    expect(html).toContain('data-testid="wallet-gas-faucet"');
    expect(html).toContain('Circle (USDC)');
    expect(html).toContain('OpenFaucet (XPL)');
    expect(html).toContain(money);
    expect(html).toContain(gas);
    expect(html).toContain(address);
    expect(html.match(/data-testid="faucet-network-note"/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

describe.each(LANGS)('test and real money (CLIENT §1.1) (%s)', (lang) => {
  const pages: [string, ReactNode][] = [
    ['welcome', <WelcomeScreen />],
    ['lobby', <LobbyScreen create={false} />],
    ['create', <CreateTableDialog onClose={() => {}} />],
    ['settings', <SettingsScreen section="wallet" />],
    ['help', <HelpScreen />],
    ...[1, 5, 6].map((n): [string, ReactNode] => [`setup step ${n}`, <SetupWizard route={{ name: 'setup', step: n, check: true, ret: null }} />]),
  ];
  const TEST_MONEY = /test (USDC|USDT0|XPL|money|dollars)|тестовы[а-я]+ (USD|XPL|деньг)|Test-(USD|XPL)|de prueba de un faucet|水龙头|faucet|кран/i;
  it.each(pages)('%s: with real money nothing speaks of faucets or free money', (_name, node) => {
    const html = render(lang, node, new MockPort({ real: true }));
    // The switch, its Settings row and the note on our bots name test money on purpose.
    const words = html.replace(/<div class="money-switch[^]*?<\/div><\/div>/g, '').replace(new RegExp(esc(translate(lang, 'rules.bots.hint.real')), 'g'), '').replace(esc(translate(lang, 'mode.title')), '').replace(esc(translate(lang, 'set.money.text')), '').replace(/<[^>]+>/g, ' ');
    expect(words).not.toMatch(TEST_MONEY);
    expect(words).not.toContain('Testnet');
    noPlaceholders(html);
  });

  it('the switch shows the money in use, and is not there in an app with one network', () => {
    const pressed = (html: string) => [...html.matchAll(/aria-pressed="(true|false)"><span class="money-switch__full">([^<]*)</g)].map((m) => [m[2], m[1]]);
    const names = [translate(lang, 'mode.test'), translate(lang, 'mode.cash')];
    expect(pressed(render(lang, <MoneySwitch />))).toEqual([[names[0], 'true'], [names[1], 'false']]);
    expect(pressed(render(lang, <MoneySwitch />, new MockPort({ real: true })))).toEqual([[names[0], 'false'], [names[1], 'true']]);
    const one = new MockPort();
    one.getState().network = { ...one.getState().network, other: null };
    expect(render(lang, <MoneySwitch />, one)).toBe('');
  });

  it('with real money no table admits bots: no bot counters, no bots filter', () => {
    const create = (port: MockPort) => render(lang, <CreateTableDialog onClose={() => {}} />, port);
    const lobby = (port: MockPort) => render(lang, <LobbyScreen create={false} />, port);
    const filter = esc(translate(lang, 'lobby.filter.bots.all'));
    expect(create(new MockPort())).toMatch(/data-testid="rules-medium"[^]*data-testid="rules-strong"/);
    expect(lobby(new MockPort())).toContain(filter);
    const html = create(new MockPort({ real: true }));
    expect(html).not.toMatch(/data-testid="rules-(medium|strong)"/);
    expect(html).toContain(esc(translate(lang, 'rules.bots.hint.real')));
    expect(html).toContain(esc(translate(lang, 'rules.summary.noBots')));
    expect(html).toContain('data-testid="rules-chat"');
    expect(lobby(new MockPort({ real: true }))).not.toContain(filter);
  });

  it('a private table admits no bots: counters off and a note; open to anyone, the counters work', () => {
    const note = esc(translate(lang, 'rules.bots.private'));
    const plus = (html: string, id: string) => new RegExp(`data-testid="${id}"[^]*?</button>[^]*?<button([^>]*)>`).exec(html)![1]!;
    const create = (isPrivate: boolean, port = new MockPort()) => render(lang, <CreateTableDialog onClose={() => {}} initialPrivate={isPrivate} />, port);
    const closed = create(true);
    expect(closed).toContain(note);
    const open = create(false);
    expect(open).not.toContain(note);
    for (const id of ['rules-medium', 'rules-strong']) {
      expect(plus(closed, id)).toContain('disabled');
      expect(plus(open, id)).not.toContain('disabled');
    }
    // With real money the reason is another one, at every table.
    expect(create(true, new MockPort({ real: true }))).not.toContain(note);
  });

  it('the host of a private table changes the chat only, and sees why there are no bots', () => {
    const info = { maxSeats: 6, isPrivate: true, host: '0x00000000000000000000000000000000000000Aa' as const, maxMediumBots: 2, maxStrongBots: 0, chat: false };
    const html = render(lang, <TableRulesDialog tableId={1n} info={info} onClose={() => {}} />);
    expect(html).toContain(esc(translate(lang, 'rules.bots.private')));
    expect(html).toContain('data-testid="rules-chat"');
    expect(html).not.toMatch(/data-testid="rules-(medium|strong)"/);
    // Saving clears the limits of a table that has them, so it is possible without touching the chat.
    const save = (h: string) => /<button([^>]*data-testid="rules-save"[^>]*)>/.exec(h)![1]!;
    expect(save(html)).not.toContain('disabled');
    expect(save(render(lang, <TableRulesDialog tableId={1n} info={{ ...info, maxMediumBots: 0 }} onClose={() => {}} />))).toContain('disabled');
  });

  it('a table says that it is played for real money', () => {
    const table = (port: MockPort) => {
      port.commands.openTable(7n, 0);
      return render(lang, <TableScreen tableId={7n} frame={0} windowed={false} />, port);
    };
    expect(table(new MockPort())).not.toContain('data-testid="real-money-badge"');
    expect(table(new MockPort({ real: true }))).toContain('data-testid="real-money-badge"');
  });
});

describe.each(LANGS)('screens render (%s)', (lang) => {
  const screens: [string, ReactNode][] = [
    ['welcome', <WelcomeScreen />],
    ['setup overview', <SetupWizard route={{ name: 'setup', step: 'overview', check: false, ret: null }} />],
    ['setup ready', <SetupWizard route={{ name: 'setup', step: 'ready', check: false, ret: null }} />],
    ['lobby', <LobbyScreen create={false} />],
    ['create', <CreateTableDialog onClose={() => {}} />],
    ['settings', <SettingsScreen section="network" />],
    ['help', <HelpScreen />],
    ['help article', <ArticleScreen />],
  ];
  it.each(screens)('%s', (_name, node) => {
    const html = render(lang, node);
    expect(html.length).toBeGreaterThan(500);
    noPlaceholders(html);
  });

  it('help links the article, which opens with a way back', () => {
    expect(render(lang, <HelpScreen />)).toContain('href="#/help/article"');
    const html = render(lang, <ArticleScreen />);
    expect(html).toContain('href="#/help"');
    expect(html).toContain('<article class="panel article" lang="en"');
    expect(html).toContain('Poker without a dealer');
  });

  // Fluid layout (CLIENT.md §6): two column groups that stand side by side on a wide window and one
  // after the other below it, in the menu's order.
  it('settings: the sections in two column groups, in the order of the menu', () => {
    const html = render(lang, <SettingsScreen section="network" />);
    const cols = html.split('class="sections__col"').slice(1);
    expect(cols).toHaveLength(2);
    const ids = (s: string) => [...s.matchAll(/<section class="panel[^"]*" id="s-([a-z]+)"/g)].map((m) => m[1]);
    expect(ids(cols[0]!)).toEqual(['setup', 'nickname', 'network', 'wallet']);
    expect(ids(cols[1]!)).toEqual(['account', 'sessions', 'prefs', 'diagnostics']);
  });

  it("settings link the network profile's official RPC list", () => {
    const html = render(lang, <SettingsScreen section="network" />);
    expect(html).toContain('href="https://docs.plasma.org/docs/plasma-chain/tools/rpc-providers.md"');
  });

  it.each(allFrames().map((f) => [`${f.scenario}/${f.frame}`, f.snapshot] as const))('table %s', (_name, s) => {
    const port = new MockPort();
    const html = render(
      lang,
      <>
        <TableScene s={s} onSit={() => {}} />
        <SeatControls s={s} cmd={port.commands} />
        <ActionBar s={s} onAct={() => {}} />
        <SidePanel s={s} />
      </>,
      port,
    );
    noPlaceholders(html);
    if (s.mySeat !== null && s.myHole) expect(html).toMatch(/role="img" aria-label="[^"]+"/);
  });
});

// Connection wizard (CLIENT §4.1): every step renders in every language, for a fresh browser wallet
// (what the wallet will show, warnings) and for a fresh built-in wallet (silent steps).
describe.each(LANGS)('connection wizard (%s)', (lang) => {
  it.each([1, 2, 3, 4, 5, 6, 7])('step %i of 7, browser and built-in wallet', async (n) => {
    for (const kind of ['browser', 'builtin'] as const) {
      const port = new MockPort({ connected: false });
      if (kind === 'browser') await port.commands.connectBrowserWallet('mock');
      else await port.commands.createBuiltInWallet('password');
      const html = render(lang, <SetupWizard route={{ name: 'setup', step: n, check: false, ret: null }} />, port);
      noPlaceholders(html);
      if (lang === 'en' || lang === 'ru') expect(html).toContain(lang === 'en' ? `Step ${n} of 7` : `Шаг ${n} из 7`);
      expect(html).toContain(esc(translate(lang, 'wiz.stepOf', { n, total: 7, name: '\0' }).split('\0')[0]!));
      expect(html.match(/data-testid="wiz-seg-\d"/g)?.length).toBe(7);
      if (n >= 3 && n <= 7) expect(html.includes('data-testid="wiz-shows"')).toBe(kind === 'browser');
      if (kind === 'builtin' && n >= 3 && n <= 7) expect(html).toContain('data-testid="wiz-silent"');
      if (n === 3) expect(html).toContain('data-testid="name-input"');
    }
  });

  it('the overview lists all seven steps with the totals', () => {
    const port = new MockPort({ connected: false });
    const html = render(lang, <SetupWizard route={{ name: 'setup', step: 'overview', check: false, ret: null }} />, port);
    expect(html.match(/<li/g)?.length).toBeGreaterThanOrEqual(14);
    if (lang === 'en') expect(html).toContain('8 wallet confirmations');
    if (lang === 'ru') expect(html).toContain('Подтверждений в кошельке после подключения: 8');
    expect(html).toContain(esc(translate(lang, 'wiz.fact.confirm', { n: 8 })));
    expect(html).toContain(esc(translate(lang, 'wiz.start')));
  });
});

it('the master-key step shows the exact message and that it is asked twice', async () => {
  const port = new MockPort({ connected: false });
  await port.commands.connectBrowserWallet('mock');
  await port.commands.switchNetwork();
  const html = render('en', <SetupWizard route={{ name: 'setup', step: 4, check: false, ret: null }} />, port);
  expect(html).toContain('Trust Poker master key v1. Sign this only in the Trust Poker app');
  expect(html).toContain('You will confirm twice');
  expect(html).toContain('9746');
});

it('the session-permission step names the fields of SessionGrant and the permit warning', async () => {
  const port = new MockPort({ connected: false });
  await port.commands.connectBrowserWallet('mock');
  await port.commands.switchNetwork();
  await port.commands.unlockMaster();
  const html = render('en', <SetupWizard route={{ name: 'setup', step: 5, check: false, ret: null }} />, port);
  for (const f of ['owner', 'session', 'tableId', 'maxLock', 'expiry', 'salt']) expect(html).toContain(`<dt>${f}</dt>`);
  expect(html).toContain('any Trust Poker table');
  expect(html).toMatch(/token permit/);
});

// The contract calls' warnings: the wallet may not decode the call, so compare the address; the
// contract's source is verified on the explorer. Never "not verified".
it.each(LANGS)('the nickname and deposit steps warn about undecoded calls, not about unverified sources (%s)', async (lang) => {
  const port = new MockPort({ connected: false });
  await port.commands.connectBrowserWallet('mock');
  await port.commands.switchNetwork();
  const network = port.getState().network.name;
  const name = render(lang, <SetupWizard route={{ name: 'setup', step: 3, check: false, ret: null }} />, port);
  const deposit = render(lang, <SetupWizard route={{ name: 'setup', step: 7, check: false, ret: null }} />, port);
  for (const html of [name, deposit]) expect(html).toContain(esc(translate(lang, 'wiz.warn.method', { network })));
  if (lang === 'en') {
    for (const html of [name, deposit]) {
      expect(html).toContain('its source code is verified on the Plasma Testnet explorer');
      expect(html).not.toMatch(/not (yet )?verified|unverified/i);
    }
  }
});

it('the action bar offers fold, call and a raise with presets when the account is to act', () => {
  const s = allFrames().find((f) => f.scenario === 'hu' && f.frame === 'preflop-me')!.snapshot;
  const html = render('en', <ActionBar s={s} onAct={() => {}} />);
  expect(html).toContain('Fold');
  expect(html).toContain('Call');
  expect(html).toContain('Raise to');
  expect(html).toContain('aria-keyshortcuts="F"');
  // Preflop before a raise: sizes in big blinds (CLIENT §4).
  const presetsOf = (h: string) => [...h.matchAll(/data-testid="preset-(\w+)"/g)].map((m) => m[1]);
  expect(presetsOf(html)).toEqual(['bb25', 'bb3', 'bb4', 'pot', 'allIn']);
  expect(html).toContain('2.5 BB');
  expect(render('ru', <ActionBar s={s} onAct={() => {}} />)).toContain('2,5 BB');
});

// While checking is free there is no Fold button (F checks instead).
it('no Fold button while checking is free; pot fractions postflop', () => {
  const s = allFrames().find((f) => f.scenario === 'hu' && f.frame === 'flop-me')!.snapshot;
  const html = render('en', <ActionBar s={s} onAct={() => {}} />);
  expect(html).not.toContain('abtn--fold');
  expect(html).toContain('Check');
  expect(html).toContain('aria-keyshortcuts="C F"');
  expect([...html.matchAll(/data-testid="preset-(\w+)"/g)].map((m) => m[1])).toEqual(['third', 'half', 'threeQuarters', 'pot', 'allIn']);
});

it('facing a raise the Fold button is back', () => {
  const s = allFrames().find((f) => f.scenario === 'preact' && f.frame === 'flop-raise-me')!.snapshot;
  expect(render('en', <ActionBar s={s} onAct={() => {}} />)).toContain('abtn--fold');
});

describe('pre-actions while another player acts (CLIENT §4)', () => {
  const frame = (scenario: string, id: string) => allFrames().find((f) => f.scenario === scenario && f.frame === id)!.snapshot;
  const boxes = (html: string) => [...html.matchAll(/<button[^>]*data-testid="pre-\w+"[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, '').replace(/\s/g, ' ').trim());

  it('checking is free: Check/Fold, Check, Call any, none ticked', () => {
    const html = render('en', <ActionBar s={frame('preact', 'flop-wait')} onAct={() => {}} />);
    expect(html).toContain('data-testid="pre-actions"');
    expect(boxes(html)).toEqual(['Check/Fold', 'Check', 'Call any']);
    expect(html).not.toContain('aria-checked="true"');
    expect(html).not.toContain('abtn--fold');
  });

  it('facing a bet: Fold, Call with the amount, Call any (Russian too)', () => {
    const s = frame('preact', 'flop-bet-wait');
    expect(boxes(render('en', <ActionBar s={s} onAct={() => {}} />))).toEqual(['Fold', 'Call$0.40', 'Call any']);
    expect(boxes(render('ru', <ActionBar s={s} onAct={() => {}} />))).toEqual(['Фолд', 'Колл0,40 $', 'Колл любой']);
  });

  it('not shown on the own turn, after acting with nothing owed, when folded or watching', () => {
    for (const [sc, id] of [
      ['preact', 'flop-raise-me'],
      ['preact', 'flop-called'],
      ['hu', 'preflop-opp'],
      ['redeal', 'continues'],
      ['ninemax', 'watching'],
    ] as const) {
      const html = render('en', <ActionBar s={frame(sc, id)} onAct={() => {}} />);
      expect(html, `${sc}/${id}`).not.toContain('data-testid="pre-actions"');
    }
  });
});

it('raise is closed after a short all-in (B3): no raise button, a note instead', () => {
  const s = allFrames().find((f) => f.scenario === 'sidepots' && f.frame === 'flop-raise-closed')!.snapshot;
  const html = render('en', <ActionBar s={s} onAct={() => {}} />);
  expect(html).toContain('Raising is closed');
  expect(html).not.toContain('Raise to');
  expect(html).toContain('Call');
});

// Every kind of message in the table centre can be turned off in Settings; all are on by default.
describe('messages in the table centre (CLIENT §4)', () => {
  const frame = (scenario: string, id: string) => allFrames().find((f) => f.scenario === scenario && f.frame === id)!.snapshot;
  const folded = frame('redeal', 'river-release');
  const result = frame('hu', 'result');
  const waiting = { ...result, result: null };
  const overdue = { ...frame('protocol', 'shuffle-other'), hand: { ...frame('protocol', 'shuffle-other').hand, deadline: 1n } };
  /** The table centre with these switches saved on the device (PrefsProvider reads them from localStorage). */
  const scene = (s: typeof result, center: Partial<Record<CenterMessage, boolean>> = {}) => {
    const g = globalThis as { window?: unknown };
    const had = 'window' in g;
    const prev = g.window;
    g.window = { localStorage: { getItem: () => JSON.stringify({ center }) } };
    try {
      return render('en', <TableScene s={s} onSit={() => {}} />);
    } finally {
      if (had) g.window = prev;
      else delete g.window;
    }
  };

  it('all are shown by default', () => {
    expect(scene(folded)).toContain('data-testid="status-folded"');
    expect(scene(result)).toContain('class="banner');
    expect(scene(waiting)).toContain('Waiting for next hand');
    expect(scene(overdue)).toContain('Deadline passed');
  });

  it('own folded cards stay on the seat, faded, during the hand and with its result', () => {
    for (const s of [folded, frame('sitout', 'idle-sitting-out')]) expect(scene(s).match(/seat__cards--folded/g)).toHaveLength(1);
    expect(scene(folded)).toContain('Jack of hearts');
    expect(scene(result)).not.toContain('seat__cards--folded');
  });

  it('a hidden "You folded" gives way to the hand progress, which can be hidden too', () => {
    const html = scene(folded, { folded: false });
    expect(html).not.toContain('status-folded');
    expect(html).toContain('Revealing the river');
    expect(scene(folded, { folded: false, progress: false })).not.toContain('class="status');
    // Only the fold message off: the result and the progress of other hands stay.
    expect(scene(result, { folded: false })).toContain('class="banner');
  });

  it('a hidden "Deadline passed" gives way to the hand progress', () => {
    const html = scene(overdue, { overdue: false });
    expect(html).not.toContain('Deadline passed');
    expect(html).toContain('Shuffling');
  });

  it('the result and the waiting line can be hidden', () => {
    expect(scene(result, { result: false })).not.toContain('class="banner');
    expect(scene(waiting, { waiting: false })).not.toContain('class="status');
  });

  it('Settings has a switch for each kind, all on by default', () => {
    const html = render('ru', <SettingsScreen section="prefs" />);
    noPlaceholders(html);
    const group = html.slice(html.indexOf('data-testid="settings-center"'));
    expect(group).toContain('Сообщения в центре стола');
    for (const label of ['Ход раздачи', 'Вы сбросили карты', 'Срок истёк', 'Ожидание следующей раздачи или игроков', 'Итог раздачи']) expect(group).toContain(label);
    expect(group.match(/role="switch" checked=""/g)?.length).toBeGreaterThanOrEqual(5);
  });
});

describe('beta defaults (CLIENT §4)', () => {
  it('a folded player who still owes a share is told to stay online', () => {
    const s = allFrames().find((f) => f.scenario === 'redeal' && f.frame === 'river-release')!.snapshot;
    const html = render('en', <ActionBar s={s} onAct={() => {}} />);
    expect(html).toContain('Stay online until the hand ends');
    expect(html).toContain('Your device still helps reveal the cards');
  });

  it('the create dialog starts private and resilient (PROTOCOL §6.13)', () => {
    const html = render('en', <CreateTableDialog onClose={() => {}} />);
    expect(html).toMatch(/role="switch" checked=""/);
    expect(html).toMatch(/aria-pressed="true"><b><svg[^]*?<\/svg>Resilient<span class="badge badge--gold">Recommended/);
    expect(html).toMatch(/aria-pressed="false"><b><svg[^]*?<\/svg>Strict</);
  });

  it('the lobby promotes private tables and labels public ones', () => {
    const html = render('en', <LobbyScreen create={false} />);
    expect(html.indexOf('Private tables')).toBeGreaterThan(-1);
    expect(html.indexOf('Private tables')).toBeLessThan(html.indexOf('Open to anyone'));
    expect(html).toContain('Invited');
    expect(html).toContain('Host');
    // PROTOCOL §4.6: the header counts the listed tables.
    const listed = (html.match(/class="pcardrow"/g) ?? []).length + (html.match(/data-testid="lobby-row-\d+"/g) ?? []).length;
    expect(html).toContain(`data-testid="lobby-stat-tables">${listed}<`);
    expect(listed).toBe(13);
    // The "hide empty" age again, one hour by default.
    expect(html).toMatch(/data-testid="lobby-hide-empty"[^>]*>|value="1"[^>]*data-testid="lobby-hide-empty"/);
    expect(html).toContain('Hide empty for more than');
  });

  // CLIENT §3 "Closing a private table".
  it('a private table: the host closes it, an invited player removes it, a seated account leaves first', () => {
    const port = new MockPort();
    const invited = port.getState().invites[0]!;
    expect(render('en', <PrivateTableActions tableId={99n} isHost seated={false} />, port)).toMatch(/data-testid="private-close"[^>]*>.*Close table/);
    expect(render('en', <PrivateTableActions tableId={99n} isHost seated={false} />, port)).not.toContain('disabled');
    const seated = render('en', <PrivateTableActions tableId={99n} isHost seated />, port);
    expect(seated).toMatch(/disabled=""[^>]*data-testid="private-close"|data-testid="private-close"[^>]*disabled=""/);
    expect(seated).toContain('Leave the table first.');
    expect(render('en', <PrivateTableActions tableId={invited} isHost={false} seated={false} />, port)).toMatch(/data-testid="private-hide"[^>]*>.*Remove from list/);
    // Neither host nor invited: nothing to offer.
    expect(render('en', <PrivateTableActions tableId={98n} isHost={false} seated={false} />, port)).toBe('');
    for (const lang of LANGS) noPlaceholders(render(lang, <PrivateTableActions tableId={invited} isHost={false} seated={false} />, port));
  });

  it('a closed or removed private table leaves the lobby unless the account sits there', async () => {
    const port = new MockPort();
    const st = port.getState();
    const mine = (x: (typeof st.lobby)[number]) => x.seats.some((q) => q.status !== SeatStatus.Empty && sameAddress(q.owner, ME));
    const hosted = st.lobby.find((x) => x.info.isPrivate && sameAddress(x.info.host, ME) && !mine(x))!;
    const seatedAt = st.lobby.find((x) => x.info.isPrivate && mine(x))!;
    const rows = () => (render('en', <LobbyScreen create={false} />, port).match(/class="pcardrow"/g) ?? []).length;
    const before = rows();
    await port.commands.closePrivateTable(hosted.tableId);
    expect(port.getState().hiddenTables).toContain(hosted.tableId);
    expect(rows()).toBe(before - 1);
    expect(render('en', <PrivateTableActions tableId={hosted.tableId} isHost seated={false} />, port)).toContain('You closed this table');
    await port.commands.hidePrivateTable(seatedAt.tableId);
    expect(rows()).toBe(before - 1);
    // An invite link to a hidden table lists it again.
    await port.commands.acceptInvite(hosted.tableId, '0x01');
    expect(rows()).toBe(before);
  });

  it.each(['en', 'ru'] as const)('the lobby shows the chat: names, an unverified sender, the input and the note (%s)', (lang) => {
    const html = render(lang, <LobbyScreen create={false} />);
    expect(html).toContain('data-testid="lobby-chat"');
    expect(html.match(/data-testid="chat-line"/g)!.length).toBe(5);
    expect(html).toContain(lang === 'en' ? 'guest·cccccc' : 'гость·cccccc');
    expect(html).toContain('chat-line--mine');
    expect(html).toContain('data-testid="chat-input"');
    expect(html).toContain(lang === 'en' ? 'Never sign anything because of a link in the chat' : 'Никогда ничего не подписывайте по ссылкам из чата');
    noPlaceholders(html);
  });

  it('without a connected wallet the chat is read-only and offers the connection', () => {
    const html = render('en', <LobbyScreen create={false} />, new MockPort({ connected: false }));
    expect(html).toContain('data-testid="lobby-chat"');
    expect(html).not.toContain('data-testid="chat-input"');
    expect(html).toContain('data-testid="chat-connect"');
  });

  it.each(['en', 'ru'] as const)('the lobby lists who is seated now and what they are doing (%s)', (lang) => {
    const html = render(lang, <LobbyScreen create={false} />);
    expect(html).toContain('data-testid="players-now"');
    expect(html.match(/data-testid="players-now-row"/g)!.length).toBeGreaterThan(3);
    expect(html).toContain(lang === 'en' ? 'Players now' : 'Сейчас за столами');
    noPlaceholders(html);
  });
});

// Table windows (CLIENT §4): no app menu, the table's own hand history in the side
// panel, and the dialog shown before the window closes itself after the player left.
describe.each(['en', 'ru'] as const)('table window (%s)', (lang) => {
  it('the side panel lists the hands of this table, newest first, with the viewer\'s result', async () => {
    const port = new MockPort();
    port.commands.openTable(7n, 0);
    await port.commands.loadTableHistory(7n);
    const s = port.getState().table!;
    const html = render(lang, <SidePanel s={s} initialTab="history" />, port);
    noPlaceholders(html);
    expect(html).toContain('data-testid="table-history"');
    const ids = [...html.matchAll(/data-testid="hand-(\d+)"/g)].map((m) => Number(m[1]));
    expect(ids.length).toBeGreaterThan(3);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    // One table: rows do not repeat the table number.
    expect(html).not.toMatch(lang === 'en' ? /Table #7/ : /Стол #7/);
    expect(html).toMatch(/net-(pos|neg)/);
  });

  it('one hand\'s details fit the side panel', async () => {
    const port = new MockPort();
    port.commands.openTable(7n, 0);
    await port.commands.loadTableHistory(7n);
    const rec = port.getState().tableHistory!.records.find((r) => Object.keys(r.shown).length > 0)!;
    const me = Number(Object.entries(rec.owners!).find(([, a]) => a === ME)![0]);
    const html = render(lang, <HandDetail rec={rec} mySeat={me} compact />, port);
    noPlaceholders(html);
    expect(html).toContain('hdetail--compact');
    expect(html).toContain(lang === 'en' ? 'You' : 'Вы');
  });

  it('the table in its own window has no app menu but shows the network and version', () => {
    const port = new MockPort();
    port.commands.openTable(7n, 0);
    const html = render(lang, <TableScreen tableId={7n} frame={0} windowed />, port);
    noPlaceholders(html);
    expect(html).toContain('tscreen--window');
    expect(html).toContain('data-testid="app-version"');
    expect(html).not.toContain('topnav');
  });

  it('a shuffle from scratch after the players changed says why (CLIENT §5b)', () => {
    const frame = (id: string) => allFrames().find((f) => f.scenario === 'protocol' && f.frame === id)!.snapshot;
    const html = render(lang, <TableScene s={frame('shuffle-other')} onSit={() => {}} />);
    noPlaceholders(html);
    expect(html).toContain('data-testid="status-roster-change"');
    expect(html).toContain(lang === 'en' ? 'A player joined, so shuffling takes a little longer' : 'Присоединился игрок, поэтому тасовка');
    // The same players as in the last hand: no explanation.
    expect(render(lang, <TableScene s={frame('shuffle-mine')} onSit={() => {}} />)).not.toContain('status-roster-change');
  });

  it('a new deck: every player that holds it prepares its cards, a folded one too (PROTOCOL §9.2)', () => {
    const s = allFrames().find((f) => f.scenario === 'redeal' && f.frame === 'prepare')!.snapshot;
    const html = render(lang, <TableScene s={s} onSit={() => {}} />);
    noPlaceholders(html);
    expect(html).toContain(lang === 'en' ? 'New deck: preparing cards' : 'Новая колода: подготовка карт');
    expect(html).toContain(lang === 'en' ? '2/4 done' : 'Готово 2/4');
    const log = render(lang, <SidePanel s={s} />);
    noPlaceholders(log);
    expect(log).toContain(lang === 'en' ? 'Prepares their cards for the new deck' : 'Готовит свои карты для новой колоды');
    expect(log).toContain(lang === 'en' ? '4 players make and shuffle it, 3 of them still in' : 'её собирают и тасуют все, кто не пропустил шаг (4), из них в раздаче 3');
    // Seen from the folded holder (seat 1) while its step is still open: its device takes part.
    const folded = { ...s, mySeat: 0, myHole: null, obligations: s.obligations.map((o) => (o.seat === 0 ? { ...o, fulfilled: false } : o)) };
    const mine = render(lang, <TableScene s={folded} onSit={() => {}} />);
    noPlaceholders(mine);
    expect(mine).toContain('data-testid="status-folded"');
    expect(mine).toContain(lang === 'en' ? 'Your device helps make the new deck' : 'Ваше устройство участвует в новой колоде');
  });

  it('the table header has a sound switch (the Settings preference, default on)', () => {
    const port = new MockPort();
    port.commands.openTable(7n, 0);
    for (const windowed of [true, false]) {
      const html = render(lang, <TableScreen tableId={7n} frame={0} windowed={windowed} />, port);
      noPlaceholders(html);
      expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*data-testid="sound-toggle"/);
      expect(html).toContain(lang === 'en' ? 'Sound on. Click to mute' : 'Звук включён. Нажмите, чтобы выключить');
    }
  });

  it('the table header leads back to the lobby and opens the side panel over a narrow table (CLIENT §6)', () => {
    const port = new MockPort();
    port.commands.openTable(7n, 0);
    const html = render(lang, <TableScreen tableId={7n} frame={0} />, port);
    noPlaceholders(html);
    expect(html).toMatch(/<a[^>]*href="#\/lobby"[^>]*data-testid="table-back"/);
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*aria-controls="tside"[^>]*data-testid="table-panel"/);
    expect(html).toContain(lang === 'en' ? 'Chat, hand log, history and table' : 'Чат, ход раздачи, история и стол');
    expect(html).toContain('class="tside" id="tside"');
    // The table's own window has no lobby to lead back to.
    expect(render(lang, <TableScreen tableId={7n} frame={0} windowed />, port)).not.toContain('data-testid="table-back"');
    const s = port.getState().table!;
    expect(render(lang, <SidePanel s={s} open />, port)).toContain('class="tside tside--open"');
  });

  it('after leaving, the window says the money is back and that it closes', () => {
    const html = render(lang, <LeftTableDialog onStay={() => {}} />);
    noPlaceholders(html);
    expect(html).toContain('data-testid="left-table"');
    expect(html).toContain(lang === 'en' ? 'closes in 5 s' : 'закроется через 5 с');
  });
});

// A new window's built-in wallet is locked; a table window has no menu (CLIENT §4): the buy-in
// dialog unlocks it in place when the buy-in needs the wallet.
describe('owner wallet in a table window', () => {
  const grant = { maxLock: 10_000n, spent: 0n, expiry: 2_000_000_000n, revoked: false };
  it('needs the owner only for a deposit or a new session permission', () => {
    expect(needsOwnerFor(2600n, 1000n, grant, 1_800_000_000)).toBe(true); // $16 short
    expect(needsOwnerFor(1300n, 1250n, grant, 1_800_000_000)).toBe(true); // 50 cents short
    expect(needsOwnerFor(1000n, 1000n, grant, 1_800_000_000)).toBe(false);
    expect(needsOwnerFor(1000n, 5000n, null, 1_800_000_000)).toBe(true);
    expect(needsOwnerFor(1000n, 5000n, { ...grant, spent: 9_500n }, 1_800_000_000)).toBe(true);
    expect(needsOwnerFor(1000n, 5000n, grant, 2_000_000_000 - 300)).toBe(true); // expires within 10 minutes
    expect(needsOwnerFor(1000n, 5000n, { ...grant, revoked: true }, 1_800_000_000)).toBe(true);
  });

  it('the buy-in dialog asks for the password and holds "Sit down" until unlocked', () => {
    const port = new MockPort();
    port.commands.openTable(41n, 0);
    const st = port.getState();
    port.getState = () => ({ ...st, setup: { ...st.setup, wallet: 'locked', lockedAddress: ME } });
    const s = port.getState().table!;
    const free = s.table.seats.findIndex((x, i) => i < s.table.params.maxSeats && x.status === 0);
    const html = render('en', <JoinDialog s={s} seat={free} cmd={port.commands} chips={1250n} ready onClose={() => {}} />, port);
    expect(html).toContain('data-testid="unlock-here"');
    expect(html).toMatch(/disabled=""[^>]*data-testid="join-submit"/);
    const unlocked = render('en', <JoinDialog s={s} seat={free} cmd={port.commands} chips={1250n} ready onClose={() => {}} />, new MockPort());
    expect(unlocked).not.toContain('data-testid="unlock-here"');
  });
});

it('the hand log names the hand by its number, not as an amount (regression: "Hand #$0.04")', () => {
  const s = allFrames().find((f) => f.scenario === 'hu' && f.snapshot.events.some((e) => e.type === 'HandStarted'))!.snapshot;
  const id = (s.events.find((e) => e.type === 'HandStarted') as { handId: bigint }).handId;
  const html = render('en', <SidePanel s={s} />);
  expect(html).toContain(`Hand #${id} started`);
  expect(html).not.toMatch(/Hand #\$/);
});

// The language menu (CLIENT §4) replaces the EN/RU switch: one button with the current language,
// the list of all languages under their own names once opened (the e2e screenshots open it).
describe('language menu', () => {
  it.each(LANGS)('shows the current language (%s)', (lang) => {
    const html = render(lang, <LangMenu />);
    expect(html).toContain('data-testid="lang-menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(`>${lang.toUpperCase()}<`);
    expect(html).not.toContain('data-testid="lang-list"');
    expect(render(lang, <LangMenu full />)).toContain(`lang="${lang}">${esc(LANG_INFO_NAMES[lang])}<`);
  });

  it('the top bar and the welcome screen use it', () => {
    const html = render('en', <WelcomeScreen />);
    expect(html).toContain('data-testid="lang-menu"');
    expect(html).not.toMatch(/class="seg" role="group" aria-label="Language"/);
  });

  it('defaults to the browser language when nothing is saved', () => {
    const Show = () => <i>{usePrefs().prefs.lang}</i>;
    const nav = globalThis.navigator;
    const show = (languages: string[]) => {
      Object.defineProperty(globalThis, 'navigator', { value: { language: languages[0], languages }, configurable: true });
      try {
        return renderToString(
          <PrefsProvider>
            <Show />
          </PrefsProvider>,
        );
      } finally {
        Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });
      }
    };
    expect(show(['de-DE', 'en'])).toBe('<i>de</i>');
    expect(show(['fr-FR', 'zh-CN'])).toBe('<i>zh</i>');
    expect(show(['it-IT'])).toBe('<i>en</i>');
  });
});

const LANG_INFO_NAMES: Record<Lang, string> = { en: 'English', de: 'Deutsch', es: 'Español', ru: 'Русский', zh: '简体中文' };

// CLIENT §5: when the client cannot start, the error screen takes an RPC
// endpoint of the player's own (e.g. a paid one while the public endpoints limit this address).
describe('start-up error screen', () => {
  it.each(LANGS)('offers an own RPC endpoint (%s)', (lang) => {
    const port = new MockPort();
    (port as unknown as { set(p: object): void }).set({ boot: { kind: 'error', message: 'start-up failed: daily request limit reached' } });
    const html = render(lang, <BootScreen />, port);
    expect(html).toContain('data-testid="boot-rpc"');
    expect(html).toContain('data-testid="boot-rpc-input"');
    expect(html).toContain(esc(translate(lang, 'boot.rpc.add')));
    noPlaceholders(html);
  });
});

// Adding money takes two browser-wallet prompts (CLIENT §4.1 step 7): the prompt names the current one.
describe('wallet prompt', () => {
  it.each(LANGS)('names the step of adding money (%s)', (lang) => {
    const port = new MockPort();
    const set = (port as unknown as { set(p: object): void }).set.bind(port);
    set({ prompt: { kind: 'deposit', step: 'permit' } });
    const permit = render(lang, <WalletPrompt />, port);
    expect(permit).toContain(esc(translate(lang, 'prompt.deposit')));
    expect(permit).toContain(esc(translate(lang, 'prompt.deposit.permit')));
    set({ prompt: { kind: 'deposit', step: 'deposit' } });
    expect(render(lang, <WalletPrompt />, port)).toContain(esc(translate(lang, 'prompt.deposit.deposit')));
    set({ prompt: { kind: 'grant' } });
    expect(render(lang, <WalletPrompt />, port)).not.toContain('data-testid="prompt-step"');
  });
});

// CLIENT §4.4: seated players write in the table chat, watchers read it.
describe('table chat visibility', () => {
  const withChat = allFrames().filter((f) => f.snapshot.table.params.chat);
  it('the mock scenarios have a table with chat on', () => expect(withChat.length).toBeGreaterThan(0));
  // Watchers read the chat too; only seated players write (the TableChat
  // contract reverts NotSeated for anyone else).
  it('a seated player writes in the chat; a watcher reads it and is told to take a seat to write', () => {
    const port = new MockPort();
    const seated = withChat.find((f) => f.snapshot.mySeat !== null)!.snapshot;
    const watcher = { ...seated, mySeat: null };
    const mine = render('en', <SidePanel s={seated} />, port);
    expect(mine).toContain('data-testid="table-chat"');
    expect(mine).toContain('data-testid="table-chat-reaction-0"');
    expect(mine).toContain('data-testid="table-chat-input"');
    const watching = render('en', <SidePanel s={watcher} />, port);
    expect(watching).toContain('data-testid="table-chat"');
    const lines = (html: string) => html.match(/data-testid="table-chat-line"/g)?.length ?? 0;
    expect(lines(mine)).toBeGreaterThan(0);
    expect(lines(watching)).toBe(lines(mine));
    expect(watching).not.toContain('data-testid="table-chat-input"');
    expect(watching).not.toContain('data-testid="table-chat-reaction-0"');
    expect(watching).toContain('Take a seat to write.');
  });
});
