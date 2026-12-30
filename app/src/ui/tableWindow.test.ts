// SPDX-License-Identifier: MIT OR Apache-2.0
// A table's own window shows only that table (CLIENT §4).
import { describe, expect, it, vi } from 'vitest';
import { parseRoute } from './app/router';
import { TOUCH } from './kit/media';
import { openTable, showInMainWindow, staysInTableWindow, tableHash, tableWindowId } from './tableWindow';

describe('table windows', () => {
  it('knows its table from the window name; a main window has none', () => {
    expect(tableWindowId('tp-table-12')).toBe(12n);
    expect(tableWindowId('tp-table-real-12')).toBe(12n);
    expect(tableWindowId('')).toBeNull();
    expect(tableWindowId('tp-main-real')).toBeNull();
    expect(tableWindowId('tp-table-test-3')).toBeNull();
    expect(tableWindowId('tp-main')).toBeNull();
    expect(tableWindowId('tp-table-')).toBeNull();
    expect(tableWindowId('xtp-table-3')).toBeNull();
  });

  it('keeps its own table and the connection wizard; every other page goes to the main window', () => {
    const stays = (hash: string) => staysInTableWindow(parseRoute(hash), 12n);
    expect(stays(tableHash(12n))).toBe(true);
    expect(stays(tableHash(12n, 3))).toBe(true);
    expect(stays('#/setup?ret=%23%2Ftable%2F12%3Fseat%3D3')).toBe(true);
    for (const h of ['#/lobby', '#/settings/wallet', '#/help', '#/welcome', '#/', tableHash(13n), `#/join/12/0x${'ab'.repeat(32)}`]) expect(stays(h)).toBe(false);
  });

  // A phone's browser freezes a tab in the background: a table there would miss its deadlines.
  it('opens a table in this window on a touch device, in a window of its own elsewhere', () => {
    const open = vi.fn(() => ({ closed: false, focus() {} }));
    vi.stubGlobal('window', { name: '', open, matchMedia: (q: string) => ({ matches: q === TOUCH }) });
    vi.stubGlobal('location', { hash: '#/lobby', search: '', href: 'https://beta.test/#/lobby' });
    try {
      openTable(5n, { desktop: false });
      expect(open).not.toHaveBeenCalled();
      expect(location.hash).toBe('#/table/5');
      openTable(6n, { desktop: false, touch: false });
      expect(open).toHaveBeenCalledWith('https://beta.test/#/table/6', 'tp-table-6');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Test and real money number their tables independently (CLIENT §1.1): table 6 of one must never
  // take over the window of table 6 of the other.
  it('a table of real money opens in a window of its own name, on the same network', () => {
    const open = vi.fn(() => ({ closed: false, focus() {} }));
    vi.stubGlobal('window', { name: '', open, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('location', { hash: '#/lobby', search: '?money=real', href: 'https://beta.test/?money=real#/lobby' });
    try {
      openTable(6n, { desktop: false });
      expect(open).toHaveBeenCalledWith('https://beta.test/?money=real#/table/6', 'tp-table-real-6');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("another page opens in the main window only if that one is on the table's network", () => {
    const main = { closed: false, name: '', location: { origin: 'https://beta.test', search: '?money=real', hash: '#/lobby' }, focus: vi.fn() };
    const open = vi.fn(() => ({ focus() {} }));
    vi.stubGlobal('window', { name: 'tp-table-real-6', opener: main, open });
    vi.stubGlobal('location', { origin: 'https://beta.test', search: '?money=real', href: 'https://beta.test/?money=real#/table/6' });
    try {
      showInMainWindow('#/settings/wallet');
      expect(main.location.hash).toBe('#/settings/wallet');
      expect(open).not.toHaveBeenCalled();
      // The main window has switched to test money since.
      main.location = { origin: 'https://beta.test', search: '?money=test', hash: '#/lobby' };
      showInMainWindow('#/help');
      expect(main.location.hash).toBe('#/lobby');
      expect(open).toHaveBeenCalledWith('https://beta.test/?money=real#/help', 'tp-main-real');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
