// SPDX-License-Identifier: MIT OR Apache-2.0
// Randomness for permutations, re-encryption randomness, proof nonces and blinding scalars
// (PROTOCOL.md §11: from a CSPRNG, never stored). Rejection sampling on bitlen(n) bits and
// Fisher-Yates from the top, so a seeded test source reproduces decks.
import { R } from './constants';

/** Source of uniformly random bytes. */
export interface RandomSource {
  bytes(n: number): Uint8Array;
}

/** Web Crypto CSPRNG (browser and Node ≥ 19). */
export const cryptoRandom: RandomSource = {
  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    // getRandomValues is limited to 65536 bytes per call.
    for (let off = 0; off < n; off += 65536) {
      globalThis.crypto.getRandomValues(out.subarray(off, Math.min(n, off + 65536)));
    }
    return out;
  },
};

export function bytesToBigInt(b: Uint8Array): bigint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v;
}

/** Uniform integer in [0, n) by rejection sampling on bitlen(n) bits (big-endian bytes). */
export function randomBelow(src: RandomSource, n: bigint): bigint {
  if (n <= 0n) throw new Error('randomBelow: n must be positive');
  const bits = n.toString(2).length;
  const nBytes = Math.ceil(bits / 8);
  const mask = (1n << BigInt(bits)) - 1n;
  for (;;) {
    const v = bytesToBigInt(src.bytes(nBytes)) & mask;
    if (v < n) return v;
  }
}

/** Uniform scalar in [1, r − 1]. */
export function randomScalar(src: RandomSource = cryptoRandom): bigint {
  return 1n + randomBelow(src, R - 1n);
}

/** A scalar generator for the provers (./bls), drawing from `src`. */
export function scalarRng(src: RandomSource = cryptoRandom): () => bigint {
  return () => randomScalar(src);
}

/** Uniform permutation of 0..n-1 (Fisher-Yates). */
export function randomPermutation(n: number, src: RandomSource = cryptoRandom): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Number(randomBelow(src, BigInt(i + 1)));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
