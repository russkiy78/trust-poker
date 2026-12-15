// SPDX-License-Identifier: MIT OR Apache-2.0
// Deck encoding, D0, shuffle rounds and key proofs (PROTOCOL §1, §2.2, §2.4, §6.2).
import { describe, expect, it } from 'vitest';
import { D0, N_CARDS, R } from './constants';
import { crypto, fromChainPoint, toChainPoint, InvalidPointError } from './crypto';
import { proofContext } from './ctx';
import { deckFromChain, deckHash, deckToChain, initialDeck } from './deck';
import { checkKeyProof, keyProof } from './keyproof';
import { randomScalar } from './random';
import { CardTable } from './cards';
import { checkShuffle, deckHashOfChain, prepareShuffle, prepareShuffleWith, proveShuffle } from './shuffle';
import { d0FromProtocolDoc } from '../test/fixtures';

const c = crypto();
const CORE = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;
const OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const ctx = (domain: 'hand' | 'shuffle', seat = 0, handId = 1n) =>
  proofContext({ domain, chainId: 31337n, core: CORE, tableId: 1n, handId, seat, owner: OWNER });

describe('points and decks (§1)', () => {
  it('ABI points round trip; invalid points are refused', () => {
    const p = c.mulG(randomScalar());
    expect(c.eq(fromChainPoint(toChainPoint(p)), p)).toBe(true);
    expect(toChainPoint(c.O)).toEqual({ xHi: 0n, xLo: 0n, yHi: 0n, yLo: 0n });
    expect(c.isZero(fromChainPoint(toChainPoint(c.O)))).toBe(true);
    const off = { ...toChainPoint(p), yLo: toChainPoint(p).yLo ^ 1n };
    expect(() => fromChainPoint(off)).toThrow(InvalidPointError);
    // A point of the curve outside G1 (protocol §2.7; the contract tests use the same one).
    const torsion = { xHi: 0n, xLo: 4n, yHi: 0x0a989badd40d6212b33cffc3f3763e9bn, yLo: 0xc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706cn };
    expect(() => fromChainPoint(torsion)).toThrow(InvalidPointError);
  });

  it('D0 = DeckHash(deck_0) as in PROTOCOL §1 and the contracts', () => {
    expect(deckHash(initialDeck(c))).toBe(D0);
    expect(d0FromProtocolDoc()).toBe(D0);
    expect(deckHashOfChain(deckToChain(initialDeck(c)))).toBe(D0);
  });

  it('deckToChain / deckFromChain: card i is c1 at 2i, c2 at 2i + 1', () => {
    const d = initialDeck(c);
    const words = deckToChain(d);
    expect(words).toHaveLength(2 * N_CARDS);
    expect(words[1]).toEqual(toChainPoint(c.mulG(1n)));
    expect(words[0]).toEqual(toChainPoint(c.O));
    const back = deckFromChain(words);
    expect(back.every((e, i) => c.eq(e.c2, d[i]!.c2) && c.eq(e.c1, d[i]!.c1))).toBe(true);
    expect(() => deckFromChain(words.slice(1))).toThrow();
  });
});

describe('key proof (§2.2)', () => {
  it('accepted for its context and key only', () => {
    const sk = randomScalar();
    const pk = c.mulG(sk);
    const p = keyProof(ctx('hand'), sk);
    expect(checkKeyProof(ctx('hand'), pk, p)).toBe(true);
    expect(checkKeyProof(ctx('shuffle'), pk, p)).toBe(false);
    expect(checkKeyProof(ctx('hand', 1), pk, p)).toBe(false);
    expect(checkKeyProof(ctx('hand', 0, 2n), pk, p)).toBe(false);
    expect(checkKeyProof(ctx('hand'), c.mulG(sk + 1n), p)).toBe(false);
    expect(checkKeyProof(ctx('hand'), pk, { ...p, z: (p.z + 1n) % R })).toBe(false);
    expect(() => keyProof(ctx('hand'), 0n)).toThrow();
  });
});

describe('shuffle rounds (§2.4, §6.2)', () => {
  const sks = [randomScalar(), randomScalar(), randomScalar()];
  const J = sks.map((k) => c.mulG(k)).reduce((a, b) => c.add(a, b));

  it('three rounds from deck_0: each proof verifies, the chain links, the cards decrypt to a permutation', () => {
    let deck = deckToChain(initialDeck(c));
    let chain = D0 as string;
    for (let r = 0; r < 3; r++) {
      expect(deckHashOfChain(deck)).toBe(chain);
      const prep = prepareShuffle(J);
      const out = proveShuffle(ctx('shuffle', r), deck, prep);
      expect(checkShuffle(ctx('shuffle', r), J, deck, out.deck, out.proof)).toBe(true);
      expect(checkShuffle(ctx('shuffle', (r + 1) % 3), J, deck, out.deck, out.proof)).toBe(false);
      deck = out.deck;
      chain = deckHashOfChain(deck);
    }
    const table = new CardTable(c);
    const ids = deckFromChain(deck).map((e) => {
      const all = sks.map((k) => c.mul(e.c1, k)).reduce((a, b) => c.add(a, b));
      return table.idOf(c.sub(e.c2, all));
    });
    expect([...ids].sort((a, b) => a - b)).toEqual(Array.from({ length: N_CARDS }, (_, i) => i + 1));
  });

  it('a chosen permutation moves the cards as stated (output l takes input perm[l])', () => {
    const perm = Array.from({ length: N_CARDS }, (_, i) => (i + 5) % N_CARDS);
    const out = proveShuffle(ctx('shuffle'), deckToChain(initialDeck(c)), prepareShuffleWith(J, perm));
    const table = new CardTable(c);
    const e = deckFromChain(out.deck)[0]!;
    const all = sks.map((k) => c.mul(e.c1, k)).reduce((a, b) => c.add(a, b));
    expect(table.idOf(c.sub(e.c2, all))).toBe(6);
  });

  it('a changed output card or another J fails verification', () => {
    const deck = deckToChain(initialDeck(c));
    const out = proveShuffle(ctx('shuffle'), deck, prepareShuffle(J));
    const tampered = [...out.deck];
    tampered[7] = toChainPoint(c.add(fromChainPoint(tampered[7]!), c.G));
    expect(checkShuffle(ctx('shuffle'), J, deck, tampered, out.proof)).toBe(false);
    expect(checkShuffle(ctx('shuffle'), c.add(J, c.G), deck, out.deck, out.proof)).toBe(false);
  });
});
