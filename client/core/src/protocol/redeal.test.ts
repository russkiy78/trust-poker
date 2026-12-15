// SPDX-License-Identifier: MIT OR Apache-2.0
// A new deck in the chain's struct form (PROTOCOL §2.5, §2.8, §9): the hole re-encryption, the
// exclusion's targets, pair layout, blinds and openings, each accepted for its statement only.
import { describe, expect, it } from 'vitest';
import { crypto, fromChainPoint as fromChain, toChainPoint } from './crypto';
import { randomScalar } from './random';
import {
  MAX_EXCLUSION_PAIRS,
  blindPairs,
  checkBlinds,
  checkOpenings,
  checkReencryption,
  exclusionDifferences,
  exclusionTargets,
  openPairs,
  pairIndex,
  reencryptHoleCards,
} from './redeal';

const c = crypto();

/** A first-deck hole card of the holder `sk` among keys `all`: card `id`, the others' shares in acc. */
function holeCard(id: number, sk: bigint, all: bigint[]) {
  const J0 = all.reduce((a, k) => c.add(a, c.mulG(k)), c.O);
  const rho = randomScalar();
  const c1 = c.mulG(rho);
  const acc = all.filter((k) => k !== sk).reduce((a, k) => c.add(a, c.mul(c1, k)), c.O);
  return { c1, c2: c.add(c.mulG(BigInt(id)), c.mul(J0, rho)), acc };
}

describe('hole re-encryption (§2.5, §9.2)', () => {
  const keys = [randomScalar(), randomScalar(), randomScalar()];
  const [a, b] = keys as [bigint, bigint, bigint];
  const J = c.add(c.mulG(a), c.mulG(b));
  const holes = [holeCard(12, a, keys), holeCard(40, a, keys)] as const;

  it('re-encrypts the own cards under the new key; the proof holds for that statement only', () => {
    const r = reencryptHoleCards(c, a, holes, J);
    expect(checkReencryption(c.mulG(a), J, holes, r.holeH1, r.holeH2, r.proof)).toBe(true);
    // The holders of the new deck open the cards.
    const open = (k: 0 | 1) => c.sub(fromChain(r.holeH2[k]), c.mul(fromChain(r.holeH1[k]), a + b));
    expect(c.eq(open(0), c.mulG(12n))).toBe(true);
    expect(c.eq(open(1), c.mulG(40n))).toBe(true);
    expect(checkReencryption(c.mulG(b), J, holes, r.holeH1, r.holeH2, r.proof)).toBe(false);
    expect(checkReencryption(c.mulG(a), c.mulG(a), holes, r.holeH1, r.holeH2, r.proof)).toBe(false);
    expect(checkReencryption(c.mulG(a), J, [holes[1], holes[0]], r.holeH1, r.holeH2, r.proof)).toBe(false);
    expect(checkReencryption(c.mulG(a), J, holes, [r.holeH1[1], r.holeH1[0]], r.holeH2, r.proof)).toBe(false);
    expect(checkReencryption(c.mulG(a), J, holes, r.holeH1, r.holeH2, { ...r.proof, z: r.proof.z + 1n })).toBe(false);
  });

  it('refuses an identity key and a key out of range', () => {
    expect(() => reencryptHoleCards(c, a, holes, c.O)).toThrow(/identity/);
    expect(() => reencryptHoleCards(c, 0n, holes, J)).toThrow(/sk/);
  });
});

describe('exclusion (§9.3)', () => {
  it('targets: the re-encrypted hole cards, then (O, M) of every board card in board order', () => {
    const H1 = [c.mulG(1n), c.mulG(2n)];
    const H2 = [c.mulG(3n), c.mulG(4n)];
    const t = exclusionTargets(c, H1, H2, [17, 30, 44, 0, 0]);
    expect(t).toHaveLength(5);
    expect(c.eq(t[1]!.c2, H2[1]!)).toBe(true);
    expect(c.isZero(t[2]!.c1) && c.eq(t[2]!.c2, c.mulG(17n))).toBe(true);
    expect(c.eq(t[4]!.c2, c.mulG(44n))).toBe(true);
    expect(() => exclusionTargets(c, H1, H2.slice(1), [])).toThrow();
  });

  it('pairs are candidate-major within the pass', () => {
    expect(pairIndex(3, 0, 3, 7)).toBe(0);
    expect(pairIndex(4, 6, 3, 7)).toBe(13);
  });

  it('blinds and openings: Z = O exactly for a candidate equal to its target; proofs bind their statements', () => {
    const [a, b] = [randomScalar(), randomScalar()];
    const J = c.add(c.mulG(a), c.mulG(b));
    const enc = (id: number) => {
      const rho = randomScalar();
      return { c1: c.mulG(rho), c2: c.add(c.mulG(BigInt(id)), c.mul(J, rho)) };
    };
    const targets = [enc(5), enc(9), { c1: c.O, c2: c.mulG(17n) }];
    const candidates = [enc(9), enc(17), enc(23)];
    const delta = exclusionDifferences(candidates, targets);
    expect(delta).toHaveLength(9);
    const ba = blindPairs(delta);
    const bb = blindPairs(delta);
    expect(checkBlinds(delta, ba.b1, ba.b2, ba.proof)).toBe(true);
    expect(checkBlinds(delta, bb.b1, ba.b2, ba.proof)).toBe(false);
    expect(checkBlinds(delta.slice(1), ba.b1.slice(1), ba.b2.slice(1), ba.proof)).toBe(false);
    const S1 = ba.b1.map((x, k) => c.add(fromChain(x), fromChain(bb.b1[k]!)));
    const S2 = ba.b2.map((x, k) => c.add(fromChain(x), fromChain(bb.b2[k]!)));
    const oa = openPairs(c, a, S1);
    const ob = openPairs(c, b, S1);
    expect(checkOpenings(c.mulG(a), S1, oa.e, oa.proof)).toBe(true);
    expect(checkOpenings(c.mulG(b), S1, oa.e, oa.proof)).toBe(false);
    const Z = S2.map((s, k) => c.sub(c.sub(s, fromChain(oa.e[k]!)), fromChain(ob.e[k]!)));
    // Candidate 0 = target 1 (pair 1); candidate 1 = the board's 17 (pair 5); candidate 2 is clean.
    expect(Z.map((z, k) => (c.isZero(z) ? k : -1)).filter((k) => k >= 0)).toEqual([1, 5]);
  });

  it(`at most ${MAX_EXCLUSION_PAIRS} pairs per proof`, () => {
    const d = { c1: c.mulG(3n), c2: c.mulG(4n) };
    expect(() => blindPairs([])).toThrow();
    expect(() => blindPairs(Array.from({ length: MAX_EXCLUSION_PAIRS + 1 }, () => d))).toThrow();
    expect(() => openPairs(c, 5n, Array.from({ length: MAX_EXCLUSION_PAIRS + 1 }, () => d.c1))).toThrow();
    expect(toChainPoint(c.O)).toEqual({ xHi: 0n, xLo: 0n, yHi: 0n, yLo: 0n });
  });
});
