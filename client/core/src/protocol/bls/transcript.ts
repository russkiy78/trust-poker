// SPDX-License-Identifier: MIT OR Apache-2.0
// Fiat–Shamir transcript (docs/PROTOCOL.md §2.1), byte for byte as contracts/src/verifiers:
//   st = keccak256(tag ‖ statement); absorb: st = keccak256(st ‖ msg);
//   Ch(st, k) = (keccak256(st ‖ uint8(2k)) ‖ keccak256(st ‖ uint8(2k+1))) mod r.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { R, concatBytes, readBig } from './group';

const te = new TextEncoder();

/** tag(s) = keccak256(ASCII s). */
export function tag(s: string): Uint8Array {
  return keccak_256(te.encode(s));
}

export const TAG_KEY = tag('TrustPoker/v2/key');
export const TAG_SHARES = tag('TrustPoker/v3/shares');
export const TAG_SHUFFLE = tag('TrustPoker/v3/shuffle');
export const TAG_REENCRYPT = tag('TrustPoker/v3/reencrypt');
export const TAG_BLIND = tag('TrustPoker/v3/blind');
export const TAG_COMPLAINT = tag('TrustPoker/v2/complaint');
export const TAG_ESCROW_PAD = tag('TrustPoker/v2/escrow-pad');

export function keccak(...parts: Uint8Array[]): Uint8Array {
  return keccak_256(concatBytes(...parts));
}

/** Ch(st, k), 0 ≤ k < 128. */
export function challenge(st: Uint8Array, k: number): bigint {
  if (!Number.isInteger(k) || k < 0 || k >= 128) throw new Error('challenge label');
  const hi = keccak(st, Uint8Array.of(2 * k));
  const lo = keccak(st, Uint8Array.of(2 * k + 1));
  return ((readBig(hi, 0, 32) << 256n) | readBig(lo, 0, 32)) % R;
}

export class Transcript {
  st: Uint8Array;

  /** st = keccak256(parts…), the tag first. */
  constructor(...parts: Uint8Array[]) {
    this.st = keccak(...parts);
  }

  absorb(...parts: Uint8Array[]): void {
    this.st = keccak(this.st, ...parts);
  }

  challenge(k: number): bigint {
    return challenge(this.st, k);
  }
}
