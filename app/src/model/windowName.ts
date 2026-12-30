// SPDX-License-Identifier: MIT OR Apache-2.0
// Names of the browser windows that show one table (ui/tableWindow.ts, CLIENT §4): `tp-table-<id>`, and
// `tp-table-real-<id>` on the network with real money, since the two networks number their tables
// independently.

export const tableWindowName = (tableId: bigint, real: boolean): string => `tp-table-${real ? 'real-' : ''}${tableId}`;

/** The table a window was opened for (its name), or null (a main window). */
export function tableWindowId(name: string = typeof window !== 'undefined' ? window.name : ''): bigint | null {
  const m = /^tp-table-(?:real-)?(\d+)$/.exec(name);
  return m ? BigInt(m[1]!) : null;
}
