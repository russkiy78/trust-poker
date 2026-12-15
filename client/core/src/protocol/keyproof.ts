// SPDX-License-Identifier: MIT OR Apache-2.0
// Key proof (PROTOCOL §2.2): Schnorr proof of knowledge of `sk` with `pk = sk·G`, bound to a
// context (§1). Used for seat keys (`join`, seat domain), hand keys (`submitKey`) and prepared keys
// (`submitNextKey`): hand domain in strict hands, escrow domain in resilient hands.
import { hexToBytes, type Hex } from 'viem';
import { proveKey, verifyKey } from './bls/sigma';
import { R, type Point } from './constants';
import { fromChainPoint, toChainPoint, type ChainPoint } from './crypto';
import { cryptoRandom, scalarRng, type RandomSource } from './random';

/** `struct KeyProof { Point R; uint256 z; }` */
export interface ChainKeyProof {
  R: ChainPoint;
  z: bigint;
}

export function keyProof(ctx: Hex, sk: bigint, rng: RandomSource = cryptoRandom): ChainKeyProof {
  if (sk <= 0n || sk >= R) throw new Error('keyProof: sk must satisfy 0 < sk < r');
  const p = proveKey(hexToBytes(ctx), sk, scalarRng(rng));
  return { R: toChainPoint(p.R), z: p.z };
}

export function checkKeyProof(ctx: Hex, pk: Point, proof: ChainKeyProof): boolean {
  try {
    return verifyKey(hexToBytes(ctx), pk, { R: fromChainPoint(proof.R), z: proof.z });
  } catch {
    return false;
  }
}
