// SPDX-License-Identifier: MIT OR Apache-2.0
// BLS12-381 G1 for the protocol (docs/PROTOCOL.md §1, §2.6, §2.7) on @noble/curves 2.5.0 (MIT).
//
// Points are noble points internally. On the chain a point is the ABI struct
// `Point { xHi, xLo, yHi, yLo }`, whose encoding is the 128-byte EIP-2537 form (x ‖ y, 64-byte
// big-endian coordinates below p, identity = zero bytes).
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { pippenger } from '@noble/curves/abstract/curve.js';
import type { WeierstrassPoint, WeierstrassPointCons } from '@noble/curves/abstract/weierstrass.js';

/** A point of G1 (an immutable noble point). */
export type G1 = WeierstrassPoint<bigint>;

const Pt = bls12_381.G1.Point as unknown as WeierstrassPointCons<bigint>;

/** Order r of G1. */
export const R: bigint = Pt.Fn.ORDER;
/** Base field modulus p. */
export const FP: bigint = Pt.Fp.ORDER;
/** The generator G. */
export const G: G1 = Pt.BASE;
/** The identity O. */
export const O: G1 = Pt.ZERO;

/** The ABI form of a point (protocol §1). */
export interface AbiPoint {
  xHi: bigint;
  xLo: bigint;
  yHi: bigint;
  yLo: bigint;
}

const TWO256 = 1n << 256n;
const MASK256 = TWO256 - 1n;

export const modR = (v: bigint): bigint => {
  const m = v % R;
  return m < 0n ? m + R : m;
};

/** e·P with e reduced mod r (0 gives O). Constant-time ladder for secret scalars. */
export function mul(p: G1, e: bigint): G1 {
  const k = modR(e);
  return k === 0n ? O : p.multiply(k);
}

/** e·G. */
export function mulG(e: bigint): G1 {
  return mul(G, e);
}

/** Σ e_i·P_i (Pippenger; not constant-time in the scalars). */
export function msm(points: readonly G1[], scalars: readonly bigint[]): G1 {
  if (points.length !== scalars.length) throw new Error('msm: length mismatch');
  if (points.length === 0) return O;
  return pippenger(Pt, points as G1[], scalars.map(modR)) as G1;
}

export function eq(a: G1, b: G1): boolean {
  return a.equals(b);
}

export const add = (a: G1, b: G1): G1 => a.add(b);
export const sub = (a: G1, b: G1): G1 => a.subtract(b);
export const neg = (a: G1): G1 => a.negate();
export const isZero = (a: G1): boolean => a.is0();

/** Affine coordinates, (0, 0) for O. */
export function affine(p: G1): { x: bigint; y: bigint } {
  if (p.is0()) return { x: 0n, y: 0n };
  const a = p.toAffine();
  return { x: a.x, y: a.y };
}

export function toAbi(p: G1): AbiPoint {
  const { x, y } = affine(p);
  return { xHi: x >> 256n, xLo: x & MASK256, yHi: y >> 256n, yLo: y & MASK256 };
}

/**
 * ABI point -> G1, with the checks of protocol §2.7: canonical coordinates (< p), on the curve, in
 * G1. Throws otherwise. (0, 0) is the identity.
 */
export function fromAbi(a: AbiPoint): G1 {
  for (const w of [a.xHi, a.xLo, a.yHi, a.yLo]) if (w < 0n || w >= TWO256) throw new Error('point: word out of range');
  const x = (a.xHi << 256n) | a.xLo;
  const y = (a.yHi << 256n) | a.yLo;
  if (x === 0n && y === 0n) return O;
  if (x >= FP || y >= FP) throw new Error('point: non-canonical coordinate');
  const p = Pt.fromAffine({ x, y });
  p.assertValidity(); // on the curve and torsion-free
  return p;
}

/**
 * ABI point -> G1 without the subgroup check, for points this client made itself (a round's
 * deck-independent part moved between threads). Never for data from the chain.
 */
export function fromAbiTrusted(a: AbiPoint): G1 {
  const x = (a.xHi << 256n) | a.xLo;
  const y = (a.yHi << 256n) | a.yLo;
  return x === 0n && y === 0n ? O : Pt.fromAffine({ x, y });
}

/** The 128-byte EIP-2537 encoding. */
export function encode(p: G1): Uint8Array {
  const out = new Uint8Array(128);
  const { x, y } = affine(p);
  writeBig(out, 0, x, 64);
  writeBig(out, 64, y, 64);
  return out;
}

export function decode(b: Uint8Array): G1 {
  if (b.length !== 128) throw new Error('point: length');
  return fromAbi({
    xHi: readBig(b, 0, 32),
    xLo: readBig(b, 32, 32),
    yHi: readBig(b, 64, 32),
    yLo: readBig(b, 96, 32),
  });
}

/** 32-byte big-endian scalar. */
export function encodeScalar(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  writeBig(out, 0, v, 32);
  return out;
}

export function writeBig(out: Uint8Array, off: number, v: bigint, len: number): void {
  if (v < 0n || v >> BigInt(8 * len) !== 0n) throw new Error('value does not fit');
  for (let i = len - 1; i >= 0; i--) {
    out[off + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

export function readBig(b: Uint8Array, off: number, len: number): bigint {
  let v = 0n;
  for (let i = 0; i < len; i++) v = (v << 8n) | BigInt(b[off + i]!);
  return v;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Uniform scalar in [1, r) from the CSPRNG (64 bytes reduced, resampled on 0). */
export function randomScalar(): bigint {
  for (;;) {
    const b = new Uint8Array(64);
    globalThis.crypto.getRandomValues(b);
    const v = readBig(b, 0, 64) % R;
    if (v !== 0n) return v;
  }
}

/** RFC 9380 hash_to_curve, suite BLS12381G1_XMD:SHA-256_SSWU_RO_, with the given DST. */
export function hashToG1(msg: Uint8Array, dst: string): G1 {
  return bls12_381.G1.hashToCurve(msg, { DST: dst }) as unknown as G1;
}
