// SPDX-License-Identifier: MIT OR Apache-2.0
// The v3 test vectors for the Solidity verifiers (fixtures.ts): deterministic, equal to the files in
// contracts/test/fixtures/sigma/v3/, each valid as flagged; the transcript recomputed literally from
// the vectors' bytes as docs/PROTOCOL.md §2.1 states it, and every equation of a valid vector holds
// on its own. With TP_WRITE_FIXTURES=1 the files are written first.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { type G1, G, R, decode, msm } from './group';
import { verifyBlind, verifyReencrypt, verifyShares } from './sigma';
import { SIGMA_V3_FIXTURE_DIR, SIGMA_V3_FIXTURE_FILES, sigmaV3FixtureTexts, writeSigmaV3Fixtures } from './fixtures';

// ------------------------------------------------------------------ literal helpers (no library transcript)

const bytes = (h: string): Uint8Array => {
  if (!/^0x([0-9a-f]{2})*$/.test(h)) throw new Error(`not hex: ${h.slice(0, 20)}`);
  return Uint8Array.from(h.slice(2).match(/../g) ?? [], (x) => parseInt(x, 16));
};
const big = (b: Uint8Array): bigint => BigInt('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));
const hexOf = (b: Uint8Array): string => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const H = (...parts: Uint8Array[]): Uint8Array => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return keccak_256(all);
};
/** Ch(st, k) = (keccak256(st ‖ uint8(2k)) ‖ keccak256(st ‖ uint8(2k+1))) mod r. */
const Ch = (st: Uint8Array, k: number): bigint => ((big(H(st, Uint8Array.of(2 * k))) << 256n) | big(H(st, Uint8Array.of(2 * k + 1)))) % R;
/** A concatenation of 128-byte points, split. */
const chunks = (h: string): Uint8Array[] => {
  const b = bytes(h);
  return Array.from({ length: b.length / 128 }, (_, i) => b.subarray(128 * i, 128 * (i + 1)));
};
const P = (h: string | Uint8Array): G1 => decode(typeof h === 'string' ? bytes(h) : h);
const S = (h: string): bigint => big(bytes(h));
const isO = (terms: Array<[G1, bigint]>): boolean => msm(terms.map((t) => t[0]), terms.map((t) => t[1])).is0();
const tagOf = (s: string): string => hexOf(keccak_256(new TextEncoder().encode(s)));

interface Vec {
  name: string;
  valid: boolean;
  statement: Record<string, string>;
  proof: Record<string, string> & { z: string | string[] };
  transcript: { st: string; rho?: string[]; c: string; beta: string };
}
type File = { tag: string; vectors: Vec[] };

const texts = sigmaV3FixtureTexts();
const fx = Object.fromEntries(SIGMA_V3_FIXTURE_FILES.map((f) => [f, JSON.parse(texts[f]) as File])) as Record<
  (typeof SIGMA_V3_FIXTURE_FILES)[number],
  File
>;

beforeAll(async () => {
  if (process.env.TP_WRITE_FIXTURES === '1') {
    for (const path of await writeSigmaV3Fixtures()) console.log('wrote', path);
  }
});

describe('v3 fixtures', () => {
  it('are deterministic and equal to the files in contracts/test/fixtures/sigma/v3/', () => {
    expect(sigmaV3FixtureTexts()).toEqual(texts);
    for (const f of SIGMA_V3_FIXTURE_FILES) {
      const path = fileURLToPath(new URL(f, SIGMA_V3_FIXTURE_DIR));
      expect(existsSync(path), `${path} missing: run with TP_WRITE_FIXTURES=1`).toBe(true);
      expect(readFileSync(path, 'utf8') === texts[f], `${path} stale: run with TP_WRITE_FIXTURES=1`).toBe(true);
    }
  });

  it('shares.json: literal transcript; valid as flagged', () => {
    const file = fx['shares.json'];
    expect(file.tag).toBe(tagOf('TrustPoker/v3/shares'));
    expect(file.vectors.map((v) => v.valid)).toEqual([true, true, false, true]);
    for (const v of file.vectors) {
      const c1 = chunks(v.statement.c1!);
      const d = chunks(v.statement.d!);
      const st = H(bytes(file.tag), bytes(v.statement.P!), ...c1.flatMap((c, k) => [c, d[k]!]));
      expect(hexOf(st)).toBe(v.transcript.st);
      const rho = c1.map((_, k) => Ch(st, k + 1));
      expect(rho.map((x) => '0x' + x.toString(16).padStart(64, '0'))).toEqual(v.transcript.rho);
      const st1 = H(st, bytes(v.proof.T0!), bytes(v.proof.T1!));
      const c = Ch(st1, 0);
      const z = S(v.proof.z as string);
      const beta = Ch(H(st1, bytes(v.proof.z as string)), 0);
      expect([c, beta]).toEqual([S(v.transcript.c), S(v.transcript.beta)]);
      const proof = { T0: P(v.proof.T0!), T1: P(v.proof.T1!), z };
      expect(verifyShares(P(v.statement.P!), c1.map(P), d.map(P), proof), v.name).toBe(v.valid);
      const eqs = [
        isO([
          [G, z],
          [proof.T0, -1n],
          [P(v.statement.P!), -c],
        ]),
        isO([[proof.T1, -1n], ...c1.flatMap((ck, k): Array<[G1, bigint]> => [[P(ck), z * rho[k]!], [P(d[k]!), -c * rho[k]!]])]),
      ];
      expect(eqs.every(Boolean), v.name).toBe(v.valid);
    }
  });

  it('reencrypt.json: literal transcript; valid as flagged; R_k = c2_k − acc_k', () => {
    const file = fx['reencrypt.json'];
    expect(file.tag).toBe(tagOf('TrustPoker/v3/reencrypt'));
    expect(file.vectors.map((v) => v.valid)).toEqual([true, false, false, true]);
    const order = ['pk', 'J', 'c1_1', 'R_1', 'H1_1', 'H2_1', 'c1_2', 'R_2', 'H1_2', 'H2_2'];
    for (const v of file.vectors) {
      const s = v.statement;
      const p = v.proof as Record<string, string>;
      expect(Object.keys(s)).toEqual(order);
      const st = H(bytes(file.tag), ...order.map((k) => bytes(s[k]!)));
      expect(hexOf(st)).toBe(v.transcript.st);
      const st1 = H(st, ...['T0', 'T1_1', 'T2_1', 'T1_2', 'T2_2'].map((k) => bytes(p[k]!)));
      const c = Ch(st1, 0);
      const beta = Ch(H(st1, bytes(p.z!), bytes(p.z_1!), bytes(p.z_2!)), 0);
      expect([c, beta]).toEqual([S(v.transcript.c), S(v.transcript.beta)]);
      const sp = Object.fromEntries(Object.entries(s).map(([k, h]) => [k, P(h)])) as Record<string, G1>;
      const pp = { T0: P(p.T0!), T1_1: P(p.T1_1!), T2_1: P(p.T2_1!), T1_2: P(p.T1_2!), T2_2: P(p.T2_2!), z: S(p.z!), z_1: S(p.z_1!), z_2: S(p.z_2!) };
      expect(verifyReencrypt(sp as never, pp), v.name).toBe(v.valid);
      const eqs = [
        isO([
          [G, pp.z],
          [pp.T0, -1n],
          [sp.pk!, -c],
        ]),
        isO([
          [G, pp.z_1],
          [pp.T1_1, -1n],
          [sp.H1_1!, -c],
        ]),
        isO([
          [sp.J!, pp.z_1],
          [sp.c1_1!, -pp.z],
          [pp.T2_1, -1n],
          [sp.H2_1!, -c],
          [sp.R_1!, c],
        ]),
        isO([
          [G, pp.z_2],
          [pp.T1_2, -1n],
          [sp.H1_2!, -c],
        ]),
        isO([
          [sp.J!, pp.z_2],
          [sp.c1_2!, -pp.z],
          [pp.T2_2, -1n],
          [sp.H2_2!, -c],
          [sp.R_2!, c],
        ]),
      ];
      expect(eqs.every(Boolean), v.name).toBe(v.valid);
      const src = (v as unknown as { source?: Record<string, string> }).source;
      if (src) {
        expect(P(src.c2_1!).subtract(P(src.acc_1!)).equals(sp.R_1!)).toBe(true);
        expect(P(src.c2_2!).subtract(P(src.acc_2!)).equals(sp.R_2!)).toBe(true);
      }
    }
  });

  it('blind.json: literal transcript; valid as flagged; Δ = X − T', () => {
    const file = fx['blind.json'];
    expect(file.tag).toBe(tagOf('TrustPoker/v3/blind'));
    expect(file.vectors.map((v) => v.valid)).toEqual([true, true, false, false]);
    for (const v of file.vectors) {
      const [d1, d2, b1, b2] = ['delta1', 'delta2', 'B1', 'B2'].map((k) => chunks(v.statement[k]!));
      const [u1, u2] = [chunks(v.proof.U1!), chunks(v.proof.U2!)];
      const zs = v.proof.z as string[];
      const q = d1!.length;
      expect([d2!.length, b1!.length, b2!.length, u1.length, u2.length, zs.length]).toEqual(Array(6).fill(q));
      const st = H(bytes(file.tag), ...d1!.flatMap((_, j) => [d1![j]!, d2![j]!, b1![j]!, b2![j]!]));
      expect(hexOf(st)).toBe(v.transcript.st);
      const st1 = H(st, ...u1.flatMap((_, j) => [u1[j]!, u2[j]!]));
      const c = Ch(st1, 0);
      const beta = Ch(H(st1, ...zs.map(bytes)), 0);
      expect([c, beta]).toEqual([S(v.transcript.c), S(v.transcript.beta)]);
      const delta = d1!.map((_, j) => ({ c1: P(d1![j]!), c2: P(d2![j]!) }));
      const B = b1!.map((_, j) => ({ c1: P(b1![j]!), c2: P(b2![j]!) }));
      const proof = { U1: u1.map(P), U2: u2.map(P), z: zs.map(S) };
      expect(verifyBlind(delta, B, proof), v.name).toBe(v.valid);
      const eqs = delta.flatMap((D, j) => [
        isO([
          [D.c1, proof.z[j]!],
          [proof.U1[j]!, -1n],
          [B[j]!.c1, -c],
        ]),
        isO([
          [D.c2, proof.z[j]!],
          [proof.U2[j]!, -1n],
          [B[j]!.c2, -c],
        ]),
      ]);
      expect(eqs.every(Boolean), v.name).toBe(v.valid);
      const src = (v as unknown as { source?: Record<string, string> }).source;
      if (src) {
        const [x1, x2, t1, t2] = ['X1', 'X2', 'T1', 'T2'].map((k) => chunks(src[k]!).map(P));
        for (let j = 0; j < q; j++) {
          expect(x1![j]!.subtract(t1![j]!).equals(delta[j]!.c1)).toBe(true);
          expect(x2![j]!.subtract(t2![j]!).equals(delta[j]!.c2)).toBe(true);
        }
      }
    }
  });
});
