// SPDX-License-Identifier: MIT OR Apache-2.0
// Tables open in their own browser window or tab (for multi-tabling): window name
// `tp-table-<id>` (`tp-table-real-<id>` on the network with real money: the two number their tables
// independently), reused and focused when already open. The table window leads its table's
// protocol (live/locks.ts); this window keeps running and takes over if that one closes. The
// desktop shell has a single window: tables switch in-app there. So does a touch device (phone,
// tablet): its browser freezes a tab in the background, and a table there would miss its deadlines.
// A blocked pop-up also falls back to in-app navigation.
//
// A table window shows only its table, without the app's menu (CLIENT §4: browsing
// the app inside a table window broke it): any other page opens in the main window, and after the
// player has left the table the window closes itself.
import { modeInSearch } from '../config/moneyMode';
import { tableWindowId, tableWindowName } from '../model/windowName';
import type { Route } from './app/router';
import { TOUCH, matches } from './kit/media';

export { tableWindowId };

const opened = new Map<string, Window>();
/** This window plays for real money: its address says so (config/moneyMode.ts). */
const inReal = (): boolean => modeInSearch(location.search) === 'real';
/** Name of the main window when a table window has to open one (the one that opened it is gone). */
const mainWindowName = (): string => (inReal() ? 'tp-main-real' : 'tp-main');

export function tableHash(tableId: bigint, seat?: number): string {
  return `#/table/${tableId}${seat !== undefined ? `?seat=${seat}` : ''}`;
}

/**
 * What a table window shows itself: its own table, and the connection wizard, which leads back to
 * it (taking a seat before the setup is finished). Everything else belongs to the main window.
 */
export function staysInTableWindow(route: Route, tableId: bigint): boolean {
  return (route.name === 'table' && route.tableId === tableId) || route.name === 'setup';
}

/**
 * Opens (or focuses) the table's window; in the desktop shell, on a touch device (`touch`, default:
 * the window's own pointer) or without pop-ups, navigates here.
 */
export function openTable(tableId: bigint, opts: { seat?: number; desktop: boolean; touch?: boolean }): void {
  const hash = tableHash(tableId, opts.seat);
  const name = tableWindowName(tableId, typeof window !== 'undefined' && inReal());
  if (opts.desktop || (opts.touch ?? matches(TOUCH)) || typeof window === 'undefined' || window.name === name) {
    location.hash = hash;
    return;
  }
  const known = opened.get(name);
  if (known && !known.closed) {
    if (opts.seat !== undefined) known.location.hash = hash;
    known.focus();
    return;
  }
  const w = window.open(location.href.split('#')[0] + hash, name);
  if (!w) {
    location.hash = hash;
    return;
  }
  opened.set(name, w);
  w.focus();
}

/**
 * Shows `hash` in the player's main app window: the window that opened this table window if it is
 * still open on the app and on this window's network, otherwise a window of its own (reused on later
 * calls).
 */
export function showInMainWindow(hash: string): void {
  try {
    const main = window.opener as Window | null;
    if (main && !main.closed && main.location.origin === location.origin && (modeInSearch(main.location.search) === 'real') === inReal() && tableWindowId(main.name) === null) {
      main.location.hash = hash;
      main.focus();
      return;
    }
  } catch {
    // The opener navigated to another site: it is not ours to drive.
  }
  window.open(location.href.split('#')[0] + hash, mainWindowName())?.focus();
}

let closingByApp = false;

/** The app is closing this window itself: the stay-online prompt must not hold it. */
export const isClosingByApp = (): boolean => closingByApp;

/**
 * Closes this table window (after the player left the table). Browsers let a script close only a
 * window a script opened, which is how table windows are made; resolves false if it stayed open.
 */
export async function closeTableWindow(): Promise<boolean> {
  closingByApp = true;
  window.close();
  await new Promise((r) => setTimeout(r, 300));
  if (window.closed) return true;
  closingByApp = false;
  return false;
}
