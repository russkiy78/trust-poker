// SPDX-License-Identifier: MIT OR Apache-2.0
// The Σ-proofs: share proof (§2.3), hole re-encryption (§2.5), blinded differences (§2.8), the
// escrow complaint proof (§2.9) with the escrow pad (§6.13), and the plaintext-equality test of the
// exclusion (§9.3).
import { describe, expect, it } from 'vitest';
import type { Ct } from './bgshuffle';
import { type G1, G, O, R, mul, mulG, randomScalar } from './group';
import {
  type BlindProofT,
  type DleqProofT,
  type ReencryptStatementT,
  MAX_SHARE_CARDS,
  blindDifferences,
  difference,
  escrowPad,
  petEqual,
  petOpen,
  proveBlind,
  proveComplaint,
  proveReencrypt,
  proveShares,
  reencryptHoles,
  verifyBlind,
  verifyComplaint,
  verifyReencrypt,
  verifyShares,
} from './sigma';

const card = (k: number): G1 => mulG(BigInt(k));
const sum = (ps: readonly G1[]): G1 => ps.reduce((a, p) => a.add(p), O);
const enc = (M: G1, J: G1, rho: bigint = randomScalar()): Ct => ({ c1: mulG(rho), c2: M.add(mul(J, rho)) });
const decrypt = (ct: Ct, sks: readonly bigint[]): G1 => ct.c2.subtract(sum(sks.map((s) => mul(ct.c1, s))));
const cardOf = (M: G1): number => {
  for (let k = 1; k <= 52; k++) if (M.equals(card(k))) return k;
  return -1;
};
const bump = (s: bigint): bigint => (s + 1n) % R;

// ------------------------------------------------------------------ §2.3

describe('share proof v3 (§2.3)', () => {
  const sk = randomScalar();
  const P = mulG(sk);
  const c1 = Array.from({ length: 5 }, () => mulG(randomScalar()));
  const { d, proof } = proveShares(P, sk, c1);

  it('honest proof verifies, for 1 and for the most cards', () => {
    expect(d.every((dk, k) => dk.equals(mul(c1[k]!, sk)))).toBe(true);
    expect(verifyShares(P, c1, d, proof)).toBe(true);
    const one = proveShares(P, sk, c1.slice(0, 1));
    expect(verifyShares(P, c1.slice(0, 1), one.d, one.proof)).toBe(true);
    const many = Array.from({ length: MAX_SHARE_CARDS }, () => mulG(randomScalar()));
    const all = proveShares(P, sk, many);
    expect(verifyShares(P, many, all.d, all.proof)).toBe(true);
    expect(() => proveShares(P, sk, [])).toThrow();
    expect(() => proveShares(P, sk, [...many, G])).toThrow();
    expect(verifyShares(P, [...many, G], [...all.d, mul(G, sk)], all.proof)).toBe(false);
  });
  it('every statement element changed is rejected', () => {
    expect(verifyShares(P.add(G), c1, d, proof)).toBe(false);
    for (let k = 0; k < c1.length; k++) {
      const c1x = c1.slice();
      c1x[k] = c1x[k]!.add(G);
      expect(verifyShares(P, c1x, d, proof)).toBe(false);
      const dx = d.slice();
      dx[k] = dx[k]!.add(G);
      expect(verifyShares(P, c1, dx, proof)).toBe(false);
    }
    expect(verifyShares(P, [c1[1]!, c1[0]!, ...c1.slice(2)], [d[1]!, d[0]!, ...d.slice(2)], proof)).toBe(false);
    expect(verifyShares(P, c1.slice(0, 4), d.slice(0, 4), proof)).toBe(false);
    expect(verifyShares(P, c1, d.slice(0, 4), proof)).toBe(false);
  });
  it('every proof element changed is rejected; z ≥ r rejected', () => {
    const bad: DleqProofT[] = [
      { ...proof, T0: proof.T0.add(G) },
      { ...proof, T1: proof.T1.add(G) },
      { ...proof, z: bump(proof.z) },
      { ...proof, z: proof.z + R },
      { ...proof, z: -1n },
    ];
    for (const p of bad) expect(verifyShares(P, c1, d, p)).toBe(false);
  });
  it('a wrong witness is rejected (another key; one share of another key)', () => {
    const other = proveShares(P, sk + 1n, c1); // P ≠ (sk+1)·G
    expect(verifyShares(P, c1, other.d, other.proof)).toBe(false);
    const dx = d.slice();
    dx[2] = mul(c1[2]!, sk + 1n);
    expect(verifyShares(P, c1, dx, proof)).toBe(false);
  });
});

// ------------------------------------------------------------------ §2.5

describe('hole re-encryption (§2.5)', () => {
  // Four participants; seat 1 holds cards 17 and 40 of the first deck; seat 2 failed, so the new
  // deck's holders are seats 0, 1, 3 (§9.1).
  const sks = Array.from({ length: 4 }, () => randomScalar());
  const pks = sks.map(mulG);
  const J = sum(pks);
  const me = 1;
  const holders = [0, 1, 3];
  const J2 = sum(holders.map((i) => pks[i]!));
  const cards = [17, 40] as const;
  const cts: [Ct, Ct] = [enc(card(cards[0]), J), enc(card(cards[1]), J)];
  const accOf = (ct: Ct): G1 => sum(sks.flatMap((s, i) => (i === me ? [] : [mul(ct.c1, s)])));
  const acc: [G1, G1] = [accOf(cts[0]), accOf(cts[1])];
  const { H, statement: st, proof } = reencryptHoles(sks[me]!, cts, acc, J2);

  it('honest proof verifies; the new ciphertexts decrypt under J′ to the same cards', () => {
    expect(verifyReencrypt(st, proof)).toBe(true);
    expect(st.pk.equals(pks[me]!)).toBe(true);
    expect(st.R_1.equals(cts[0].c2.subtract(acc[0]))).toBe(true);
    const holderSks = holders.map((i) => sks[i]!);
    expect(cardOf(decrypt(H[0], holderSks))).toBe(cards[0]);
    expect(cardOf(decrypt(H[1], holderSks))).toBe(cards[1]);
    expect(cardOf(decrypt(cts[0], sks))).toBe(cards[0]);
    // Not under the old key nor without a holder's key.
    expect(cardOf(decrypt(H[0], sks))).toBe(-1);
    expect(cardOf(decrypt(H[0], holderSks.slice(1)))).toBe(-1);
  });
  it('ρ is fresh: two re-encryptions differ and both verify', () => {
    const again = reencryptHoles(sks[me]!, cts, acc, J2);
    expect(again.H[0].c1.equals(H[0].c1)).toBe(false);
    expect(again.H[1].c2.equals(H[1].c2)).toBe(false);
    expect(verifyReencrypt(again.statement, again.proof)).toBe(true);
    expect(verifyReencrypt(again.statement, proof)).toBe(false);
  });
  it('every statement element changed is rejected', () => {
    for (const key of Object.keys(st) as (keyof ReencryptStatementT)[]) {
      expect(verifyReencrypt({ ...st, [key]: st[key].add(G) }, proof), key).toBe(false);
    }
    // The two cards swapped.
    const swapped: ReencryptStatementT = {
      ...st,
      c1_1: st.c1_2,
      R_1: st.R_2,
      H1_1: st.H1_2,
      H2_1: st.H2_2,
      c1_2: st.c1_1,
      R_2: st.R_1,
      H1_2: st.H1_1,
      H2_2: st.H2_1,
    };
    expect(verifyReencrypt(swapped, proof)).toBe(false);
    // The old key instead of J′.
    expect(verifyReencrypt({ ...st, J }, proof)).toBe(false);
  });
  it('every proof element changed is rejected; z ≥ r rejected', () => {
    const points = ['T0', 'T1_1', 'T2_1', 'T1_2', 'T2_2'] as const;
    const scalars = ['z', 'z_1', 'z_2'] as const;
    for (const k of points) expect(verifyReencrypt(st, { ...proof, [k]: proof[k].add(G) }), k).toBe(false);
    for (const k of scalars) {
      expect(verifyReencrypt(st, { ...proof, [k]: bump(proof[k]) }), k).toBe(false);
      expect(verifyReencrypt(st, { ...proof, [k]: proof[k] + R }), `${k} + r`).toBe(false);
      expect(verifyReencrypt(st, { ...proof, [k]: -1n }), `${k} < 0`).toBe(false);
    }
  });
  it('a wrong witness is rejected: another card, another key, another ρ', () => {
    const sk = sks[me]!;
    const rho: [bigint, bigint] = [randomScalar(), randomScalar()];
    const build = (w: bigint, M1shift: G1 = O): ReencryptStatementT => {
      const R_1 = cts[0].c2.subtract(acc[0]);
      const R_2 = cts[1].c2.subtract(acc[1]);
      return {
        pk: pks[me]!,
        J: J2,
        c1_1: cts[0].c1,
        R_1,
        H1_1: mulG(rho[0]),
        H2_1: R_1.subtract(mul(cts[0].c1, w)).add(mul(J2, rho[0])).add(M1shift),
        c1_2: cts[1].c1,
        R_2,
        H1_2: mulG(rho[1]),
        H2_2: R_2.subtract(mul(cts[1].c1, w)).add(mul(J2, rho[1])),
      };
    };
    // Control: the same construction with the true witness verifies.
    expect(verifyReencrypt(build(sk), proveReencrypt(build(sk), sk, rho))).toBe(true);
    // Another card: H_1 holds card 18 instead of 17.
    const otherCard = build(sk, G);
    expect(cardOf(decrypt({ c1: otherCard.H1_1, c2: otherCard.H2_1 }, holders.map((i) => sks[i]!)))).toBe(cards[0] + 1);
    expect(verifyReencrypt(otherCard, proveReencrypt(otherCard, sk, rho))).toBe(false);
    // Another key: the ciphertexts built and proven with sk′ against the seat's pk.
    const otherKey = build(sk + 1n);
    expect(verifyReencrypt(otherKey, proveReencrypt(otherKey, sk + 1n, rho))).toBe(false);
    expect(verifyReencrypt(otherKey, proveReencrypt(otherKey, sk, rho))).toBe(false);
    // Another ρ in the proof than in the ciphertexts.
    expect(verifyReencrypt(build(sk), proveReencrypt(build(sk), sk, [rho[0], bump(rho[1])]))).toBe(false);
  });
});

// ------------------------------------------------------------------ §2.8 and §9.3

describe('blinded differences (§2.8) and the exclusion test (§9.3)', () => {
  // Three holders of the new deck; candidates hold cards 5, 17, 9; targets: two re-encrypted hole
  // cards (17, 40) and the board card 9 as (O, M_9).
  const sks = Array.from({ length: 3 }, () => randomScalar());
  const pks = sks.map(mulG);
  const J = sum(pks);
  const candidates = [5, 17, 9].map((k) => enc(card(k), J));
  const targets: Ct[] = [enc(card(17), J), enc(card(40), J), { c1: O, c2: card(9) }];
  const pairs = candidates.flatMap((X, k) => targets.map((T, t) => ({ k, t, delta: difference(X, T) })));
  const delta = pairs.map((p) => p.delta);
  const equal = pairs.map((p) => [5, 17, 9][p.k] === [17, 40, 9][p.t]);

  it('difference is componentwise', () => {
    const X = candidates[0]!;
    const T = targets[0]!;
    const D = difference(X, T);
    expect(D.c1.add(T.c1).equals(X.c1)).toBe(true);
    expect(D.c2.add(T.c2).equals(X.c2)).toBe(true);
    expect(difference(X, X).c1.is0() && difference(X, X).c2.is0()).toBe(true);
  });

  it('every holder blinds and proves; the opened sums show exactly the equal pairs', () => {
    const blinds = sks.map(() => blindDifferences(delta));
    for (const b of blinds) expect(verifyBlind(delta, b.B, b.proof)).toBe(true);
    // S_kt = Σ B_kt over the holders.
    const S: Ct[] = delta.map((_, j) => ({ c1: sum(blinds.map((b) => b.B[j]!.c1)), c2: sum(blinds.map((b) => b.B[j]!.c2)) }));
    // Openings e = sk_i·S1 with share proofs (§2.3, P = pk_i, c1 = S1).
    const S1 = S.map((s) => s.c1);
    const opens = sks.map((sk, i) => {
      const o = proveShares(pks[i]!, sk, S1);
      expect(verifyShares(pks[i]!, S1, o.d, o.proof)).toBe(true);
      return o.d;
    });
    const result = S.map((s, j) => petEqual(s.c2, opens.map((d) => d[j]!)));
    expect(result).toEqual(equal);
    expect(equal.filter(Boolean).length).toBe(2); // 17 = 17, 9 = 9
    // A different pair opens to a non-identity point; a missing opening leaves it non-identity.
    const j = equal.indexOf(false);
    expect(petOpen(S[j]!.c2, opens.map((d) => d[j]!)).is0()).toBe(false);
    const je = equal.indexOf(true);
    expect(petOpen(S[je]!.c2, opens.map((d) => d[je]!)).is0()).toBe(true);
    expect(petEqual(S[je]!.c2, opens.slice(1).map((d) => d[je]!))).toBe(false);
  });

  it('fresh secrets: blinding the same differences twice gives different B', () => {
    const a = blindDifferences(delta.slice(0, 2));
    const b = blindDifferences(delta.slice(0, 2));
    expect(a.B[0]!.c1.equals(b.B[0]!.c1)).toBe(false);
    expect(a.B[1]!.c2.equals(b.B[1]!.c2)).toBe(false);
  });

  const q = 3;
  const d3 = delta.slice(0, q);
  const { B, proof } = blindDifferences(d3);

  it('q = 1 and q = all pairs verify', () => {
    expect(verifyBlind(d3, B, proof)).toBe(true);
    const one = blindDifferences(delta.slice(4, 5));
    expect(verifyBlind(delta.slice(4, 5), one.B, one.proof)).toBe(true);
    expect(() => blindDifferences([])).toThrow();
    expect(verifyBlind([], [], { U1: [], U2: [], z: [] })).toBe(false);
  });
  it('every statement element changed is rejected', () => {
    for (let j = 0; j < q; j++) {
      for (const comp of ['c1', 'c2'] as const) {
        const dx = d3.map((D) => ({ ...D }));
        dx[j]![comp] = dx[j]![comp].add(G);
        expect(verifyBlind(dx, B, proof), `Δ${comp}_${j}`).toBe(false);
        const Bx = B.map((b) => ({ ...b }));
        Bx[j]![comp] = Bx[j]![comp].add(G);
        expect(verifyBlind(d3, Bx, proof), `B${comp}_${j}`).toBe(false);
      }
    }
    // Pairs reordered (statement and proof together), a pair dropped, components swapped.
    const perm = [1, 0, 2];
    const reordered: BlindProofT = { U1: perm.map((i) => proof.U1[i]!), U2: perm.map((i) => proof.U2[i]!), z: perm.map((i) => proof.z[i]!) };
    expect(verifyBlind(perm.map((i) => d3[i]!), perm.map((i) => B[i]!), reordered)).toBe(false);
    expect(verifyBlind(d3.slice(0, 2), B.slice(0, 2), { U1: proof.U1.slice(0, 2), U2: proof.U2.slice(0, 2), z: proof.z.slice(0, 2) })).toBe(false);
    expect(verifyBlind(d3, B.slice(0, 2), proof)).toBe(false);
    const sw = (c: Ct): Ct => ({ c1: c.c2, c2: c.c1 });
    expect(verifyBlind(d3.map(sw), B.map(sw), { ...proof, U1: proof.U2, U2: proof.U1 })).toBe(false);
  });
  it('every proof element changed is rejected; z ≥ r rejected', () => {
    for (let j = 0; j < q; j++) {
      for (const key of ['U1', 'U2'] as const) {
        const px: BlindProofT = { U1: proof.U1.slice(), U2: proof.U2.slice(), z: proof.z.slice() };
        px[key][j] = px[key][j]!.add(G);
        expect(verifyBlind(d3, B, px), `${key}_${j}`).toBe(false);
      }
      for (const z of [bump(proof.z[j]!), proof.z[j]! + R, -1n]) {
        const px: BlindProofT = { ...proof, z: proof.z.slice() };
        px.z[j] = z;
        expect(verifyBlind(d3, B, px), `z_${j} = ${z}`).toBe(false);
      }
    }
    expect(verifyBlind(d3, B, { ...proof, z: proof.z.slice(0, 2) })).toBe(false);
  });
  it('a wrong witness is rejected: another a for one pair, or for one component', () => {
    const a = d3.map(() => randomScalar());
    const honest = d3.map((D, j) => ({ c1: mul(D.c1, a[j]!), c2: mul(D.c2, a[j]!) }));
    expect(verifyBlind(d3, honest, proveBlind(d3, honest, a))).toBe(true);
    // Pair 2 blinded with a′ but proven with a.
    const a2 = randomScalar();
    const otherPair = honest.slice();
    otherPair[1] = { c1: mul(d3[1]!.c1, a2), c2: mul(d3[1]!.c2, a2) };
    expect(verifyBlind(d3, otherPair, proveBlind(d3, otherPair, a))).toBe(false);
    // Pair 1: Δ1 with a, Δ2 with a′ (whichever secret the proof uses).
    const split = honest.slice();
    split[0] = { c1: mul(d3[0]!.c1, a[0]!), c2: mul(d3[0]!.c2, a2) };
    expect(verifyBlind(d3, split, proveBlind(d3, split, a))).toBe(false);
    expect(verifyBlind(d3, split, proveBlind(d3, split, [a2, a[1]!, a[2]!]))).toBe(false);
  });
});

// ------------------------------------------------------------------ §2.9, §6.13

describe('escrow complaint proof (§2.9) and escrow pad (§6.13)', () => {
  const skEnc = randomScalar();
  const E = mulG(skEnc);
  const B = mulG(randomScalar());
  const { K, proof } = proveComplaint(skEnc, B);

  it('honest proof verifies; K = sk_enc·B', () => {
    expect(K.equals(mul(B, skEnc))).toBe(true);
    expect(verifyComplaint(E, B, K, proof)).toBe(true);
  });

  it('every statement element changed is rejected', () => {
    expect(verifyComplaint(E.add(G), B, K, proof)).toBe(false);
    expect(verifyComplaint(E, B.add(G), K, proof)).toBe(false);
    expect(verifyComplaint(E, B, K.add(G), proof)).toBe(false);
  });

  it('every proof element changed is rejected; z ≥ r rejected', () => {
    expect(verifyComplaint(E, B, K, { ...proof, T0: proof.T0.add(G) } satisfies DleqProofT)).toBe(false);
    expect(verifyComplaint(E, B, K, { ...proof, T1: proof.T1.add(G) })).toBe(false);
    expect(verifyComplaint(E, B, K, { ...proof, z: bump(proof.z) })).toBe(false);
    expect(verifyComplaint(E, B, K, { ...proof, z: proof.z + R })).toBe(false);
  });

  it('a K made with another key does not verify', () => {
    const other = proveComplaint(randomScalar(), B);
    expect(verifyComplaint(E, B, other.K, other.proof)).toBe(false);
  });

  it('the pad depends on the sharing point, K and the commitments hash, not on how K was computed', () => {
    const ctx = new Uint8Array(32).fill(3);
    const aHash = new Uint8Array(32).fill(7);
    expect(escrowPad(ctx, 2, B, K, aHash)).toBe(escrowPad(ctx, 2, B, mul(B, skEnc), aHash));
    expect(escrowPad(ctx, 2, B, K, aHash)).not.toBe(escrowPad(ctx, 3, B, K, aHash));
    expect(escrowPad(ctx, 2, B, K, aHash)).not.toBe(escrowPad(ctx, 2, B, K.add(G), aHash));
    expect(escrowPad(ctx, 2, B, K, aHash)).not.toBe(escrowPad(ctx, 2, B, K, new Uint8Array(32)));
    expect(() => escrowPad(new Uint8Array(31), 2, B, K, aHash)).toThrow(/ctx/);
    expect(() => escrowPad(ctx, 0, B, K, aHash)).toThrow(/sharing point/);
  });
});
