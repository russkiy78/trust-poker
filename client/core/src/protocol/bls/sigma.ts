// SPDX-License-Identifier: MIT OR Apache-2.0
// Σ-protocols of docs/PROTOCOL.md: Schnorr key proof (§2.2), batched Chaum–Pedersen share
// proof (§2.3), hole re-encryption proof (§2.5), blinded-difference proof (§2.8) and escrow
// complaint proof (§2.9), with the plaintext-equality helpers of the exclusion (§9.3) and the
// escrow pad (§6.13). Byte for byte as contracts/src/verifiers/SigmaVerifier.sol and
// contracts/src/core/Escrow.sol.
import type { Ct } from './bgshuffle';
import { type G1, G, R, encode, encodeScalar, modR, msm, mul, mulG, randomScalar } from './group';
import {
  TAG_BLIND,
  TAG_COMPLAINT,
  TAG_ESCROW_PAD,
  TAG_KEY,
  TAG_REENCRYPT,
  TAG_SHARES,
  Transcript,
  challenge,
  keccak,
} from './transcript';

export type Rng = () => bigint;

export interface KeyProofT {
  R: G1;
  z: bigint;
}

export interface DleqProofT {
  T0: G1;
  T1: G1;
  z: bigint;
}

/**
 * Most pairs of one share proof: the weights `ρ_k = Ch(st, k)`, `k = 1..m`, need `k < 128` (§2.1).
 * Callers bound their batches further (the core asks for at most 26 cards, or one exclusion pass).
 */
export const MAX_SHARE_CARDS = 127;

/** A non-zero scalar from `rnd` (reduced mod r; redrawn on 0). */
function nonZero(rnd: Rng): bigint {
  for (;;) {
    const v = modR(rnd());
    if (v !== 0n) return v;
  }
}

const inRange = (s: bigint): boolean => s >= 0n && s < R;

/**
 * The batch check of §2.1: `Σ_k β^(k−1)·E_k = O`, every equation a list of terms `(point, scalar)`,
 * evaluated as one multi-scalar multiplication.
 */
function batchCheck(beta: bigint, equations: ReadonlyArray<ReadonlyArray<readonly [G1, bigint]>>): boolean {
  const pts: G1[] = [];
  const sc: bigint[] = [];
  let w = 1n;
  for (const terms of equations) {
    for (const [p, s] of terms) {
      pts.push(p);
      sc.push(modR(w * s));
    }
    w = modR(w * beta);
  }
  return msm(pts, sc).is0();
}

// ------------------------------------------------------------------ §2.2 key proof

function keyChallenge(ctx: Uint8Array, P: G1, Rp: G1): bigint {
  const T = new Transcript(TAG_KEY, ctx, encode(P));
  T.absorb(encode(Rp));
  return T.challenge(0);
}

/** Proof of knowledge of `w` with `P = w·G`, bound to `ctx` (32 bytes). */
export function proveKey(ctx: Uint8Array, w: bigint, rnd: Rng = randomScalar): KeyProofT {
  checkCtx(ctx);
  const P = mulG(w);
  for (;;) {
    const t = rnd();
    const Rp = mulG(t);
    const c = keyChallenge(ctx, P, Rp);
    if (c === 0n) continue;
    return { R: Rp, z: modR(t + c * w) };
  }
}

export function verifyKey(ctx: Uint8Array, P: G1, proof: KeyProofT): boolean {
  if (proof.z < 0n || proof.z >= R) return false;
  const c = keyChallenge(ctx, P, proof.R);
  if (c === 0n) return false;
  return msm([G, proof.R, P], [proof.z, R - 1n, R - c]).is0();
}

// ------------------------------------------------------------------ §2.9 escrow complaint proof

/** st = keccak256(tag ‖ E ‖ B ‖ K). */
function complaintTranscript(E: G1, B: G1, K: G1): Transcript {
  return new Transcript(TAG_COMPLAINT, encode(E), encode(B), encode(K));
}

/**
 * `K = w·B` with a proof that the same `w` gives `E = w·G` (w = the complainer's seat key sk_enc,
 * B = the dealer's hand key pk_i from the contract's state).
 */
export function proveComplaint(w: bigint, B: G1, rnd: Rng = randomScalar): { K: G1; proof: DleqProofT } {
  const E = mulG(w);
  const K = mul(B, w);
  for (;;) {
    const t = nonZero(rnd);
    const T0 = mulG(t);
    const T1 = mul(B, t);
    const T = complaintTranscript(E, B, K);
    T.absorb(encode(T0), encode(T1));
    const c = T.challenge(0);
    if (c === 0n) continue;
    const z = modR(t + c * w);
    if (challenge(keccak(T.st, encodeScalar(z)), 0) === 0n) continue;
    return { K, proof: { T0, T1, z } };
  }
}

export function verifyComplaint(E: G1, B: G1, K: G1, proof: DleqProofT): boolean {
  if (!inRange(proof.z)) return false;
  const T = complaintTranscript(E, B, K);
  T.absorb(encode(proof.T0), encode(proof.T1));
  const c = T.challenge(0);
  const beta = challenge(keccak(T.st, encodeScalar(proof.z)), 0);
  if (c === 0n || beta === 0n) return false;
  return msm(
    [G, proof.T0, E, B, proof.T1, K],
    [proof.z, R - 1n, R - c, modR(beta * proof.z), R - beta, R - modR(beta * c)],
  ).is0();
}

// ------------------------------------------------------------------ §6.13 escrow pad

/**
 * Pad_ij = Ch(keccak256(tag ‖ ctx_i ‖ uint8(x_j) ‖ pk_i ‖ K_ij ‖ aHash), 0) with K_ij = sk_i·encPk_j
 * and aHash = keccak256(abi.encode(A)).
 */
export function escrowPad(ctxDealer: Uint8Array, xj: number, pkDealer: G1, Kij: G1, aHash: Uint8Array): bigint {
  checkCtx(ctxDealer);
  if (!Number.isInteger(xj) || xj < 1 || xj > 255) throw new Error('escrow: sharing point');
  if (aHash.length !== 32) throw new Error('escrow: commitments hash');
  return challenge(keccak(TAG_ESCROW_PAD, ctxDealer, Uint8Array.of(xj), encode(pkDealer), encode(Kij), aHash), 0);
}

// ------------------------------------------------------------------ §2.3 share proof

/** st = keccak256(tag ‖ P ‖ c1_1 ‖ d_1 ‖ … ‖ c1_m ‖ d_m). */
function sharesStatement(P: G1, c1: readonly G1[], d: readonly G1[]): Transcript {
  const parts: Uint8Array[] = [TAG_SHARES, encode(P)];
  for (let k = 0; k < c1.length; k++) parts.push(encode(c1[k]!), encode(d[k]!));
  return new Transcript(...parts);
}

/**
 * Shares `d_k = w·c1_k` with a proof that `w·G = P` (decryption shares: P = pk, w = sk; the
 * openings of the exclusion, §9.3: c1_k = S1 of a pair). The caller guarantees `w·G = P`.
 */
export function proveShares(P: G1, w: bigint, c1: readonly G1[], rnd: Rng = randomScalar): { d: G1[]; proof: DleqProofT } {
  const m = c1.length;
  if (m === 0 || m > MAX_SHARE_CARDS) throw new Error(`shares: 1..${MAX_SHARE_CARDS} cards`);
  const d = c1.map((c) => mul(c, w));
  const T = sharesStatement(P, c1, d);
  const rho = Array.from({ length: m }, (_, k) => T.challenge(k + 1));
  if (rho.some((x) => x === 0n)) throw new Error('shares: zero weight'); // probability ~m/r
  const C = msm(c1, rho);
  for (;;) {
    const t = rnd();
    const T0 = mulG(t);
    const T1 = mul(C, t);
    const Tc = new Transcript(T.st, encode(T0), encode(T1));
    const c = Tc.challenge(0);
    if (c === 0n) continue;
    const z = modR(t + c * w);
    Tc.absorb(encodeScalar(z));
    if (Tc.challenge(0) === 0n) continue;
    return { d, proof: { T0, T1, z } };
  }
}

/**
 * The verifier's transcript of a share proof: `st` after the statement, the weights `ρ_k`, `c` and
 * `β` (test vectors, debugging). `proof.z` must be `< r`.
 */
export function sharesTranscript(
  P: G1,
  c1: readonly G1[],
  d: readonly G1[],
  proof: DleqProofT,
): { st: Uint8Array; rho: bigint[]; c: bigint; beta: bigint } {
  const T = sharesStatement(P, c1, d);
  const st = T.st;
  const rho = Array.from({ length: c1.length }, (_, k) => T.challenge(k + 1));
  T.absorb(encode(proof.T0), encode(proof.T1));
  const c = T.challenge(0);
  T.absorb(encodeScalar(proof.z));
  return { st, rho, c, beta: T.challenge(0) };
}

/** Reference verifier: the terms of SigmaVerifier.verifyShares. */
export function verifyShares(P: G1, c1: readonly G1[], d: readonly G1[], proof: DleqProofT): boolean {
  const m = c1.length;
  if (m === 0 || m > MAX_SHARE_CARDS || d.length !== m) return false;
  if (!inRange(proof.z)) return false;
  const { rho, c, beta } = sharesTranscript(P, c1, d, proof);
  if (rho.some((x) => x === 0n) || c === 0n || beta === 0n) return false;
  const second: Array<readonly [G1, bigint]> = [[proof.T1, -1n]];
  for (let k = 0; k < m; k++) second.push([c1[k]!, proof.z * rho[k]!], [d[k]!, -c * rho[k]!]);
  return batchCheck(beta, [
    [
      [G, proof.z],
      [proof.T0, -1n],
      [P, -c],
    ],
    second,
  ]);
}

// ------------------------------------------------------------------ §2.5 hole re-encryption

/**
 * Statement of §2.5, in transcript order. `J` is the new deck's key J'; `R_k = c2_k − acc_k` the
 * first-deck card minus the other participants' shares; `(H1_k, H2_k)` the new ciphertext.
 */
export interface ReencryptStatementT {
  pk: G1;
  J: G1;
  c1_1: G1;
  R_1: G1;
  H1_1: G1;
  H2_1: G1;
  c1_2: G1;
  R_2: G1;
  H1_2: G1;
  H2_2: G1;
}

export interface ReencryptProofT {
  T0: G1;
  T1_1: G1;
  T2_1: G1;
  T1_2: G1;
  T2_2: G1;
  z: bigint;
  z_1: bigint;
  z_2: bigint;
}

/** st = keccak256(tag ‖ pk ‖ J' ‖ c1_1 ‖ R_1 ‖ H1_1 ‖ H2_1 ‖ c1_2 ‖ R_2 ‖ H1_2 ‖ H2_2). */
function reencryptStatement(s: ReencryptStatementT): Transcript {
  return new Transcript(
    TAG_REENCRYPT,
    encode(s.pk),
    encode(s.J),
    encode(s.c1_1),
    encode(s.R_1),
    encode(s.H1_1),
    encode(s.H2_1),
    encode(s.c1_2),
    encode(s.R_2),
    encode(s.H1_2),
    encode(s.H2_2),
  );
}

/**
 * The proof of §2.5 for a given statement and witness `(sk, ρ_1, ρ_2)`. The caller guarantees
 * `pk = sk·G`, `H1_k = ρ_k·G` and `H2_k = R_k − sk·c1_k + ρ_k·J'` (see `reencryptHoles`).
 */
export function proveReencrypt(
  s: ReencryptStatementT,
  sk: bigint,
  rho: readonly [bigint, bigint],
  rnd: Rng = randomScalar,
): ReencryptProofT {
  const T = reencryptStatement(s);
  for (;;) {
    const t = nonZero(rnd);
    const t1 = nonZero(rnd);
    const t2 = nonZero(rnd);
    const T0 = mulG(t);
    const T1_1 = mulG(t1);
    const T2_1 = mul(s.J, t1).subtract(mul(s.c1_1, t));
    const T1_2 = mulG(t2);
    const T2_2 = mul(s.J, t2).subtract(mul(s.c1_2, t));
    const Tc = new Transcript(T.st, encode(T0), encode(T1_1), encode(T2_1), encode(T1_2), encode(T2_2));
    const c = Tc.challenge(0);
    if (c === 0n) continue;
    const z = modR(t + c * sk);
    const z_1 = modR(t1 + c * rho[0]);
    const z_2 = modR(t2 + c * rho[1]);
    Tc.absorb(encodeScalar(z), encodeScalar(z_1), encodeScalar(z_2));
    if (Tc.challenge(0) === 0n) continue;
    return { T0, T1_1, T2_1, T1_2, T2_2, z, z_1, z_2 };
  }
}

/**
 * The verifier's transcript of a re-encryption proof: `st` after the statement, `c` and `β` (test
 * vectors, debugging). The scalars must be `< r`.
 */
export function reencryptTranscript(s: ReencryptStatementT, p: ReencryptProofT): { st: Uint8Array; c: bigint; beta: bigint } {
  const T = reencryptStatement(s);
  const st = T.st;
  T.absorb(encode(p.T0), encode(p.T1_1), encode(p.T2_1), encode(p.T1_2), encode(p.T2_2));
  const c = T.challenge(0);
  T.absorb(encodeScalar(p.z), encodeScalar(p.z_1), encodeScalar(p.z_2));
  return { st, c, beta: T.challenge(0) };
}

/** Reference verifier of §2.5: the five equations batched with β. */
export function verifyReencrypt(s: ReencryptStatementT, p: ReencryptProofT): boolean {
  if (!inRange(p.z) || !inRange(p.z_1) || !inRange(p.z_2)) return false;
  const { c, beta } = reencryptTranscript(s, p);
  if (c === 0n || beta === 0n) return false;
  return batchCheck(beta, [
    // 1. z·G − T0 − c·pk
    [
      [G, p.z],
      [p.T0, -1n],
      [s.pk, -c],
    ],
    // 2. z_1·G − T1_1 − c·H1_1
    [
      [G, p.z_1],
      [p.T1_1, -1n],
      [s.H1_1, -c],
    ],
    // 3. z_1·J' − z·c1_1 − T2_1 − c·H2_1 + c·R_1
    [
      [s.J, p.z_1],
      [s.c1_1, -p.z],
      [p.T2_1, -1n],
      [s.H2_1, -c],
      [s.R_1, c],
    ],
    // 4. z_2·G − T1_2 − c·H1_2
    [
      [G, p.z_2],
      [p.T1_2, -1n],
      [s.H1_2, -c],
    ],
    // 5. z_2·J' − z·c1_2 − T2_2 − c·H2_2 + c·R_2
    [
      [s.J, p.z_2],
      [s.c1_2, -p.z],
      [p.T2_2, -1n],
      [s.H2_2, -c],
      [s.R_2, c],
    ],
  ]);
}

/**
 * Re-encrypts the seat's two hole cards under the new deck's key `J` (§9.2): from the first-deck
 * ciphertexts `cts` and their accumulators `acc` (the sum of the other participants' shares,
 * §6.4), draws fresh `ρ_1`, `ρ_2` and returns `H_k = (ρ_k·G, M_k + ρ_k·J)` with
 * `M_k = c2_k − acc_k − sk·c1_k`, the statement and the proof.
 */
export function reencryptHoles(
  sk: bigint,
  cts: readonly [Ct, Ct],
  acc: readonly [G1, G1],
  J: G1,
  rnd: Rng = randomScalar,
): { H: [Ct, Ct]; statement: ReencryptStatementT; proof: ReencryptProofT } {
  const rho: [bigint, bigint] = [nonZero(rnd), nonZero(rnd)];
  const R_1 = cts[0].c2.subtract(acc[0]);
  const R_2 = cts[1].c2.subtract(acc[1]);
  const H: [Ct, Ct] = [
    { c1: mulG(rho[0]), c2: R_1.subtract(mul(cts[0].c1, sk)).add(mul(J, rho[0])) },
    { c1: mulG(rho[1]), c2: R_2.subtract(mul(cts[1].c1, sk)).add(mul(J, rho[1])) },
  ];
  const statement: ReencryptStatementT = {
    pk: mulG(sk),
    J,
    c1_1: cts[0].c1,
    R_1,
    H1_1: H[0].c1,
    H2_1: H[0].c2,
    c1_2: cts[1].c1,
    R_2,
    H1_2: H[1].c1,
    H2_2: H[1].c2,
  };
  return { H, statement, proof: proveReencrypt(statement, sk, rho, rnd) };
}

// ------------------------------------------------------------------ §2.8 blinded differences

/** Proof of §2.8: `U1_j`, `U2_j`, `z_j` for `j = 1..q` (arrays indexed `j − 1`). */
export interface BlindProofT {
  U1: G1[];
  U2: G1[];
  z: bigint[];
}

/** st = keccak256(tag ‖ Δ1_1 ‖ Δ2_1 ‖ B1_1 ‖ B2_1 ‖ … ‖ Δ1_q ‖ Δ2_q ‖ B1_q ‖ B2_q). */
function blindStatement(delta: readonly Ct[], B: readonly Ct[]): Transcript {
  const parts: Uint8Array[] = [TAG_BLIND];
  for (let j = 0; j < delta.length; j++) parts.push(encode(delta[j]!.c1), encode(delta[j]!.c2), encode(B[j]!.c1), encode(B[j]!.c2));
  return new Transcript(...parts);
}

/**
 * The proof of §2.8 for differences `delta`, blinded differences `B` and secrets `a`. The caller
 * guarantees `B_j = (a_j·Δ1_j, a_j·Δ2_j)` (see `blindDifferences`).
 */
export function proveBlind(delta: readonly Ct[], B: readonly Ct[], a: readonly bigint[], rnd: Rng = randomScalar): BlindProofT {
  const q = delta.length;
  if (q === 0 || B.length !== q || a.length !== q) throw new Error('blind: q ≥ 1 pairs, one B and one a each');
  const T = blindStatement(delta, B);
  for (;;) {
    const u = Array.from({ length: q }, () => nonZero(rnd));
    const U1 = delta.map((D, j) => mul(D.c1, u[j]!));
    const U2 = delta.map((D, j) => mul(D.c2, u[j]!));
    const Tc = new Transcript(T.st, ...U1.flatMap((p, j) => [encode(p), encode(U2[j]!)]));
    const c = Tc.challenge(0);
    if (c === 0n) continue;
    const z = u.map((uj, j) => modR(uj + c * a[j]!));
    Tc.absorb(...z.map(encodeScalar));
    if (Tc.challenge(0) === 0n) continue;
    return { U1, U2, z };
  }
}

/**
 * The verifier's transcript of a blinding proof: `st` after the statement, `c` and `β` (test
 * vectors, debugging). The lengths must agree and every `z_j` must be `< r`.
 */
export function blindTranscript(delta: readonly Ct[], B: readonly Ct[], p: BlindProofT): { st: Uint8Array; c: bigint; beta: bigint } {
  const T = blindStatement(delta, B);
  const st = T.st;
  T.absorb(...p.U1.flatMap((U, j) => [encode(U), encode(p.U2[j]!)]));
  const c = T.challenge(0);
  T.absorb(...p.z.map(encodeScalar));
  return { st, c, beta: T.challenge(0) };
}

/** Reference verifier of §2.8: the 2q equations batched with β (2j−1: Δ1 component, 2j: Δ2). */
export function verifyBlind(delta: readonly Ct[], B: readonly Ct[], p: BlindProofT): boolean {
  const q = delta.length;
  if (q === 0 || B.length !== q || p.U1.length !== q || p.U2.length !== q || p.z.length !== q) return false;
  if (!p.z.every(inRange)) return false;
  const { c, beta } = blindTranscript(delta, B, p);
  if (c === 0n || beta === 0n) return false;
  const eqs: Array<ReadonlyArray<readonly [G1, bigint]>> = [];
  for (let j = 0; j < q; j++) {
    eqs.push([
      [delta[j]!.c1, p.z[j]!],
      [p.U1[j]!, -1n],
      [B[j]!.c1, -c],
    ]);
    eqs.push([
      [delta[j]!.c2, p.z[j]!],
      [p.U2[j]!, -1n],
      [B[j]!.c2, -c],
    ]);
  }
  return batchCheck(beta, eqs);
}

/**
 * A holder's blinding step of the exclusion (§9.3 step 1): a fresh non-zero secret `a_j` for every
 * difference, `B_j = (a_j·Δ1_j, a_j·Δ2_j)`, and the proof. The secrets are not returned: the
 * opening uses only the hand key.
 */
export function blindDifferences(delta: readonly Ct[], rnd: Rng = randomScalar): { B: Ct[]; proof: BlindProofT } {
  if (delta.length === 0) throw new Error('blind: q ≥ 1 pairs');
  const a = delta.map(() => nonZero(rnd));
  const B = delta.map((D, j) => ({ c1: mul(D.c1, a[j]!), c2: mul(D.c2, a[j]!) }));
  return { B, proof: proveBlind(delta, B, a, rnd) };
}

// ------------------------------------------------------------------ §9.3 plaintext equality

/** Δ = X − T, componentwise (the difference of candidate X and target T, §9.3). */
export function difference(X: Ct, T: Ct): Ct {
  return { c1: X.c1.subtract(T.c1), c2: X.c2.subtract(T.c2) };
}

/** Z = S2 − Σ e_i: the opened blinded difference of a pair (§9.3 step 2). */
export function petOpen(S2: G1, e: readonly G1[]): G1 {
  return e.reduce((acc, ei) => acc.subtract(ei), S2);
}

/** §9.3 step 3: the candidate holds the target's card iff `Z = S2 − Σ e_i = O`. */
export function petEqual(S2: G1, e: readonly G1[]): boolean {
  return petOpen(S2, e).is0();
}

function checkCtx(ctx: Uint8Array): void {
  if (ctx.length !== 32) throw new Error('ctx: 32 bytes');
}
