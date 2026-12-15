// SPDX-License-Identifier: MIT OR Apache-2.0
// A new deck after a community failure (PROTOCOL §2.5, §2.8, §9), in the chain's struct form:
// the holder's hole re-encryption (§9.2 step 1), the targets and differences of the exclusion,
// the blinded differences of step 1 and the openings of step 2 (§9.3). The Σ-provers and verifiers
// are in ./bls/sigma.ts.
//
// Layouts (as contracts/src/core/RedealLib.sol):
//   - targets: the holders' re-encrypted hole cards in holder roster order (target 2j = hole card i
//     of the j-th holder, 2j + 1 = hole card i + n), then (O, M_b) for every card on the board, in
//     board order (M_b = cardId·G: deck_0 card k is (O, k·G));
//   - pairs of a pass: candidate-major, entry (k − passStart)·targets + t; a submission for
//     candidates [k_1, …, k_q] lists its pairs in the same order (entry j·targets + t).
import { MAX_SHARE_CARDS, blindDifferences, difference, proveShares, reencryptHoles, verifyBlind, verifyReencrypt, verifyShares, type ReencryptStatementT } from './bls/sigma';
import { O, R, type Point } from './constants';
import { fromChainPoint, toChainPoint, type ChainPoint, type Crypto } from './crypto';
import type { Ciphertext } from './deck';
import { cryptoRandom, scalarRng, type RandomSource } from './random';
import type { ChainDleqProof } from './shares';

/** Most pairs of one blinding or opening proof (§2.3, §2.8: challenge numbers stop at 127). */
export const MAX_EXCLUSION_PAIRS = MAX_SHARE_CARDS;

/** `struct ReencProof { Point T0; Point[2] T1; Point[2] T2; uint256 z; uint256[2] zr; }` (§2.5). */
export interface ChainReencProof {
  T0: ChainPoint;
  T1: readonly [ChainPoint, ChainPoint];
  T2: readonly [ChainPoint, ChainPoint];
  z: bigint;
  zr: readonly [bigint, bigint];
}

/** `struct BlindProof { Point[] U1; Point[] U2; uint256[] z; }` (§2.8). */
export interface ChainBlindProof {
  U1: readonly ChainPoint[];
  U2: readonly ChainPoint[];
  z: readonly bigint[];
}

/**
 * A hole card of the first deck as the core holds it (`card()`): the ciphertext and `acc`, the sum
 * of the other participants' shares from `DealHole` (§6.4).
 */
export interface HoleCardState extends Ciphertext {
  acc: Point;
}

// ------------------------------------------------------------------ §2.5, §9.2 hole re-encryption

/** The statement of §2.5 for the seat's key `pk`, the new deck's key `J` and its hole cards. */
function reencStatement(pk: Point, J: Point, holes: readonly [HoleCardState, HoleCardState], H1: readonly Point[], H2: readonly Point[]): ReencryptStatementT {
  return {
    pk,
    J,
    c1_1: holes[0].c1,
    R_1: holes[0].c2.subtract(holes[0].acc),
    H1_1: H1[0]!,
    H2_1: H2[0]!,
    c1_2: holes[1].c1,
    R_2: holes[1].c2.subtract(holes[1].acc),
    H1_2: H1[1]!,
    H2_2: H2[1]!,
  };
}

/**
 * The holder's two hole cards (deck indices i and i + n, in that order) re-encrypted under the new
 * deck's key `J` with fresh `ρ_1`, `ρ_2`, and the proof of §2.5. `sk` is SECRET; `J` must be the sum
 * of the holders' keys, the seat's own included (the caller checks it: under a key someone else
 * knows, the new ciphertexts would show the cards).
 */
export function reencryptHoleCards(
  c: Crypto,
  sk: bigint,
  holes: readonly [HoleCardState, HoleCardState],
  J: Point,
  rng: RandomSource = cryptoRandom,
): { holeH1: [ChainPoint, ChainPoint]; holeH2: [ChainPoint, ChainPoint]; proof: ChainReencProof } {
  if (sk <= 0n || sk >= R) throw new Error('reencryptHoleCards: sk must satisfy 0 < sk < r');
  if (c.isZero(J)) throw new Error('reencryptHoleCards: J is the identity');
  const { H, proof } = reencryptHoles(sk, [holes[0], holes[1]], [holes[0].acc, holes[1].acc], J, scalarRng(rng));
  return {
    holeH1: [toChainPoint(H[0].c1), toChainPoint(H[1].c1)],
    holeH2: [toChainPoint(H[0].c2), toChainPoint(H[1].c2)],
    proof: {
      T0: toChainPoint(proof.T0),
      T1: [toChainPoint(proof.T1_1), toChainPoint(proof.T1_2)],
      T2: [toChainPoint(proof.T2_1), toChainPoint(proof.T2_2)],
      z: proof.z,
      zr: [proof.z_1, proof.z_2],
    },
  };
}

/** The verifier's check of a hole re-encryption (tests, self-checks). */
export function checkReencryption(
  pk: Point,
  J: Point,
  holes: readonly [HoleCardState, HoleCardState],
  holeH1: readonly ChainPoint[],
  holeH2: readonly ChainPoint[],
  proof: ChainReencProof,
): boolean {
  try {
    const H1 = holeH1.map(fromChainPoint);
    const H2 = holeH2.map(fromChainPoint);
    if (H1.length !== 2 || H2.length !== 2) return false;
    return verifyReencrypt(reencStatement(pk, J, holes, H1, H2), {
      T0: fromChainPoint(proof.T0),
      T1_1: fromChainPoint(proof.T1[0]),
      T2_1: fromChainPoint(proof.T2[0]),
      T1_2: fromChainPoint(proof.T1[1]),
      T2_2: fromChainPoint(proof.T2[1]),
      z: proof.z,
      z_1: proof.zr[0],
      z_2: proof.zr[1],
    });
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ §9.3 exclusion

/**
 * The targets of the exclusion (§9.3): the holders' re-encrypted hole cards (`holeH1`, `holeH2` of
 * `redealView`, two per holder in holder roster order), then `(O, M_b)` for every card on `board`
 * (card ids, 0 = empty position), in board order.
 */
export function exclusionTargets(c: Crypto, holeH1: readonly Point[], holeH2: readonly Point[], board: readonly number[]): Ciphertext[] {
  if (holeH1.length !== holeH2.length) throw new Error('exclusionTargets: holeH1 and holeH2 differ in length');
  const out: Ciphertext[] = holeH1.map((c1, k) => ({ c1, c2: holeH2[k]! }));
  for (const id of board) if (id !== 0) out.push({ c1: O, c2: c.mulG(BigInt(id)) });
  return out;
}

/** Entry of pair (candidate `k`, target `t`) in the arrays of a pass (§9.3, `RedealView`). */
export function pairIndex(k: number, t: number, passStart: number, targets: number): number {
  return (k - passStart) * targets + t;
}

/** `Δ = Y_k − T_t` (both components) for every target of every candidate, candidate-major. */
export function exclusionDifferences(candidates: readonly Ciphertext[], targets: readonly Ciphertext[]): Ciphertext[] {
  return candidates.flatMap((Y) => targets.map((T) => difference(Y, T)));
}

/**
 * Step 1 (§9.3, §2.8): `B = (a·Δ1, a·Δ2)` with a fresh secret `a` for every pair, and the blinding
 * proof. The secrets are dropped: the opening uses the hand key only.
 */
export function blindPairs(delta: readonly Ciphertext[], rng: RandomSource = cryptoRandom): { b1: ChainPoint[]; b2: ChainPoint[]; proof: ChainBlindProof } {
  if (delta.length === 0 || delta.length > MAX_EXCLUSION_PAIRS) throw new Error(`blindPairs: ${delta.length} pairs (1..${MAX_EXCLUSION_PAIRS})`);
  const { B, proof } = blindDifferences(delta, scalarRng(rng));
  return {
    b1: B.map((x) => toChainPoint(x.c1)),
    b2: B.map((x) => toChainPoint(x.c2)),
    proof: { U1: proof.U1.map(toChainPoint), U2: proof.U2.map(toChainPoint), z: [...proof.z] },
  };
}

/** The verifier's check of blinded differences (tests, self-checks). */
export function checkBlinds(delta: readonly Ciphertext[], b1: readonly ChainPoint[], b2: readonly ChainPoint[], proof: ChainBlindProof): boolean {
  try {
    if (b1.length !== delta.length || b2.length !== delta.length) return false;
    const B = b1.map((x, j) => ({ c1: fromChainPoint(x), c2: fromChainPoint(b2[j]!) }));
    return verifyBlind(delta, B, { U1: proof.U1.map(fromChainPoint), U2: proof.U2.map(fromChainPoint), z: [...proof.z] });
  } catch {
    return false;
  }
}

/**
 * Step 2 (§9.3, §2.3): `e = sk·S1` for every pair, with one share proof for `P = pk = sk·G`. `sk` is
 * SECRET, and so is what it multiplies: the caller confirms every `S1` against the core's state
 * first (a forged `S1` equal to a card's `c1` would be a decryption share of that card).
 */
export function openPairs(c: Crypto, sk: bigint, S1: readonly Point[], rng: RandomSource = cryptoRandom): { e: ChainPoint[]; proof: ChainDleqProof } {
  if (S1.length === 0 || S1.length > MAX_EXCLUSION_PAIRS) throw new Error(`openPairs: ${S1.length} pairs (1..${MAX_EXCLUSION_PAIRS})`);
  if (sk <= 0n || sk >= R) throw new Error('openPairs: sk must satisfy 0 < sk < r');
  const { d, proof } = proveShares(c.mulG(sk), sk, S1, scalarRng(rng));
  return { e: d.map(toChainPoint), proof: { T0: toChainPoint(proof.T0), T1: toChainPoint(proof.T1), z: proof.z } };
}

/** The verifier's check of openings (tests, self-checks). */
export function checkOpenings(pk: Point, S1: readonly Point[], e: readonly ChainPoint[], proof: ChainDleqProof): boolean {
  try {
    return verifyShares(pk, S1, e.map(fromChainPoint), { T0: fromChainPoint(proof.T0), T1: fromChainPoint(proof.T1), z: proof.z });
  } catch {
    return false;
  }
}
