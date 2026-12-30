// SPDX-License-Identifier: MIT OR Apache-2.0
// Top bar: logo, navigation, network, balances, account, language.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { LANG_INFO, LANGS, useI18n, type Lang } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { Icon, type IconName } from '../kit/Icon';
import { Logo, Tip, useDismiss } from '../kit/kit';
import { AccountMenu } from './AccountMenu';
import { MoneySwitch } from './MoneySwitch';
import { NetworkBadge } from './NetworkBadge';
import { usePrefs } from '../prefs';
import { useApp } from './store';
import type { Route } from './router';

const NAV: { name: Route['name']; key: MsgKey; icon: IconName; href: string }[] = [
  { name: 'lobby', key: 'nav.lobby', icon: 'grid', href: '#/lobby' },
  { name: 'settings', key: 'nav.settings', icon: 'settings', href: '#/settings' },
  { name: 'help', key: 'nav.help', icon: 'help', href: '#/help' },
];

export { NetworkBadge } from './NetworkBadge';

/**
 * The language menu (top bar, welcome screen, Settings): each language under its own name, the
 * choice saved on this device (prefs.tsx). `full` shows the current language's name instead of its
 * code. Opening focuses the current language; arrows, Home and End move, Escape closes.
 */
export function LangMenu({ full }: { full?: boolean }) {
  const { prefs, set } = usePrefs();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useDismiss(open, ref, () => setOpen(false));
  useEffect(() => {
    if (open) ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [open]);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const moves: Partial<Record<string, number>> = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 };
    const to = moves[e.key];
    if (to !== undefined) {
      e.preventDefault();
      items[(to + items.length) % items.length]?.focus();
    } else if (e.key === 'Escape') btn.current?.focus();
    else if (e.key === 'Tab') setOpen(false);
  };
  const choose = (lang: Lang) => {
    set({ lang });
    setOpen(false);
    btn.current?.focus();
  };
  const name = LANG_INFO[prefs.lang].name;
  return (
    <div className="lang-menu" ref={ref}>
      <button
        ref={btn}
        type="button"
        className={`lang-menu__btn${full ? ' lang-menu__btn--full' : ''}`}
        title={t('top.language')}
        aria-label={`${t('top.language')}: ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-testid="lang-menu"
      >
        <Icon name="globe" size={16} />
        <span lang={prefs.lang}>{full ? name : prefs.lang.toUpperCase()}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="lang-menu__list" role="menu" aria-label={t('top.language')} onKeyDown={onKey} data-testid="lang-list">
          {LANGS.map((l) => (
            <button key={l} type="button" role="menuitemradio" aria-checked={l === prefs.lang} lang={l} onClick={() => choose(l)} data-testid={`lang-${l}`}>
              <span className="lang-menu__name">{LANG_INFO[l].name}</span>
              <span className="lang-menu__code">{l.toUpperCase()}</span>
              <Icon name="check" size={15} className="lang-menu__check" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function TopBar({ route }: { route: Route }) {
  const { t, fmt } = useI18n();
  const { state } = useApp();
  const a = state.account;
  const active = route.name === 'table' ? 'lobby' : route.name;
  // A phone hides it at a table, whose own header leads back to the lobby (CLIENT.md §6).
  return (
    <header className={`topbar${route.name === 'table' ? ' topbar--table' : ''}${state.network.real ? ' topbar--real' : ''}${a.wallet ? ' topbar--account' : ''}`}>
      <a className="brand" href="#/lobby">
        <Logo size={28} />
        <span>{t('app.name')}</span>
        <span className="badge badge--gold">{t('app.beta')}</span>
      </a>
      <nav className="topnav">
        {NAV.map((n) => (
          <a
            key={n.name}
            href={n.href}
            title={t(n.key)}
            className={`topnav__link${active === n.name ? ' topnav__link--on' : ''}`}
            aria-current={active === n.name ? 'page' : undefined}
          >
            <Icon name={n.icon} size={17} />
            <span className="topnav__label">{t(n.key)}</span>
          </a>
        ))}
      </nav>
      <div className="topbar__right">
        <MoneySwitch />
        <NetworkBadge />
        {a.wallet && (
          <>
            {/* Balances open the Wallet panel: the game balance and the wallet, in dollars. */}
            <Tip text={t('top.chips')}>
              <a className="balance" href="#/settings/wallet" data-testid="top-chips">
                <Icon name="coins" size={16} />
                <span className="num">{fmt.chips(a.chips)}</span>
              </a>
            </Tip>
            <Tip text={t('top.wallet')}>
              <a className="balance balance--wallet" href="#/settings/wallet" data-testid="top-wallet">
                <Icon name="wallet" size={16} />
                <span className="num">{fmt.chips(a.money)}</span>
              </a>
            </Tip>
            <AccountMenu />
          </>
        )}
        <LangMenu />
      </div>
    </header>
  );
}

/** A page of the app: it takes the whole window like every other page (CLIENT.md §6, fluid layout). */
export function Page({ title, subtitle, actions, children }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <main className="page">
      <div className="page__head">
        <div>
          <h1>{title}</h1>
          {subtitle && <p className="page__sub">{subtitle}</p>}
        </div>
        {actions && <div className="row">{actions}</div>}
      </div>
      {children}
    </main>
  );
}
