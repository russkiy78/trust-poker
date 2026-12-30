// SPDX-License-Identifier: MIT OR Apache-2.0
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { I18nProvider, localeOf, useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import type { ClientPort, DepositStep, PromptKind, StartupRpcResult, Toast } from '../../port/port';
import { Icon } from '../kit/Icon';
import { Logo } from '../kit/kit';
import { usePrefs } from '../prefs';
import { isSwitchingMoney } from '../../config/moneyMode';
import { networkVars } from '../../model/costs';
import { isRpcUrl } from '../../model/rpcUrl';
import { ArticleScreen } from '../screens/ArticleScreen';
import { HelpScreen } from '../screens/HelpScreen';
import { LobbyScreen } from '../screens/LobbyScreen';
import { SetupWizard, useSetupProgress } from '../screens/SetupWizard';
import { SettingsScreen } from '../screens/SettingsScreen';
import { TableScreen } from '../screens/TableScreen';
import { WelcomeScreen } from '../screens/WelcomeScreen';
import { syncDesktopCloseGuard } from '../../wallet/desktop';
import { isClosingByApp, openTable, showInMainWindow, staysInTableWindow, tableHash, tableWindowId } from '../tableWindow';
import { DevSwitcher } from './DevSwitcher';
import { MoneySwitch } from './MoneySwitch';
import { navigate, useRoute, type Route } from './router';
import { TopBar } from './Shell';
import { AppProvider, useApp } from './store';

export interface AppOptions {
  /** Show the mock scenario switcher. */
  dev: boolean;
  /** Screenshot mode: no dev tools, frozen clock. */
  shot: boolean;
  /** Mock scenarios instead of the chain. */
  mock?: boolean;
}

/** `errorsOnly`: the connection wizard reports each step's outcome itself; only errors pop up. */
function Toasts({ errorsOnly }: { errorsOnly?: boolean }) {
  const { t, fmt } = useI18n();
  // A bigint var is a chip amount (cents): shown in dollars in the current language.
  const vars = (v: Toast['vars']) => v && Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'bigint' ? fmt.chips(x) : x]));
  const { state, port } = useApp();
  return (
    <div className="toasts" aria-live="polite">
      {state.toasts.filter((x) => !errorsOnly || x.kind === 'error').map((x) => (
        <div key={x.id} className={`toast toast--${x.kind}`} data-testid={`toast-${x.kind}`}>
          <Icon name={x.kind === 'error' ? 'alert' : x.kind === 'success' ? 'check' : 'info'} size={16} />
          <span>{t(x.key, vars(x.vars))}</span>
          <button className="btn btn--ghost btn--sm btn--icon" onClick={() => port.commands.dismissToast(x.id)} aria-label={t('common.close')}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

const PROMPT_KEY: Record<PromptKind, MsgKey> = {
  connect: 'prompt.connect',
  network: 'prompt.network',
  name: 'prompt.name',
  master: 'prompt.master',
  grant: 'prompt.grant',
  gas: 'prompt.gas',
  deposit: 'prompt.deposit',
  withdraw: 'prompt.withdraw',
  operator: 'prompt.operator',
  revoke: 'prompt.revoke',
  'owner-tx': 'prompt.ownerTx',
  chat: 'prompt.chat',
};
const DEPOSIT_STEP_KEY: Record<DepositStep, MsgKey> = { permit: 'prompt.deposit.permit', approve: 'prompt.deposit.approve', deposit: 'prompt.deposit.deposit' };

/** "Confirm in your wallet" while a browser-wallet prompt is open; adding money names its step. */
export function WalletPrompt() {
  const { t } = useI18n();
  const { state } = useApp();
  if (!state.prompt) return null;
  return (
    <div className="dialog-backdrop" role="alertdialog" aria-live="assertive">
      <div className="dialog dialog--narrow">
        <div className="dialog__head">
          <div>
            <h2>{t('prompt.title')}</h2>
            <p>{t(PROMPT_KEY[state.prompt.kind])}</p>
            {state.prompt.step && <p data-testid="prompt-step">{t(DEPOSIT_STEP_KEY[state.prompt.step])}</p>}
          </div>
        </div>
        <div className="dialog__body row">
          <span className="spinner" style={{ color: 'var(--gold)' }} />
          <span className="dim">{t('prompt.waiting')}</span>
        </div>
      </div>
    </div>
  );
}

/** `tableWindow`: this window was opened for the routed table (it shows that table only). */
function Screen({ route, tableWindow }: { route: Route; tableWindow: boolean }) {
  switch (route.name) {
    case 'welcome':
      return <WelcomeScreen />;
    case 'setup':
      return <SetupWizard route={route} />;
    case 'lobby':
      return <LobbyScreen create={route.create} />;
    case 'join':
      return <LobbyScreen create={false} invite={route} />;
    case 'table':
      return <TableScreen tableId={route.tableId} frame={route.frame} windowed={tableWindow} {...(route.seat !== undefined ? { seat: route.seat } : {})} />;
    case 'settings':
      return <SettingsScreen section={route.section} />;
    case 'help':
      return route.article ? <ArticleScreen /> : <HelpScreen />;
    case 'home':
      return null;
  }
}

/**
 * Start-up screen; on an error it also takes an RPC endpoint of the player's own (CLIENT §5:
 * e.g. a paid one when the public endpoints limit this address), checks it and reloads.
 */
export function BootScreen() {
  const { t } = useI18n();
  const { state } = useApp();
  const b = state.boot;
  return (
    <div className="boot">
      <Logo size={48} />
      {b.kind === 'loading' ? (
        <>
          <span className="spinner" style={{ color: 'var(--gold)', width: 22, height: 22 }} />
          <p className="dim">{t('boot.loading')}</p>
        </>
      ) : (
        b.kind === 'error' && (
          <div className="boot__error" role="alert">
            <h2>{t('boot.error')}</h2>
            <p className="mono">{b.message}</p>
            <p className="dim">{t('boot.error.text')}</p>
            <button className="btn" onClick={() => location.reload()}>
              <Icon name="refresh" size={16} />
              {t('common.retry')}
            </button>
            <OwnRpcForm />
            {/* The other network may work while this one does not. */}
            <MoneySwitch />
          </div>
        )
      )}
    </div>
  );
}

function OwnRpcForm() {
  const { t } = useI18n();
  const { port } = useApp();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<StartupRpcResult | null>(null);
  const submit = async () => {
    setBusy(true);
    const r = await port.commands.addStartupRpc(url).catch((): StartupRpcResult => 'unreachable');
    setResult(r);
    setBusy(false);
    if (r === 'ok') location.reload();
  };
  return (
    <form
      className="boot__rpc"
      data-testid="boot-rpc"
      onSubmit={(e) => {
        e.preventDefault();
        if (isRpcUrl(url) && !busy) void submit();
      }}
    >
      <b>{t('boot.rpc.title')}</b>
      <p className="dim">{t('boot.rpc.text')}</p>
      <div className="row">
        <input
          className={`input mono${result && result !== 'ok' ? ' input--invalid' : ''}`}
          placeholder={t('set.rpc.placeholder')}
          value={url}
          aria-label={t('boot.rpc.title')}
          onChange={(e) => {
            setUrl(e.target.value);
            setResult(null);
          }}
          data-testid="boot-rpc-input"
        />
        <button className="btn btn--primary" disabled={!isRpcUrl(url) || busy} data-testid="boot-rpc-add">
          {busy ? <span className="spinner" /> : <Icon name="plus" size={16} />}
          {t('boot.rpc.add')}
        </button>
      </div>
      {result && result !== 'ok' && (
        <p className="field__error" role="alert">
          {t(result === 'invalid' ? 'boot.rpc.invalid' : result === 'wrongChain' ? 'boot.rpc.wrongChain' : 'boot.rpc.unreachable')}
        </p>
      )}
    </form>
  );
}

function Routed({ opts }: { opts: AppOptions }) {
  const route = useRoute();
  const { state } = useApp();
  const { t } = useI18n();
  const connected = state.setup.wallet !== 'none';
  const setupComplete = useSetupProgress().complete;
  // A table's own window (web only; the desktop shell has one window) shows that table without the
  // app's menu (CLIENT §4): other pages open in the main window, another table in its own window.
  const tableWin = useMemo(() => (state.shell === 'web' ? tableWindowId() : null), [state.shell]);
  useEffect(() => {
    if (tableWin === null || state.boot.kind !== 'ready' || staysInTableWindow(route, tableWin)) return;
    if (route.name === 'table') openTable(route.tableId, { desktop: false, ...(route.seat !== undefined ? { seat: route.seat } : {}) });
    else if (route.name !== 'home') showInMainWindow(location.hash);
    location.replace(tableHash(tableWin));
  }, [route, tableWin, state.boot.kind]);
  // Home: the lobby once set up; otherwise the connection wizard resumes (CLIENT §4.1).
  useEffect(() => {
    if (route.name === 'home' && state.boot.kind === 'ready' && tableWin === null) navigate(!connected ? '#/welcome' : setupComplete ? '#/lobby' : '#/setup');
  }, [route.name, connected, setupComplete, state.boot.kind, tableWin]);
  // Stay online until the hand ends (CLIENT §4): ask before the window closes mid-hand.
  useEffect(() => {
    if (!state.stayOnline || opts.shot) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      // A table window closing itself after the player left, or the switch to the other money: nothing
      // of this window is needed.
      if (isClosingByApp() || isSwitchingMoney()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [state.stayOnline, opts.shot]);
  // The desktop shell fires no beforeunload on close: it asks in a native dialog (no-op on the web).
  useEffect(() => {
    if (opts.shot) return;
    void syncDesktopCloseGuard(state.stayOnline, { message: `${t('stay.title')}. ${t('stay.text')}`, closeLabel: t('stay.closeAnyway'), stayLabel: t('stay.keepOpen') });
  }, [state.stayOnline, opts.shot, t]);
  if (state.boot.kind !== 'ready') return <BootScreen />;
  const bare = route.name === 'welcome' || route.name === 'home' || tableWin !== null;
  const ownTable = tableWin !== null && route.name === 'table' && route.tableId === tableWin;
  // A route the table window hands on (effect above) is not rendered here even for a moment.
  const shown = tableWin === null || staysInTableWindow(route, tableWin);
  return (
    <>
      {!bare && <TopBar route={route} />}
      {shown && <Screen route={route} tableWindow={ownTable} />}
      <WalletPrompt />
      <Toasts errorsOnly={route.name === 'setup'} />
      {opts.dev && !opts.shot && <DevSwitcher route={route} />}
    </>
  );
}

export function App({ port, opts }: { port: ClientPort; opts: AppOptions }) {
  const { prefs } = usePrefs();
  // Every text may name the network and its tokens and quote fees at the current price
  // (model/costs.ts). The key changes only when those values do, not on every state update.
  const varsKey = useSyncExternalStore(port.subscribe, () => {
    const s = port.getState();
    const n = s.network;
    return [n.real, n.name, n.gas.symbol, n.gas.decimals, n.money.symbol, n.money.sharesNativeBalance, n.gasPrice, n.gasUsd, s.setup.sessionGasTarget].join('|');
  });
  const defaults = useMemo(() => {
    const s = port.getState();
    return networkVars(s.network, s.setup.sessionGasTarget, localeOf(prefs.lang));
  }, [varsKey, prefs.lang, port]);
  const real = useSyncExternalStore(port.subscribe, () => port.getState().network.real);
  // How far back the lobby looks for empty tables follows the player's "hide empty" age (CLIENT §4).
  useEffect(() => port.commands.setEmptyTablesAge(prefs.hideEmptyHours * 3600), [prefs.hideEmptyHours, port]);
  useEffect(() => {
    document.documentElement.lang = prefs.lang;
    document.documentElement.dataset.deck = prefs.fourColor ? 'four' : 'two';
    if (opts.shot) document.documentElement.dataset.shot = '';
  }, [prefs.lang, prefs.fourColor, opts.shot]);
  return (
    <I18nProvider lang={prefs.lang} showBB={prefs.showBB} defaults={defaults} real={real}>
      <AppProvider port={port}>
        <Routed opts={opts} />
      </AppProvider>
    </I18nProvider>
  );
}
