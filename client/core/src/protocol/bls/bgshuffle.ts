// SPDX-License-Identifier: UNLICENSED
// Bayer–Groth shuffle argument, m·n = 1·52 (docs/PROTOCOL.md §2.4; S. Bayer, PhD thesis, UCL 2013,
// §5.3.3 and §8.2–8.3, docs/references/). Byte for byte as contracts/src/verifiers/ShuffleVerifier.sol.
// Own implementation from the thesis.
//
// A round is split as the protocol allows: `shuffleOffline` computes everything that does not depend
// on the input deck (π, ρ, the masks, c_A and the random commitments) as soon as J is known;
// `shuffleProve` does the rest in the turn.
import {
  type G1,
  G,
  O,
  R,
  decode as decodePoint,
  encode,
  encodeScalar,
  hashToG1,
  modR,
  msm,
  mul,
  mulG,
  randomScalar,
  readBig,
} from './group';
import { TAG_SHUFFLE, Transcript, keccak } from './transcript';

export const N = 52;
export const PROOF_POINTS = 9;
export const PROOF_SCALARS = 160;
export const PROOF_BYTES = PROOF_POINTS * 128 + PROOF_SCALARS * 32; // 6,272

export const DST_COMMITMENT_KEY = 'TRUSTPOKER-V1-BG-CK-BLS12381G1_XMD:SHA-256_SSWU_RO_';

/** A ciphertext (c1, c2). */
export interface Ct {
  c1: G1;
  c2: G1;
}

export type Rng = () => bigint;

const te = new TextEncoder();
let cachedKey: G1[] | null = null;

/** g_1..g_52 (indices 0..51) and h (index 52), protocol §2.6. */
export function commitmentKey(): G1[] {
  if (!cachedKey) {
    const key: G1[] = [];
    for (let i = 1; i <= N; i++) key.push(hashToG1(Uint8Array.of(0x67, i >> 8, i & 0xff), DST_COMMITMENT_KEY)); // "g" ‖ uint16be(i)
    key.push(hashToG1(te.encode('h'), DST_COMMITMENT_KEY));
    cachedKey = key;
  }
  return cachedKey;
}

/** com(v_1..v_k; t) = t·h + Σ v_l·g_l. */
function com(v: readonly bigint[], t: bigint): G1 {
  const ck = commitmentKey();
  return msm([ck[N]!, ...ck.slice(0, v.length)], [t, ...v]);
}

/** DeckHash input: the 104 points, card i as c1 ‖ c2 (13,312 bytes). */
export function encodeDeck(deck: readonly Ct[]): Uint8Array {
  if (deck.length !== N) throw new Error('deck: 52 cards');
  const out = new Uint8Array(N * 256);
  deck.forEach((c, i) => {
    out.set(encode(c.c1), 256 * i);
    out.set(encode(c.c2), 256 * i + 128);
  });
  return out;
}

export function deckHash(deck: readonly Ct[]): Uint8Array {
  return keccak(encodeDeck(deck));
}

/** deck_0: card k−1 is (O, k·G). */
export function initialDeck(): Ct[] {
  return Array.from({ length: N }, (_, i) => ({ c1: O, c2: mulG(BigInt(i + 1)) }));
}

// ------------------------------------------------------------------ prover

/** The deck-independent part of a round. Must serve one round only (THREAT_MODEL risk 19). */
export interface ShuffleOffline {
  J: G1;
  perm: number[]; // perm[l] = π(l+1) − 1: output l re-encrypts input perm[l]
  rho: bigint[];
  mask: Ct[]; // (ρ_l·G, ρ_l·J)
  rA: bigint;
  cA: G1;
  d: bigint[];
  rd: bigint;
  delta: bigint[]; // δ_1 = d_1, δ_52 = 0
  s1: bigint;
  sx: bigint;
  cd: G1;
  cdelta: G1;
  a0: bigint[];
  r0: bigint;
  b0: bigint;
  s0: bigint;
  tau0: bigint;
  cA0: G1;
  cb0: G1;
}

/** Uniform permutation (Fisher–Yates on CSPRNG scalars; bias < 52/r). */
export function randomPermutation(rnd: Rng = randomScalar): number[] {
  const a = Array.from({ length: N }, (_, i) => i);
  for (let i = N - 1; i > 0; i--) {
    const j = Number(rnd() % BigInt(i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export function shuffleOffline(J: G1, rnd: Rng = randomScalar, perm?: number[], rho?: bigint[]): ShuffleOffline {
  const vec = () => Array.from({ length: N }, () => rnd());
  perm ??= randomPermutation(rnd);
  rho ??= vec();
  if (perm.length !== N || rho.length !== N) throw new Error('shuffle: 52 entries');
  const mask = rho.map((t) => ({ c1: mulG(t), c2: mul(J, t) }));
  const rA = rnd();
  const cA = com(
    perm.map((p) => BigInt(p + 1)),
    rA,
  );
  const d = vec();
  const rd = rnd();
  const delta = vec();
  delta[0] = d[0]!;
  delta[N - 1] = 0n;
  const s1 = rnd();
  const sx = rnd();
  const cd = com(d, rd);
  const cdelta = com(
    Array.from({ length: N - 1 }, (_, l) => modR(-delta[l]! * d[l + 1]!)),
    s1,
  );
  const a0 = vec();
  const r0 = rnd();
  const b0 = rnd();
  const s0 = rnd();
  const tau0 = rnd();
  const cA0 = com(a0, r0);
  const cb0 = com([b0], s0);
  return { J, perm, rho, mask, rA, cA, d, rd, delta, s1, sx, cd, cdelta, a0, r0, b0, s0, tau0, cA0, cb0 };
}

export interface ShuffleResult {
  deckOut: Ct[];
  proof: Uint8Array;
}

/** Soundness tests only: run the prover on a deck it did not produce, skipping its own checks. */
export interface CheatOptions {
  unsafe?: boolean;
  tamperOut?: (deck: Ct[]) => Ct[];
}

/** The online part of a round: Y = π(X) + masks and the proof for (ctx, J, X, Y). */
export function shuffleProve(
  ctx: Uint8Array,
  deckIn: readonly Ct[],
  off: ShuffleOffline,
  rnd: Rng = randomScalar,
  cheat: CheatOptions = {},
): ShuffleResult {
  if (ctx.length !== 32) throw new Error('ctx: 32 bytes');
  if (deckIn.length !== N) throw new Error('deck: 52 cards');
  const { J, perm, rho } = off;
  let deckOut = perm.map((p, l) => ({ c1: deckIn[p]!.c1.add(off.mask[l]!.c1), c2: deckIn[p]!.c2.add(off.mask[l]!.c2) }));
  if (cheat.tamperOut) deckOut = cheat.tamperOut(deckOut);

  const T = new Transcript(TAG_SHUFFLE, ctx, encode(J), deckHash(deckIn), deckHash(deckOut));
  T.absorb(encode(off.cA));
  const x = T.challenge(0);
  const xp = [1n];
  for (let i = 1; i <= N; i++) xp.push(modR(xp[i - 1]! * x));
  const a = perm.map((p) => BigInt(p + 1));
  const b = perm.map((p) => xp[p + 1]!);
  const rB = rnd();
  const cB = com(b, rB);
  T.absorb(encode(cB));
  const y = T.challenge(0);
  const z = T.challenge(1);

  // Product argument (single value product, thesis §5.3.3) on f = y·a + b − z.
  const f = a.map((v, l) => modR(y * v + b[l]! - z));
  const tF = modR(y * off.rA + rB);
  let target = 1n;
  for (let i = 1; i <= N; i++) target = modR(target * (y * BigInt(i) + xp[i]! - z));
  const u = [f[0]!];
  for (let l = 1; l < N; l++) u.push(modR(u[l - 1]! * f[l]!));
  if (u[N - 1] !== target && !cheat.unsafe) throw new Error('shuffle: product mismatch');
  const { d, delta } = off;
  const cDelta = com(
    Array.from({ length: N - 1 }, (_, l) => modR(delta[l + 1]! - f[l + 1]! * delta[l]! - u[l]! * d[l + 1]!)),
    off.sx,
  );

  // Multi-exponentiation argument (thesis §8.3, m = 1): Σ x^i X_i = E(O; ρ*) + Σ b_l Y_l.
  let rhoStar = 0n;
  for (let l = 0; l < N; l++) rhoStar = modR(rhoStar - rho[l]! * b[l]!);
  const E0 = {
    c1: msm([G, ...deckOut.map((c) => c.c1)], [off.tau0, ...off.a0]),
    c2: msm([G, J, ...deckOut.map((c) => c.c2)], [off.b0, off.tau0, ...off.a0]),
  };
  T.absorb(
    encode(off.cd),
    encode(off.cdelta),
    encode(cDelta),
    encode(off.cA0),
    encode(off.cb0),
    encode(E0.c1),
    encode(E0.c2),
  );
  const e = T.challenge(0);

  const at = f.map((v, l) => modR(e * v + d[l]!));
  const bt = u.map((v, l) => modR(e * v + delta[l]!));
  const scalars: bigint[] = [
    ...at,
    ...bt.slice(1, N - 1),
    modR(e * tF + off.rd),
    modR(e * off.sx + off.s1),
    ...off.a0.map((v, l) => modR(v + e * b[l]!)),
    modR(off.r0 + e * rB),
    off.b0,
    off.s0,
    modR(off.tau0 + e * rhoStar),
  ];
  const points = [off.cA, cB, off.cd, off.cdelta, cDelta, off.cA0, off.cb0, E0.c1, E0.c2];
  const proof = new Uint8Array(PROOF_BYTES);
  points.forEach((p, i) => proof.set(encode(p), 128 * i));
  scalars.forEach((s, i) => proof.set(encodeScalar(s), PROOF_POINTS * 128 + 32 * i));
  return { deckOut, proof };
}

// ------------------------------------------------------------------ verifier (reference)

/**
 * The terms of ShuffleVerifier.verify (one MSM with β^0..β^5). Throws on a malformed proof or an
 * invalid point; returns whether the proof is valid.
 */
export function shuffleVerify(ctx: Uint8Array, J: G1, X: readonly Ct[], Y: readonly Ct[], proof: Uint8Array): boolean {
  if (proof.length !== PROOF_BYTES || X.length !== N || Y.length !== N) return false;
  const pts = Array.from({ length: PROOF_POINTS }, (_, i) => decodePoint(proof.subarray(128 * i, 128 * (i + 1))));
  const sc = Array.from({ length: PROOF_SCALARS }, (_, i) => readScalar(proof, PROOF_POINTS * 128 + 32 * i));
  if (sc.some((s) => s >= R)) return false;
  const [cA, cB, cd, cdelta, cDelta, cA0, cb0, E0c1, E0c2] = pts as G1[];
  const T = new Transcript(TAG_SHUFFLE, ctx, encode(J), deckHash(X), deckHash(Y));
  T.absorb(encode(cA!));
  const x = T.challenge(0);
  T.absorb(encode(cB!));
  const y = T.challenge(0);
  const z = T.challenge(1);
  T.absorb(proof.subarray(256, PROOF_POINTS * 128));
  const e = T.challenge(0);
  T.absorb(proof.subarray(PROOF_POINTS * 128));
  const beta = T.challenge(0);
  if ([x, y, z, e, beta].some((c) => c === 0n)) return false;
  const w = [1n];
  for (let k = 1; k < 6; k++) w.push(modR(w[k - 1]! * beta));

  const at = (l: number) => sc[l - 1]!; // 1-based
  const ah = (l: number) => sc[104 + l - 1]!;
  const [rt, st, rh, bh, sh, th] = [sc[102]!, sc[103]!, sc[156]!, sc[157]!, sc[158]!, sc[159]!];
  const xp = [1n];
  for (let i = 1; i <= N; i++) xp.push(modR(xp[i - 1]! * x));
  let target = 1n;
  for (let i = 1; i <= N; i++) target = modR(target * (y * BigInt(i) + xp[i]! - z));
  const bt = (l: number) => (l === 1 ? at(1) : l === N ? modR(e * target) : sc[52 + l - 2]!);

  const ck = commitmentKey();
  const P: G1[] = [];
  const S: bigint[] = [];
  const add = (p: G1, s: bigint) => {
    P.push(p);
    S.push(modR(s));
  };
  const sg = -w[0]! * e * z;
  for (let l = 1; l <= N; l++) {
    let s = sg - w[0]! * at(l) - w[2]! * ah(l);
    if (l < N) s -= w[1]! * (e * bt(l + 1) - bt(l) * at(l + 1));
    if (l === 1) s -= w[3]! * bh;
    add(ck[l - 1]!, s);
  }
  add(ck[N]!, -(w[0]! * rt + w[1]! * st + w[2]! * rh + w[3]! * sh));
  add(G, -(w[4]! * th + w[5]! * bh));
  add(J, -(w[5]! * th));
  add(cA!, w[0]! * e * y);
  add(cB!, w[0]! * e + w[2]! * e);
  add(cd!, w[0]!);
  add(cdelta!, w[1]!);
  add(cDelta!, w[1]! * e);
  add(cA0!, w[2]!);
  add(cb0!, w[3]!);
  add(E0c1!, w[4]!);
  add(E0c2!, w[5]!);
  for (let i = 1; i <= N; i++) {
    add(X[i - 1]!.c1, w[4]! * e * xp[i]!);
    add(X[i - 1]!.c2, w[5]! * e * xp[i]!);
  }
  for (let l = 1; l <= N; l++) {
    add(Y[l - 1]!.c1, -w[4]! * ah(l));
    add(Y[l - 1]!.c2, -w[5]! * ah(l));
  }
  return msm(P, S).is0();
}

function readScalar(b: Uint8Array, off: number): bigint {
  return readBig(b, off, 32);
}
