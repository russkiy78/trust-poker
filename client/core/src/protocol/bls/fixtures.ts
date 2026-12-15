// SPDX-License-Identifier: MIT OR Apache-2.0
// Deterministic test vectors of the Σ-proofs with v3 tags (docs/PROTOCOL.md §2.3, §2.5, §2.8), so the
// Solidity verifiers are tested against proofs of this independent implementation. Files in
// contracts/test/fixtures/sigma/v3/:
//   shares.json     share proofs (§2.3): 1, 5 and 127 cards (the most); invalid: one wrong share
//   reencrypt.json  hole re-encryption proofs (§2.5): two seats; invalid: another card, another key
//   blind.json      blinding proofs (§2.8): q = 1 and q = 6; invalid: another a for one pair, for
//                   one component of a pair
// Format of every file: { "tag", "vectors": [{ "name", "valid", "statement", "proof", "transcript",
// "source"? }] }, all values 0x-hex: a point is its 128-byte EIP-2537 encoding (= the ABI encoding
// of `Point`), a list of points the concatenation of those (= the data of a `Point[]`), a scalar 32
// bytes big-endian, `tag` = keccak256 of the tag string. "transcript" is the verifier's state:
// `st` right after the statement, the weights `rho` (shares only), `c` and `beta`. "source" holds
// what the contract derives the statement from (accumulators, candidate and target ciphertexts).
// Regenerate (in client/core): TP_WRITE_FIXTURES=1 npx vitest run src/protocol/bls/fixtures.test.ts
import type { Ct } from './bgshuffle';
import { type G1, O, R, encode, encodeScalar, mul, mulG, readBig } from './group';
import { TAG_BLIND, TAG_REENCRYPT, TAG_SHARES, keccak } from './transcript';
import {
  type BlindProofT,
  type DleqProofT,
  type ReencryptProofT,
  type ReencryptStatementT,
  type Rng,
  MAX_SHARE_CARDS,
  blindDifferences,
  blindTranscript,
  difference,
  proveBlind,
  proveReencrypt,
  proveShares,
  reencryptHoles,
  reencryptTranscript,
  sharesTranscript,
  verifyBlind,
  verifyReencrypt,
  verifyShares,
} from './sigma';

/** Where the vectors live, relative to this file. */
export const SIGMA_V3_FIXTURE_DIR = new URL('../../../../../contracts/test/fixtures/sigma/v3/', import.meta.url);

export const SIGMA_V3_FIXTURE_FILES = ['shares.json', 'reencrypt.json', 'blind.json'] as const;
export type SigmaV3FixtureFile = (typeof SIGMA_V3_FIXTURE_FILES)[number];

const te = new TextEncoder();

/** keccak counter mode, 64 bytes mod r, never 0. Test vectors only: not a source of secrets. */
export function seededRng(seed: string): Rng {
  let ctr = 0;
  return () => {
    for (;;) {
      const c = new Uint8Array(8);
      new DataView(c.buffer).setBigUint64(0, BigInt(ctr++));
      const hi = readBig(keccak(te.encode(seed), c, Uint8Array.of(0)), 0, 32);
      const lo = readBig(keccak(te.encode(seed), c, Uint8Array.of(1)), 0, 32);
      const s = ((hi << 256n) | lo) % R;
      if (s !== 0n) return s;
    }
  };
}

const hex = (b: Uint8Array): string => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const pt = (p: G1): string => hex(encode(p));
const pts = (ps: readonly G1[]): string => hex(new Uint8Array(ps.flatMap((p) => [...encode(p)])));
const sc = (s: bigint): string => hex(encodeScalar(s));
const sum = (ps: readonly G1[]): G1 => ps.reduce((a, p) => a.add(p), O);
const card = (k: number): G1 => mulG(BigInt(k));
const enc = (M: G1, J: G1, rho: bigint): Ct => ({ c1: mulG(rho), c2: M.add(mul(J, rho)) });

// ------------------------------------------------------------------ §2.3

function sharesVector(name: string, P: G1, c1: readonly G1[], d: readonly G1[], proof: DleqProofT) {
  const t = sharesTranscript(P, c1, d, proof);
  return {
    name,
    valid: verifyShares(P, c1, d, proof),
    statement: { P: pt(P), c1: pts(c1), d: pts(d) },
    proof: { T0: pt(proof.T0), T1: pt(proof.T1), z: sc(proof.z) },
    transcript: { st: hex(t.st), rho: t.rho.map(sc), c: sc(t.c), beta: sc(t.beta) },
  };
}

function sharesFixture() {
  const rnd = seededRng('fixtures/v3/shares');
  const sk = rnd();
  const P = mulG(sk);
  const vectors = [];
  for (const [name, m] of [
    ['one card', 1],
    ['five cards', 5],
    [`most cards (${MAX_SHARE_CARDS})`, MAX_SHARE_CARDS],
  ] as const) {
    const c1 = Array.from({ length: m }, () => mulG(rnd()));
    const { d, proof } = proveShares(P, sk, c1, rnd);
    vectors.push(sharesVector(name, P, c1, d, proof));
    if (m === 5) {
      const bad = d.slice();
      bad[2] = mul(c1[2]!, sk + 1n);
      vectors.push(sharesVector('wrong share (third card, another key)', P, c1, bad, proof));
    }
  }
  return { tag: hex(TAG_SHARES), vectors };
}

// ------------------------------------------------------------------ §2.5

function reencryptVector(name: string, s: ReencryptStatementT, p: ReencryptProofT, source?: object) {
  const t = reencryptTranscript(s, p);
  return {
    name,
    valid: verifyReencrypt(s, p),
    statement: {
      pk: pt(s.pk),
      J: pt(s.J),
      c1_1: pt(s.c1_1),
      R_1: pt(s.R_1),
      H1_1: pt(s.H1_1),
      H2_1: pt(s.H2_1),
      c1_2: pt(s.c1_2),
      R_2: pt(s.R_2),
      H1_2: pt(s.H1_2),
      H2_2: pt(s.H2_2),
    },
    proof: {
      T0: pt(p.T0),
      T1_1: pt(p.T1_1),
      T2_1: pt(p.T2_1),
      T1_2: pt(p.T1_2),
      T2_2: pt(p.T2_2),
      z: sc(p.z),
      z_1: sc(p.z_1),
      z_2: sc(p.z_2),
    },
    transcript: { st: hex(t.st), c: sc(t.c), beta: sc(t.beta) },
    ...(source ? { source } : {}),
  };
}

function reencryptFixture() {
  const rnd = seededRng('fixtures/v3/reencrypt');
  const vectors = [];
  // [participants, seat, holders of the new deck, the seat's hole cards]
  const cases = [
    { name: 'seat 1 of 4, holders 0, 1, 3', n: 4, me: 1, holders: [0, 1, 3], cards: [17, 40] },
    { name: 'seat 2 of 3, holders 0, 2', n: 3, me: 2, holders: [0, 2], cards: [52, 1] },
  ];
  for (const k of cases) {
    const sks = Array.from({ length: k.n }, () => rnd());
    const pks = sks.map((s) => mulG(s));
    const J = sum(pks);
    const J2 = sum(k.holders.map((i) => pks[i]!));
    const cts: [Ct, Ct] = [enc(card(k.cards[0]!), J, rnd()), enc(card(k.cards[1]!), J, rnd())];
    const accOf = (ct: Ct) => sum(sks.flatMap((s, i) => (i === k.me ? [] : [mul(ct.c1, s)])));
    const acc: [G1, G1] = [accOf(cts[0]), accOf(cts[1])];
    const sk = sks[k.me]!;
    const { statement, proof } = reencryptHoles(sk, cts, acc, J2, rnd);
    vectors.push(
      reencryptVector(k.name, statement, proof, {
        c2_1: pt(cts[0].c2),
        acc_1: pt(acc[0]),
        c2_2: pt(cts[1].c2),
        acc_2: pt(acc[1]),
        cards: k.cards,
      }),
    );
    if (k.me !== 1) continue;
    // Wrong witnesses on the first case.
    const rho: [bigint, bigint] = [rnd(), rnd()];
    const build = (w: bigint, shift: G1): ReencryptStatementT => ({
      ...statement,
      H1_1: mulG(rho[0]),
      H2_1: statement.R_1.subtract(mul(cts[0].c1, w)).add(mul(J2, rho[0])).add(shift),
      H1_2: mulG(rho[1]),
      H2_2: statement.R_2.subtract(mul(cts[1].c1, w)).add(mul(J2, rho[1])),
    });
    const otherCard = build(sk, mulG(1n)); // the first new ciphertext holds card 18
    vectors.push(reencryptVector('another card (first ciphertext holds card 18)', otherCard, proveReencrypt(otherCard, sk, rho, rnd)));
    const otherKey = build(sk + 1n, O);
    vectors.push(reencryptVector('another key (ciphertexts and proof with sk + 1)', otherKey, proveReencrypt(otherKey, sk + 1n, rho, rnd)));
  }
  return { tag: hex(TAG_REENCRYPT), vectors };
}

// ------------------------------------------------------------------ §2.8

function blindVector(name: string, delta: readonly Ct[], B: readonly Ct[], p: BlindProofT, source?: object) {
  const t = blindTranscript(delta, B, p);
  return {
    name,
    valid: verifyBlind(delta, B, p),
    q: delta.length,
    statement: {
      delta1: pts(delta.map((D) => D.c1)),
      delta2: pts(delta.map((D) => D.c2)),
      B1: pts(B.map((b) => b.c1)),
      B2: pts(B.map((b) => b.c2)),
    },
    proof: { U1: pts(p.U1), U2: pts(p.U2), z: p.z.map(sc) },
    transcript: { st: hex(t.st), c: sc(t.c), beta: sc(t.beta) },
    ...(source ? { source } : {}),
  };
}

function blindFixture() {
  const rnd = seededRng('fixtures/v3/blind');
  const sks = Array.from({ length: 3 }, () => rnd());
  const J = sum(sks.map((s) => mulG(s)));
  // Candidates hold cards 5 and 17; targets: re-encrypted hole cards 17 and 40, board card 9.
  const candCards = [5, 17];
  const targCards = [17, 40, 9];
  const X = candCards.map((k) => enc(card(k), J, rnd()));
  const T: Ct[] = [enc(card(17), J, rnd()), enc(card(40), J, rnd()), { c1: O, c2: card(9) }];
  const pairs = X.flatMap((x, k) => T.map((tg, t) => ({ x, tg, equal: candCards[k] === targCards[t] })));
  const delta = pairs.map((p) => difference(p.x, p.tg));
  const source = (sel: typeof pairs) => ({
    X1: pts(sel.map((p) => p.x.c1)),
    X2: pts(sel.map((p) => p.x.c2)),
    T1: pts(sel.map((p) => p.tg.c1)),
    T2: pts(sel.map((p) => p.tg.c2)),
    equal: sel.map((p) => p.equal),
  });
  const vectors = [];
  const all = blindDifferences(delta, rnd);
  vectors.push(blindVector('q = 6: candidates 5, 17 × targets 17, 40, (O, M_9)', delta, all.B, all.proof, source(pairs)));
  const one = blindDifferences(delta.slice(3, 4), rnd);
  vectors.push(blindVector('q = 1: candidate 17 × target 17', delta.slice(3, 4), one.B, one.proof, source(pairs.slice(3, 4))));
  // Wrong witnesses.
  const a = delta.map(() => rnd());
  const B = delta.map((D, j) => ({ c1: mul(D.c1, a[j]!), c2: mul(D.c2, a[j]!) }));
  const a2 = rnd();
  const otherPair = B.slice();
  otherPair[1] = { c1: mul(delta[1]!.c1, a2), c2: mul(delta[1]!.c2, a2) };
  vectors.push(blindVector('another a for pair 2 (q = 6)', delta, otherPair, proveBlind(delta, otherPair, a, rnd)));
  const d1 = delta.slice(0, 1);
  const split = [{ c1: mul(d1[0]!.c1, a[0]!), c2: mul(d1[0]!.c2, a2) }];
  vectors.push(blindVector('another a for the Δ2 component (q = 1)', d1, split, proveBlind(d1, split, [a[0]!], rnd)));
  return { tag: hex(TAG_BLIND), vectors };
}

// ------------------------------------------------------------------ files

/** The vectors of every file (deterministic: fixed seeds). */
export function sigmaV3Fixtures(): Record<SigmaV3FixtureFile, unknown> {
  return { 'shares.json': sharesFixture(), 'reencrypt.json': reencryptFixture(), 'blind.json': blindFixture() };
}

/** The exact text of every file. */
export function sigmaV3FixtureTexts(): Record<SigmaV3FixtureFile, string> {
  const fx = sigmaV3Fixtures();
  const out = {} as Record<SigmaV3FixtureFile, string>;
  for (const f of SIGMA_V3_FIXTURE_FILES) out[f] = JSON.stringify(fx[f], null, 2) + '\n';
  return out;
}

/** Writes the files into `dir` (Node only); returns their paths. */
export async function writeSigmaV3Fixtures(dir: URL = SIGMA_V3_FIXTURE_DIR): Promise<string[]> {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  mkdirSync(dir, { recursive: true });
  const texts = sigmaV3FixtureTexts();
  return SIGMA_V3_FIXTURE_FILES.map((f) => {
    const path = fileURLToPath(new URL(f, dir));
    writeFileSync(path, texts[f]);
    return path;
  });
}
