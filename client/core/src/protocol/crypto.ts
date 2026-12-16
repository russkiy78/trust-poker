// SPDX-License-Identifier: MIT OR Apache-2.0
// Group operations of the protocol on BLS12-381 G1 (@noble/curves 2.5.0, MIT; ./bls/group.ts), and
// the conversion between noble points and the chain's `Point { xHi, xLo, yHi, yLo }` struct.
//
// `Crypto` is the object the rest of the client takes its group operations from (dependency
// injection for tests). Scalars are reduced mod r; `mul`/`mulG` use noble's constant-time ladder,
// as the scalars are secret (keys, shares, randomness).
import * as g from './bls/group';
import { G, O, type Point } from './constants';

/** The ABI form of a point: the 128-byte EIP-2537 encoding as four words (PROTOCOL §1). */
export interface ChainPoint {
  xHi: bigint;
  xLo: bigint;
  yHi: bigint;
  yLo: bigint;
}

export interface Crypto {
  readonly G: Point;
  readonly O: Point;
  add(a: Point, b: Point): Point;
  sub(a: Point, b: Point): Point;
  neg(a: Point): Point;
  /** e·pt, e reduced mod r (0 gives O). */
  mul(pt: Point, e: bigint): Point;
  /** e·G. */
  mulG(e: bigint): Point;
  /** Σ e_i·P_i (public scalars only: not constant-time). */
  msm(points: readonly Point[], scalars: readonly bigint[]): Point;
  eq(a: Point, b: Point): boolean;
  isZero(a: Point): boolean;
}

const instance: Crypto = {
  G,
  O,
  add: g.add,
  sub: g.sub,
  neg: g.neg,
  mul: g.mul,
  mulG: g.mulG,
  msm: g.msm,
  eq: g.eq,
  isZero: g.isZero,
};

/** The group operations (synchronous, nothing to load); a promise for the callers' API. */
export function getCrypto(): Promise<Crypto> {
  return Promise.resolve(instance);
}

/** The same object, synchronously. */
export function crypto(): Crypto {
  return instance;
}

/** noble point → chain struct (identity = all zero). */
export function toChainPoint(p: Point): ChainPoint {
  return g.toAbi(p);
}

/**
 * Chain struct → point, with the checks of PROTOCOL §2.7: canonical coordinates, on the curve, in
 * G1 (all zero = identity). Throws `InvalidPointError` otherwise: data from an RPC endpoint is
 * untrusted, and a point outside G1 must never meet a secret scalar.
 */
export function fromChainPoint(c: ChainPoint): Point {
  try {
    return g.fromAbi(c);
  } catch (e) {
    throw new InvalidPointError((e as Error).message);
  }
}

export class InvalidPointError extends Error {}

/** The 128-byte encoding (EIP-2537) as a map key or for hashing. */
export function pointKey(p: Point): string {
  const { x, y } = g.affine(p);
  return `${x.toString(16)}:${y.toString(16)}`;
}

/** v mod r in [0, r). */
export const modR = g.modR;
