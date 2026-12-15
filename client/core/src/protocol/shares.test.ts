// SPDX-License-Identifier: MIT OR Apache-2.0
// Decryption shares, own-card recovery and share batches (PROTOCOL §1, §2.3, §6.4).
import { describe, expect, it } from 'vitest';
import { CardTable, cardPoint } from './cards';
import { MAX_BATCH } from './constants';
import { crypto, toChainPoint } from './crypto';
import { randomScalar } from './random';
import { checkShareBatch, decryptionShare, openCard, readyForOwner, recoverOwnCard, shareBatch, sharesFromOthers, splitIntoBatches } from './shares';

const c = crypto();
const table = new CardTable(c);

/** A card k encrypted under J = Σ pk_i with randomness ρ. */
function encrypt(k: number, J: ReturnType<typeof c.mulG>) {
  const rho = randomScalar();
  return { c1: c.mulG(rho), c2: c.add(cardPoint(c, k), c.mul(J, rho)) };
}

describe('own-card recovery and opening (§6.4)', () => {
  const sk = [randomScalar(), randomScalar(), randomScalar()];
  const J = sk.map((x) => c.mulG(x)).reduce((a, b) => c.add(a, b));
  const ct = encrypt(37, J);

  it('M = c2 − acc − sk·c1 gives the owner its card once every other share is in', () => {
    const acc = c.add(decryptionShare(c, sk[1]!, ct.c1), decryptionShare(c, sk[2]!, ct.c1));
    expect(recoverOwnCard(c, table, { ...ct, acc, mask: 0b110 }, sk[0]!).cardId).toBe(37);
    expect(readyForOwner(0b110, 3, 0)).toBe(true);
    expect(readyForOwner(0b010, 3, 0)).toBe(false);
    expect(sharesFromOthers(0b111, 3, 0)).toBe(2);
  });

  it('a wrong key or a missing share does not yield the card', () => {
    const acc = decryptionShare(c, sk[1]!, ct.c1);
    expect(recoverOwnCard(c, table, { ...ct, acc, mask: 0b010 }, sk[0]!).cardId).toBe(0);
    const full = c.add(acc, decryptionShare(c, sk[2]!, ct.c1));
    expect(recoverOwnCard(c, table, { ...ct, acc: full, mask: 0b110 }, randomScalar()).cardId).toBe(0);
  });

  it('a community card opens with the sum of all shares', () => {
    const all = sk.map((x) => decryptionShare(c, x, ct.c1)).reduce((a, b) => c.add(a, b));
    expect(openCard(c, table, ct, all).cardId).toBe(37);
  });
});

describe('share batches (§2.3)', () => {
  it('splits into ascending batches of at most 26 cards', () => {
    expect(splitIntoBatches([5, 1, 3])).toEqual([[1, 3, 5]]);
    const many = Array.from({ length: 30 }, (_, i) => 29 - i);
    const b = splitIntoBatches(many);
    expect(b.map((x) => x.length)).toEqual([MAX_BATCH, 4]);
    expect(b[0]![0]).toBe(0);
    expect(() => splitIntoBatches([1], 27)).toThrow();
  });

  it('batch: d_k = sk·c1_k, proof accepted for pk only', () => {
    const sk = randomScalar();
    const cards = [3, 9, 12].map((index) => ({ index, c1: c.mulG(randomScalar()) }));
    const b = shareBatch(c, { P: c.mulG(sk), secret: sk }, cards);
    expect(b.cards).toEqual([3, 9, 12]);
    expect(b.d).toEqual(cards.map((k) => toChainPoint(c.mul(k.c1, sk))));
    expect(checkShareBatch(c.mulG(sk), cards.map((k) => k.c1), b)).toBe(true);
    expect(checkShareBatch(c.mulG(randomScalar()), cards.map((k) => k.c1), b)).toBe(false);
    expect(checkShareBatch(c.mulG(sk), cards.map((k) => c.add(k.c1, c.G)), b)).toBe(false);
  });

  it('refuses a secret that does not match P, empty and oversized batches', () => {
    const sk = randomScalar();
    const card = { index: 1, c1: c.mulG(7n) };
    expect(() => shareBatch(c, { P: c.mulG(sk), secret: sk + 1n }, [card])).toThrow(/differs/);
    expect(() => shareBatch(c, { P: c.mulG(sk), secret: sk }, [])).toThrow();
    expect(() => shareBatch(c, { P: c.mulG(sk), secret: sk }, Array.from({ length: 27 }, (_, i) => ({ index: i, c1: card.c1 })))).toThrow();
  });
});
