// SPDX-License-Identifier: MIT OR Apache-2.0
// Key escrow of resilient hands (PROTOCOL §6.13), recovery shares (§8.11) and escrow complaints
// (§2.9).
//
//   roster index i = 0..n-1, sharing point x_i = i + 1
//   f(x) = sk + a_1 x + … + a_{n-2} x^{n-2} mod r        (fresh CSPRNG coefficients per escrow, §11)
//   commitments A_m = a_m·G (Feldman); the share of j is committed by P_ij = pk + Σ_m x_j^m·A_m
//   recipient slot j' = 0..n-2: the j'-th roster index other than the dealer's, in roster order
//   K_ij = sk_i·encPk_j (= sk_enc_j·pk_i), ct_ij = s_ij + Pad(ctx_i, x_j, pk_i, K_ij, H(A)) mod r
//   recipient: s = ct − Pad(sk_enc·pk_i) mod r, accepted iff s·G = P_ij; otherwise it complains
//   with K = sk_enc·pk_i and a Chaum–Pedersen proof (§2.9), and the core convicts the dealer. The
//   base of a complaint is the dealer's own proven key, so a complaint never publishes a value the
//   dealer could not compute.
//   recovery: λ_j = Π_{m ∉ {d, j}} x_m / (x_m − x_j) mod r, d' = (λ_j·s_dj mod r)·c1, proven as a
//   share batch for P = λ_j·P_dj (§2.3)
import { encodeAbiParameters, hexToBytes, keccak256, type Hex } from 'viem';
import { escrowPad, proveComplaint } from './bls/sigma';
import { MAX_SEATS, R, type Point } from './constants';
import { fromChainPoint, toChainPoint, type ChainPoint, type Crypto } from './crypto';
import type { ChainDleqProof, ShareStatement } from './shares';
import { cryptoRandom, randomBelow, scalarRng, type RandomSource } from './random';

const modR = (v: bigint): bigint => ((v % R) + R) % R;

function invR(v: bigint): bigint {
  // Fermat: v^(r-2) mod r (r is prime).
  let base = modR(v);
  if (base === 0n) throw new Error('invR: zero has no inverse');
  let e = R - 2n;
  let out = 1n;
  while (e > 0n) {
    if (e & 1n) out = (out * base) % R;
    base = (base * base) % R;
    e >>= 1n;
  }
  return out;
}

function checkHand(n: number, selfIndex: number): void {
  if (!Number.isInteger(n) || n < 3 || n > MAX_SEATS) throw new Error(`escrow: n = ${n} out of range 3..${MAX_SEATS}`);
  if (!Number.isInteger(selfIndex) || selfIndex < 0 || selfIndex >= n) {
    throw new Error(`escrow: roster index ${selfIndex} out of range 0..${n - 1}`);
  }
}

/** Sharing point of roster index i: x_i = i + 1 (§1). */
export const sharingPoint = (rosterIndex: number): bigint => BigInt(rosterIndex + 1);

/** Roster index of recipient slot `slot` in the escrow of roster index `selfIndex`. */
export const slotToRosterIndex = (slot: number, selfIndex: number): number => (slot < selfIndex ? slot : slot + 1);

/** Recipient slot of `rosterIndex` in the escrow of `selfIndex`. */
export function rosterIndexToSlot(rosterIndex: number, selfIndex: number): number {
  if (rosterIndex === selfIndex) throw new Error('escrow: a player is not a recipient of its own escrow');
  return rosterIndex < selfIndex ? rosterIndex : rosterIndex - 1;
}

export interface EscrowRecipient {
  slot: number;
  rosterIndex: number;
  x: bigint;
}

/** The n − 1 recipients of the escrow of `selfIndex`, in slot order. */
export function escrowRecipients(n: number, selfIndex: number): EscrowRecipient[] {
  checkHand(n, selfIndex);
  return Array.from({ length: n - 1 }, (_, slot) => {
    const rosterIndex = slotToRosterIndex(slot, selfIndex);
    return { slot, rosterIndex, x: sharingPoint(rosterIndex) };
  });
}

/**
 * λ_j = Π_{m ∉ {D, j}} x_m · (x_m − x_j)^{-1} mod r over the n roster entries (the contract's
 * `Lagrange.coefficient`), D = dropped, j = helper.
 */
export function lagrangeCoefficient(n: number, dropped: number, helper: number): bigint {
  if (dropped === helper) throw new Error('lagrangeCoefficient: helper equals dropped');
  const xj = sharingPoint(helper);
  let num = 1n;
  let den = 1n;
  for (let m = 0; m < n; m++) {
    if (m === dropped || m === helper) continue;
    const xm = sharingPoint(m);
    num = (num * xm) % R;
    den = modR(den * (xm - xj));
  }
  return (num * invR(den)) % R;
}

/** f(x) = coeffs[0] + coeffs[1]·x + … mod r. */
export function evalPolynomial(coeffs: readonly bigint[], x: bigint): bigint {
  let acc = 0n;
  for (let i = coeffs.length - 1; i >= 0; i--) acc = modR(acc * x + coeffs[i]!);
  return acc;
}

/** Fresh coefficients a_1..a_{n-2}, uniform in [0, r) (§6.13). SECRET, never stored. */
export function escrowCoefficients(n: number, rng: RandomSource = cryptoRandom): bigint[] {
  if (n < 3) throw new Error('escrow: used only for n >= 3');
  return Array.from({ length: n - 2 }, () => randomBelow(rng, R));
}

/** P_ij = pk + Σ_{m=1}^{n-2} x^m·A_m (= s_ij·G for an honest dealer). */
export function shareCommitment(c: Crypto, pk: Point, A: readonly Point[], x: bigint): Point {
  let out = pk;
  let xp = 1n;
  for (const Am of A) {
    xp = modR(xp * x);
    out = c.add(out, c.mul(Am, xp));
  }
  return out;
}

/** Secret of a recovery share: s' = λ_j·s_ij mod r (§8.11). */
export function recoverySecret(lambda: bigint, s: bigint): bigint {
  return modR(lambda * s);
}

/**
 * Statement of helper `helper`'s recovery shares for the recovered roster index `dropped` (§8.11),
 * for `shareBatch`: `P = λ_j·P_dj` (as the core computes it from the escrow and the Lagrange
 * coefficient) and the secret `w = λ_j·s_dj` (SECRET). `share` is the helper's opened share s_dj.
 */
export function recoveryStatement(
  c: Crypto,
  args: { n: number; pk: Point; escrow: ParsedEscrow; dropped: number; helper: number; share: bigint },
): ShareStatement {
  const lambda = lagrangeCoefficient(args.n, args.dropped, args.helper);
  const P = c.mul(shareCommitment(c, args.pk, args.escrow.A, sharingPoint(args.helper)), lambda);
  return { P, secret: recoverySecret(lambda, args.share) };
}

/** `struct KeyEscrow { Point[] A; uint256[] ct; }` (empty in strict hands). */
export interface ChainKeyEscrow {
  A: readonly ChainPoint[];
  ct: readonly bigint[];
}

export const NO_ESCROW: ChainKeyEscrow = { A: [], ct: [] };

const POINT_COMPONENTS = [
  { name: 'xHi', type: 'uint256' },
  { name: 'xLo', type: 'uint256' },
  { name: 'yHi', type: 'uint256' },
  { name: 'yLo', type: 'uint256' },
] as const;

/**
 * keccak256(abi.encode(pk, A, ct)) — the core's `escrowHash` (§6.13): it binds the dealer's key, so
 * confirming the hash with the RPC quorum also confirms the base of a complaint.
 */
export function escrowHash(pk: ChainPoint, e: ChainKeyEscrow): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'tuple', components: POINT_COMPONENTS }, { type: 'tuple[]', components: POINT_COMPONENTS }, { type: 'uint256[]' }],
      [pk, [...e.A], [...e.ct]],
    ),
  );
}

/** keccak256(abi.encode(A)) — the commitments' hash in the pad (§6.13). */
export function commitmentsHash(A: readonly ChainPoint[]): Uint8Array {
  return hexToBytes(keccak256(encodeAbiParameters([{ type: 'tuple[]', components: POINT_COMPONENTS }], [[...A]])));
}

/** A complete key escrow of one player for one hand. Secret fields: never store them. */
export interface KeyEscrowWitness {
  n: number;
  selfIndex: number;
  /** a_1..a_{n-2}. SECRET. */
  coeffs: bigint[];
  /** s_ij per slot. SECRET. */
  shares: bigint[];
  /** Published: A (n − 2) and ct (n − 1, slot order). */
  escrow: ChainKeyEscrow;
}

/**
 * Builds the escrow of `sk` for the n − 1 other players (seat keys `encPks` in slot order) with
 * the dealer's escrow-domain context `ctxDealer`. The coefficients are fresh from `rng` (a CSPRNG
 * by default, PROTOCOL §11) unless given (tests). Resamples the polynomial if a share would be 0
 * (probability (n − 1)/r): a zero share would make a zero recovery secret.
 */
export function buildKeyEscrow(
  c: Crypto,
  args: {
    ctxDealer: Hex;
    sk: bigint;
    n: number;
    selfIndex: number;
    encPks: readonly Point[];
    rng?: RandomSource;
    coeffs?: readonly bigint[];
  },
): KeyEscrowWitness {
  const { n, selfIndex, sk } = args;
  checkHand(n, selfIndex);
  if (sk <= 0n || sk >= R) throw new Error('escrow: sk out of range');
  if (args.encPks.length !== n - 1) throw new Error(`escrow: ${args.encPks.length} recipient keys, expected ${n - 1}`);
  if (args.encPks.some((p) => c.isZero(p))) throw new Error('escrow: a recipient seat key is the identity');
  const rng = args.rng ?? cryptoRandom;
  const ctx = hexToBytes(args.ctxDealer);
  const recipients = escrowRecipients(n, selfIndex);
  for (let attempt = 0; ; attempt++) {
    const coeffs = args.coeffs ? [...args.coeffs] : escrowCoefficients(n, rng);
    if (coeffs.length !== n - 2) throw new Error(`escrow: ${coeffs.length} coefficients, expected n − 2 = ${n - 2}`);
    if (coeffs.some((a) => a < 0n || a >= R)) throw new Error('escrow: coefficient out of range');
    const shares = recipients.map((r) => evalPolynomial([sk, ...coeffs], r.x));
    if (shares.some((s) => s === 0n)) {
      if (args.coeffs || attempt > 8) throw new Error('escrow: a share is zero, pick new coefficients');
      continue;
    }
    const A = coeffs.map((a) => toChainPoint(c.mulG(a)));
    const aHash = commitmentsHash(A);
    const pk = c.mulG(sk);
    const ct = recipients.map((r, j) => modR(shares[j]! + escrowPad(ctx, Number(r.x), pk, c.mul(args.encPks[j]!, sk), aHash)));
    return { n, selfIndex, coeffs, shares, escrow: { A, ct } };
  }
}

/** The escrow of a key event, decoded and checked (§6.13). Throws on invalid points or lengths. */
export interface ParsedEscrow {
  A: Point[];
  ct: bigint[];
  /** keccak256(abi.encode(A)). */
  aHash: Uint8Array;
}

export function parseEscrow(e: ChainKeyEscrow, n: number): ParsedEscrow {
  if (e.A.length !== n - 2 || e.ct.length !== n - 1) throw new Error('escrow: wrong lengths');
  if (e.ct.some((v) => v < 0n || v >= R)) throw new Error('escrow: ct not below r');
  return { A: e.A.map(fromChainPoint), ct: [...e.ct], aHash: commitmentsHash(e.A) };
}

/**
 * Recipient check (§6.13): the share of recipient roster index `me` in the escrow of the dealer
 * with key `pk` at roster index `dealer`. Returns s with s·G = P_ij, or null if the dealer's
 * encryption is wrong (the recipient must complain, §6.13).
 */
export function openEscrowShare(
  c: Crypto,
  args: { ctxDealer: Hex; pk: Point; escrow: ParsedEscrow; dealer: number; me: number; skEnc: bigint },
): bigint | null {
  const slot = rosterIndexToSlot(args.me, args.dealer);
  const x = sharingPoint(args.me);
  const K = c.mul(args.pk, args.skEnc);
  const s = modR(args.escrow.ct[slot]! - escrowPad(hexToBytes(args.ctxDealer), Number(x), args.pk, K, args.escrow.aHash));
  const P = shareCommitment(c, args.pk, args.escrow.A, x);
  return c.eq(c.mulG(s), P) ? s : null;
}

/** Evidence of a complaint (§2.9): K = sk_enc·pk_dealer and the proof that the seat key made it. */
export function complaintEvidence(
  skEnc: bigint,
  pkDealer: Point,
  rng: RandomSource = cryptoRandom,
): { K: ChainPoint; proof: ChainDleqProof } {
  const { K, proof } = proveComplaint(skEnc, pkDealer, scalarRng(rng));
  return { K: toChainPoint(K), proof: { T0: toChainPoint(proof.T0), T1: toChainPoint(proof.T1), z: proof.z } };
}
