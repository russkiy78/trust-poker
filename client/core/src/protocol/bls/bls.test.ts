// SPDX-License-Identifier: MIT OR Apache-2.0
// BLS12-381 protocol primitives: RFC 9380 vectors, D0, key and share proofs, the Bayer–Groth
// shuffle (honest and cheating provers). The share, re-encryption and blinding proofs (§2.3, §2.5,
// §2.8): sigma.test.ts.
import { describe, expect, it } from 'vitest';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { G, O, R, decode, encode, fromAbi, mul, mulG, randomScalar, toAbi } from './group';
import { keccak } from './transcript';
import { proveKey, proveShares, verifyKey, verifyShares } from './sigma.ts';
import {
  type Ct,
  PROOF_BYTES,
  commitmentKey,
  deckHash,
  encodeDeck,
  initialDeck,
  shuffleOffline,
  shuffleProve,
  shuffleVerify,
} from './bgshuffle.ts';

const hex = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex');
const ctx = keccak(new TextEncoder().encode('ctx'));

describe('group', () => {
  it('RFC 9380 J.9.1 vector', () => {
    const P = (bls12_381.G1 as any)
      .hashToCurve(new TextEncoder().encode('abc'), { DST: 'QUUX-V01-CS02-with-BLS12381G1_XMD:SHA-256_SSWU_RO_' })
      .toAffine();
    expect(P.x.toString(16).padStart(96, '0')).toBe(
      '03567bc5ef9c690c2ab2ecdf6a96ef1c139cc0b2f284dca0a9a7943388a49a3aee664ba5379a7655d3c68900be2f6903',
    );
  });
  it('ABI form round-trips; non-subgroup points are rejected', () => {
    const p = mulG(12345n);
    expect(fromAbi(toAbi(p)).equals(p)).toBe(true);
    expect(decode(encode(O)).is0()).toBe(true);
    const Fp = (bls12_381.G1.Point as any).Fp;
    for (let x = 1n; x < 50n; x++) {
      let y: bigint;
      try {
        y = Fp.sqrt(Fp.add(Fp.mul(Fp.sqr(x), x), 4n));
      } catch {
        continue;
      }
      expect(() => fromAbi({ xHi: x >> 256n, xLo: x & ((1n << 256n) - 1n), yHi: y >> 256n, yLo: y & ((1n << 256n) - 1n) })).toThrow();
      return;
    }
    throw new Error('no test point');
  });
  it('D0 = DeckHash(deck_0) (protocol §1)', () => {
    expect(hex(deckHash(initialDeck()))).toBe('0xc5880d132b9ae2bcd415380c6da43ba4140b60085ea57c6e6506273975e3a4c4');
    expect(encodeDeck(initialDeck()).length).toBe(13312);
  });
});

describe('Σ-proofs', () => {
  it('key proof: valid; other ctx, other key, tampered z rejected', () => {
    const sk = randomScalar();
    const pk = mulG(sk);
    const pr = proveKey(ctx, sk);
    expect(verifyKey(ctx, pk, pr)).toBe(true);
    expect(verifyKey(keccak(ctx), pk, pr)).toBe(false);
    expect(verifyKey(ctx, mulG(sk + 1n), pr)).toBe(false);
    expect(verifyKey(ctx, pk, { ...pr, z: (pr.z + 1n) % R })).toBe(false);
    expect(verifyKey(ctx, pk, { ...pr, z: pr.z + R })).toBe(false);
  });
  it('share proof: valid; a wrong share is rejected', () => {
    const sk = randomScalar();
    const c1 = Array.from({ length: 7 }, () => mulG(randomScalar()));
    const { d, proof } = proveShares(mulG(sk), sk, c1);
    expect(verifyShares(mulG(sk), c1, d, proof)).toBe(true);
    const bad = d.slice();
    bad[3] = bad[3]!.add(G);
    expect(verifyShares(mulG(sk), c1, bad, proof)).toBe(false);
  });
});

describe('Bayer–Groth shuffle', () => {
  const sk = randomScalar();
  const J = mulG(sk);
  const deck0 = initialDeck();
  const r1 = shuffleProve(ctx, deck0, shuffleOffline(J));
  it('commitment key has 53 distinct points', () => {
    const ck = commitmentKey();
    expect(ck.length).toBe(53);
    expect(new Set(ck.map((p) => hex(encode(p)))).size).toBe(53);
  });
  it('honest rounds verify and decrypt to a permutation', () => {
    expect(r1.proof.length).toBe(PROOF_BYTES);
    expect(shuffleVerify(ctx, J, deck0, r1.deckOut, r1.proof)).toBe(true);
    const r2 = shuffleProve(ctx, r1.deckOut, shuffleOffline(J));
    expect(shuffleVerify(ctx, J, r1.deckOut, r2.deckOut, r2.proof)).toBe(true);
    const ids = r2.deckOut.map((c) => {
      const M = c.c2.subtract(mul(c.c1, sk));
      for (let k = 1; k <= 52; k++) if (M.equals(mulG(BigInt(k)))) return k;
      return -1;
    });
    expect(ids.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 52 }, (_, i) => i + 1));
  });
  it('rejects another ctx, J or deck, and cheating provers', () => {
    expect(shuffleVerify(keccak(ctx), J, deck0, r1.deckOut, r1.proof)).toBe(false);
    expect(shuffleVerify(ctx, mul(J, 2n), deck0, r1.deckOut, r1.proof)).toBe(false);
    const swapped = [r1.deckOut[1]!, r1.deckOut[0]!, ...r1.deckOut.slice(2)];
    expect(shuffleVerify(ctx, J, deck0, swapped, r1.proof)).toBe(false);
    const cheats: Array<(d: Ct[]) => Ct[]> = [
      (d) => [{ c1: d[0]!.c1, c2: d[0]!.c2.add(G) }, ...d.slice(1)],
      (d) => [{ c1: d[0]!.c1.add(G), c2: d[0]!.c2 }, ...d.slice(1)],
      (d) => [{ c1: mulG(7n), c2: G.add(mul(J, 7n)) }, ...d.slice(1)],
    ];
    for (const tamperOut of cheats) {
      const r = shuffleProve(ctx, deck0, shuffleOffline(J), randomScalar, { unsafe: true, tamperOut });
      expect(shuffleVerify(ctx, J, deck0, r.deckOut, r.proof)).toBe(false);
    }
    const off = shuffleOffline(J);
    const perm = off.perm.slice();
    perm[1] = perm[0]!;
    const np = shuffleProve(ctx, deck0, shuffleOffline(J, randomScalar, perm, off.rho), randomScalar, { unsafe: true });
    expect(shuffleVerify(ctx, J, deck0, np.deckOut, np.proof)).toBe(false);
  });
});
