// SPDX-License-Identifier: MIT OR Apache-2.0
// Chips and dollars (docs/PROTOCOL.md §3.1): the core counts chips; `TokenBank` sells one chip for
// 0.01 of the network's dollar token, so a chip amount is a cent amount. The token's decimals come
// from the network profile (USDC and USDT0: 6, so one chip is 10^4 units).

/** Token units per chip: `TokenBank.UNIT` = 10^(decimals - 2). */
export const chipUnit = (decimals: number): bigint => {
  if (!Number.isInteger(decimals) || decimals < 2) throw new Error(`a token with ${decimals} decimals cannot express a cent`);
  return 10n ** BigInt(decimals - 2);
};

/** Chips → token units (the amount a deposit pulls). */
export const chipsToUnits = (chips: bigint, decimals: number): bigint => chips * chipUnit(decimals);

/** Token units → whole chips, rounded down. */
export const unitsToChips = (units: bigint, decimals: number): bigint => units / chipUnit(decimals);

/**
 * A dollar amount typed by a person → chips (cents), or null when it is not a non-negative amount
 * with at most two decimals. A comma is a decimal comma ("12,50"), except as a thousands separator
 * next to a decimal point ("1,250.00") or before groups of exactly three digits ("1,250").
 */
export function parseDollars(text: string): bigint | null {
  let t = text.replace(/[\s$  ]/g, '');
  t = t.includes('.') || /^\d{1,3}(,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
  const m = /^(\d*)(?:\.(\d{0,2}))?$/.exec(t);
  if (!m || (m[1] === '' && (m[2] ?? '') === '')) return null;
  return BigInt(m[1] || '0') * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
}

/** Chips (cents) → a plain dollar string for an input field: 1250 → "12.50", 1200 → "12". */
export function dollarsInput(chips: bigint): string {
  const neg = chips < 0n;
  const v = neg ? -chips : chips;
  const cents = v % 100n;
  const s = cents === 0n ? (v / 100n).toString() : `${v / 100n}.${cents.toString().padStart(2, '0')}`;
  return neg ? `-${s}` : s;
}
