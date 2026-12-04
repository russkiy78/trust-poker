// SPDX-License-Identifier: UNLICENSED
// A table's own window shows only that table (CLIENT §4).
import { describe, expect, it } from 'vitest';
import { parseRoute } from './app/router';
import { staysInTableWindow, tableHash, tableWindowId } from './tableWindow';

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
});
