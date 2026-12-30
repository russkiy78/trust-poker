// SPDX-License-Identifier: MIT OR Apache-2.0
// Test money or real money (docs/CLIENT.md §1.1): config.json names up to two networks, and a window of
// the app plays on one of them from its start to its end. The window's address says which, in the
// query (`?money=real`, before the hash route), so a reload, a table opened from it and an invite
// link made in it stay on its network. The other network opens by loading the page again.
import { ConfigError, type AppConfig } from './config';

export type MoneyMode = 'test' | 'real';

const PARAM = 'money';

/** The network a page address names, or null: it names none. */
export function modeInSearch(search: string): MoneyMode | null {
  const v = new URLSearchParams(search).get(PARAM);
  return v === 'real' || v === 'test' ? v : null;
}

/**
 * The network a window starts on: the one its address names; without one, test money for a link to a
 * table or an invite (such a link names real money if it means it), else the player's last choice on
 * this device, else test money.
 */
export function startMode(x: { search: string; hash: string; remembered: unknown; hasReal: boolean }): MoneyMode {
  const named = modeInSearch(x.search);
  if (named) return named;
  if (/^#\/(join|table)\//.test(x.hash)) return 'test';
  return x.remembered === 'real' && x.hasReal ? 'real' : 'test';
}

/** The configuration of one network. Throws if config.json has no real-money network. */
export function configFor(app: AppConfig, mode: MoneyMode): AppConfig {
  if (mode === 'test') return app;
  if (!app.real) throw new ConfigError('this version of the app has no real-money network');
  return app.real;
}

/** `href` on the network `mode` with the hash route `hash`; every other part of the address stays. */
export function modeUrl(href: string, mode: MoneyMode, hash: string): string {
  const u = new URL(href);
  u.searchParams.set(PARAM, mode);
  u.hash = hash;
  return u.toString();
}

/** Writes the window's network into its address (no reload, no history entry). */
export function pinMode(mode: MoneyMode): void {
  if (typeof window === 'undefined' || modeInSearch(location.search) === mode) return;
  try {
    history.replaceState(history.state, '', modeUrl(location.href, mode, location.hash));
  } catch {
    // An address that cannot be rewritten: the window keeps its network, a reload uses the remembered one.
  }
}

let switching = false;

/** The page is being loaded again on the other network: the stay-online prompt must not hold it. */
export const isSwitchingMoney = (): boolean => switching;

/** Loads the page on the other network: a new start of the app, at `hash` ('' its first screen). */
export function openMode(mode: MoneyMode, hash = ''): void {
  switching = true;
  // A window opened for a table of this network is an ordinary window on the other one.
  window.name = '';
  location.assign(modeUrl(location.href, mode, hash));
}
