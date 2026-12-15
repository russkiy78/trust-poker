// SPDX-License-Identifier: MIT OR Apache-2.0
// A table's own window shows only that table (CLIENT §4).
import { describe, expect, it, vi } from 'vitest';
import { parseRoute } from './app/router';
import { TOUCH } from './kit/media';
import { openTable, staysInTableWindow, tableHash, tableWindowId } from './tableWindow';

describe('table windows', () => {
  it('knows its table from the window name; a main window has none', () => {
    expect(tableWindowId('tp-table-12')).toBe(12n);
    expect(tableWindowId('')).toBeNull();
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
    vi.stubGlobal('location', { hash: '#/lobby', href: 'https://beta.test/#/lobby' });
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
});
