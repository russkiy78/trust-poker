// SPDX-License-Identifier: MIT OR Apache-2.0
import { cardText, isCardId, type ChainPoint } from '@trust-poker/core';

export const shortAddr = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

export const card = (id: number): string => (isCardId(id) ? cardText(id) : '··');

export const chips = (v: bigint): string => v.toLocaleString('en-US');

/** JSON with bigints as decimal strings (raw-state dump). */
export function toJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
}

/** A duration: milliseconds below one second, else seconds. */
export function duration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** A point of the chain's 4-word form (PROTOCOL §1) as shortened affine coordinates. */
export function pointText(p: ChainPoint): string {
  if (p.xHi === 0n && p.xLo === 0n && p.yHi === 0n && p.yLo === 0n) return 'O (identity)';
  const hex = (hi: bigint, lo: bigint) => `0x${((hi << 256n) | lo).toString(16).slice(0, 10)}…`;
  return `(${hex(p.xHi, p.xLo)}, ${hex(p.yHi, p.yLo)})`;
}
