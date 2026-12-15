// SPDX-License-Identifier: MIT OR Apache-2.0
// Key escrow (PROTOCOL §6.13), recovery shares (§8.11) and complaints (§2.9). The contract side of
// the same encodings is exercised end to end by src/e2e/resilient.e2e.test.ts.
import { describe, expect, it } from 'vitest';
import { hexToBytes, type Hex } from 'viem';
import { verifyComplaint } from './bls/sigma';
import { R } from './constants';
import { crypto, fromChainPoint, toChainPoint } from './crypto';
import { proofContext } from './ctx';
import {
  buildKeyEscrow,
  complaintEvidence,
  escrowHash,
  escrowRecipients,
  evalPolynomial,
  lagrangeCoefficient,
  openEscrowShare,
  parseEscrow,
  recoverySecret,
  recoveryStatement,
  rosterIndexToSlot,
  shareCommitment,
  sharingPoint,
  slotToRosterIndex,
} from './escrow';
import { escrowPad } from './bls/sigma';
import { randomScalar } from './random';
import { checkShareBatch, shareBatch } from './shares';

const c = crypto();
const CORE = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;
const owner = (i: number) => `0x${(0xa0 + i).toString(16).padStart(40, '0')}` as const;
const ctxOf = (seat: number, handId = 1n): Hex => proofContext({ domain: 'escrow', chainId: 31337n, core: CORE, tableId: 1n, handId, seat, owner: owner(seat) });

/** A table of n seats (seat = roster index) with seat keys and hand keys. */
function table(n: number) {
  const encSk = Array.from({ length: n }, () => randomScalar());
  const sk = Array.from({ length: n }, () => randomScalar());
  return { n, encSk, encPk: encSk.map((k) => c.mulG(k)), sk, pk: sk.map((k) => c.mulG(k)) };
}

function escrowOf(t: ReturnType<typeof table>, i: number, opts: { coeffs?: bigint[] } = {}) {
  const encPks = escrowRecipients(t.n, i).map((r) => t.encPk[r.rosterIndex]!);
  return buildKeyEscrow(c, { ctxDealer: ctxOf(i), sk: t.sk[i]!, n: t.n, selfIndex: i, encPks, ...opts });
}

describe.each([3, 5, 9])('escrow, n = %i', (n) => {
  const t = table(n);

  it('lengths and ranges: A has n − 2 points, ct n − 1; ct < r', () => {
    const w = escrowOf(t, 1);
    expect(w.escrow.A).toHaveLength(n - 2);
    expect(w.escrow.ct).toHaveLength(n - 1);
    expect(w.escrow.ct.every((x) => x >= 0n && x < R)).toBe(true);
    expect(() => parseEscrow(w.escrow, n)).not.toThrow();
    expect(() => parseEscrow(w.escrow, n + 1)).toThrow(/lengths/);
  });

  it('every recipient opens its share, and s·G = P_ij = pk + Σ x^m A_m', () => {
    for (let i = 0; i < n; i++) {
      const w = escrowOf(t, i);
      const parsed = parseEscrow(w.escrow, n);
      for (const r of escrowRecipients(n, i)) {
        const s = openEscrowShare(c, { ctxDealer: ctxOf(i), pk: t.pk[i]!, escrow: parsed, dealer: i, me: r.rosterIndex, skEnc: t.encSk[r.rosterIndex]! });
        expect(s).toBe(w.shares[r.slot]);
        expect(c.eq(c.mulG(s!), shareCommitment(c, t.pk[i]!, parsed.A, r.x))).toBe(true);
      }
    }
  });

  it('a share is bound to its recipient, slot, dealer context and seat key', () => {
    const w = escrowOf(t, 0);
    const parsed = parseEscrow(w.escrow, n);
    const open = (args: Partial<Parameters<typeof openEscrowShare>[1]>) =>
      openEscrowShare(c, { ctxDealer: ctxOf(0), pk: t.pk[0]!, escrow: parsed, dealer: 0, me: 1, skEnc: t.encSk[1]!, ...args });
    expect(open({})).not.toBeNull();
    expect(open({ skEnc: t.encSk[2]! })).toBeNull(); // another seat key
    expect(open({ ctxDealer: ctxOf(0, 2n) })).toBeNull(); // another hand
    expect(open({ pk: t.pk[1]! })).toBeNull(); // another dealer key
  });

  it('recovery: Σ_j λ_j·s_dj = sk_d for every dropped seat, and the recovery shares sum to sk_d·c1', () => {
    const c1 = c.mulG(randomScalar());
    for (let d = 0; d < n; d++) {
      const w = escrowOf(t, d);
      let sum = 0n;
      let acc = c.O;
      for (const r of escrowRecipients(n, d)) {
        const lambda = lagrangeCoefficient(n, d, r.rosterIndex);
        sum = (sum + lambda * w.shares[r.slot]!) % R;
        acc = c.add(acc, c.mul(c1, recoverySecret(lambda, w.shares[r.slot]!)));
      }
      expect(sum).toBe(t.sk[d]);
      expect(c.eq(acc, c.mul(c1, t.sk[d]!))).toBe(true);
    }
  });

  it('recovery share batches prove w·G = λ_j·P_dj; the plain share s_dj does not prove it', () => {
    const d = n - 1;
    const w = escrowOf(t, d);
    const parsed = parseEscrow(w.escrow, n);
    const cards = [0, 1].map((index) => ({ index, c1: c.mulG(randomScalar()) }));
    for (const r of escrowRecipients(n, d)) {
      const stmt = recoveryStatement(c, { n, pk: t.pk[d]!, escrow: parsed, dropped: d, helper: r.rosterIndex, share: w.shares[r.slot]! });
      const b = shareBatch(c, stmt, cards);
      expect(checkShareBatch(stmt.P, cards.map((k) => k.c1), b)).toBe(true);
      const P1 = shareCommitment(c, t.pk[d]!, parsed.A, r.x);
      expect(checkShareBatch(P1, cards.map((k) => k.c1), b)).toBe(false);
      expect(() => shareBatch(c, { P: stmt.P, secret: w.shares[r.slot]! }, cards)).toThrow(/differs/);
    }
  });

  it('a wrong ct fails the recipient check; the complaint proves K = sk_enc·pk_dealer with the seat key', () => {
    const w = escrowOf(t, 2 % n);
    const dealer = 2 % n;
    const me = (dealer + 1) % n;
    const slot = rosterIndexToSlot(me, dealer);
    const bad = { ...w.escrow, ct: w.escrow.ct.map((x, k) => (k === slot ? (x + 1n) % R : x)) };
    const parsed = parseEscrow(bad, n);
    expect(openEscrowShare(c, { ctxDealer: ctxOf(dealer), pk: t.pk[dealer]!, escrow: parsed, dealer, me, skEnc: t.encSk[me]! })).toBeNull();
    // Other recipients are not affected.
    const other = escrowRecipients(n, dealer).find((r) => r.rosterIndex !== me)!;
    expect(openEscrowShare(c, { ctxDealer: ctxOf(dealer), pk: t.pk[dealer]!, escrow: parsed, dealer, me: other.rosterIndex, skEnc: t.encSk[other.rosterIndex]! })).not.toBeNull();
    // The complaint as the contract checks it: proof valid, and the share decrypted with K differs from P_ij.
    const pkD = t.pk[dealer]!;
    const { K, proof } = complaintEvidence(t.encSk[me]!, pkD);
    const Kp = fromChainPoint(K);
    // K is the dealer's own Diffie–Hellman value with the recipient: nothing the dealer lacks.
    expect(c.eq(Kp, c.mul(t.encPk[me]!, t.sk[dealer]!))).toBe(true);
    const pr = { T0: fromChainPoint(proof.T0), T1: fromChainPoint(proof.T1), z: proof.z };
    expect(verifyComplaint(t.encPk[me]!, pkD, Kp, pr)).toBe(true);
    expect(verifyComplaint(t.encPk[(me + 1) % n]!, pkD, Kp, pr)).toBe(false);
    expect(verifyComplaint(t.encPk[me]!, t.pk[me]!, Kp, pr)).toBe(false); // another base
    const s = (bad.ct[slot]! - escrowPad(hexToBytes(ctxOf(dealer)), Number(sharingPoint(me)), pkD, Kp, parsed.aHash) + R) % R;
    expect(c.eq(c.mulG(s), shareCommitment(c, t.pk[dealer]!, parsed.A, sharingPoint(me)))).toBe(false);
    // With the honest escrow the same complaint would show a correct share (the contract rejects it).
    const s0 = (w.escrow.ct[slot]! - escrowPad(hexToBytes(ctxOf(dealer)), Number(sharingPoint(me)), pkD, Kp, parsed.aHash) + R) % R;
    expect(c.eq(c.mulG(s0), shareCommitment(c, t.pk[dealer]!, parsed.A, sharingPoint(me)))).toBe(true);
  });
});

describe('escrow helpers', () => {
  it('slot ↔ roster index', () => {
    for (let self = 0; self < 5; self++) {
      for (let slot = 0; slot < 4; slot++) expect(rosterIndexToSlot(slotToRosterIndex(slot, self), self)).toBe(slot);
    }
    expect(() => rosterIndexToSlot(2, 2)).toThrow();
  });

  it('Lagrange coefficients reconstruct f(0) for every dropped seat, n = 3..9', () => {
    for (let n = 3; n <= 9; n++) {
      const coeffs = Array.from({ length: n - 1 }, () => randomScalar());
      for (let d = 0; d < n; d++) {
        let sum = 0n;
        for (let j = 0; j < n; j++) if (j !== d) sum = (sum + lagrangeCoefficient(n, d, j) * evalPolynomial(coeffs, sharingPoint(j))) % R;
        expect(sum).toBe(coeffs[0]);
      }
    }
  });

  it('fresh escrows differ (CSPRNG coefficients and ρ per hand); a given polynomial is reproduced', () => {
    const t = table(4);
    expect(escrowOf(t, 0).escrow.ct).not.toEqual(escrowOf(t, 0).escrow.ct);
    const coeffs = [5n, 7n];
    const a = escrowOf(t, 0, { coeffs });
    const b = escrowOf(t, 0, { coeffs });
    expect(a.shares).toEqual(b.shares);
    expect(a.escrow.A).toEqual(b.escrow.A);
    expect(a.escrow.A[0]).toEqual(toChainPoint(c.mulG(5n)));
  });

  it('escrowHash covers the dealer key, A and ct', () => {
    const t = table(3);
    const e = escrowOf(t, 0).escrow;
    const pk = toChainPoint(t.pk[0]!);
    const h = escrowHash(pk, e);
    expect(h).toMatch(/^0x[0-9a-f]{64}$/);
    expect(escrowHash(pk, { ...e, ct: [e.ct[0]!, (e.ct[1]! + 1n) % R] })).not.toBe(h);
    expect(escrowHash(pk, { ...e, A: [toChainPoint(c.mulG(9n))] })).not.toBe(h);
    expect(escrowHash(toChainPoint(t.pk[1]!), e)).not.toBe(h);
  });

  it('the same key escrowed again with a new polynomial gets new pads (§6.10, §6.13)', () => {
    const t = table(4);
    const a = escrowOf(t, 0, { coeffs: [5n, 7n] }).escrow;
    const b = escrowOf(t, 0, { coeffs: [5n, 8n] }).escrow;
    const sa = escrowOf(t, 0, { coeffs: [5n, 7n] }).shares;
    const sb = escrowOf(t, 0, { coeffs: [5n, 8n] }).shares;
    // ct − ct' would equal s − s' with a shared pad; with the commitments in the pad it does not.
    expect((a.ct[0]! - b.ct[0]! + R) % R).not.toBe((sa[0]! - sb[0]! + R) % R);
  });

  it('rejects a recipient key at the identity and an out-of-range n', () => {
    const t = table(3);
    expect(() => buildKeyEscrow(c, { ctxDealer: ctxOf(0), sk: t.sk[0]!, n: 3, selfIndex: 0, encPks: [c.O, t.encPk[2]!] })).toThrow(/identity/);
    expect(() => escrowRecipients(2, 0)).toThrow();
    expect(() => escrowRecipients(10, 0)).toThrow();
  });
});
