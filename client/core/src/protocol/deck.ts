// SPDX-License-Identifier: MIT OR Apache-2.0
// Decks, deck_0, DeckHash and the on-chain deck encoding (PROTOCOL §1, §6.2).
//
// A deck is 52 ElGamal ciphertexts (c1, c2) = (r·G, M + r·J). On the chain it is `Point[104]`, card
// i as c1 at 2i and c2 at 2i + 1; DeckHash = keccak256(abi.encode(Point[104])), which is the
// 13,312 bytes of the 104 EIP-2537 encodings. The chain of a hand starts at D0 = DeckHash(deck_0)
// and is the DeckHash of each round's output; the core stores only the hash (§6.2).
import { bytesToHex, type Hex } from 'viem';
import { D0, DECK_POINTS, N_CARDS, O, type Point } from './constants';
import { encodeDeck, type Ct } from './bls/bgshuffle';
import { keccak } from './bls/transcript';
import { fromChainPoint, toChainPoint, type ChainPoint, type Crypto } from './crypto';

/** ElGamal ciphertext (c1, c2) = (r·G, M + r·J). */
export interface Ciphertext {
  readonly c1: Point;
  readonly c2: Point;
}

export type Deck = readonly Ciphertext[];

/** deck_0[k-1] = (O, k·G), k = 1..52. */
export function initialDeck(c: Crypto): Ciphertext[] {
  return Array.from({ length: N_CARDS }, (_, i) => ({ c1: O, c2: c.mulG(BigInt(i + 1)) }));
}

/** DeckHash(deck) as 0x-hex (the chain's `deckChain` values). */
export function deckHash(deck: Deck): Hex {
  return bytesToHex(keccak(encodeDeck(deck as Ct[])));
}

/** `Point[104]` for the chain. */
export function deckToChain(deck: Deck): ChainPoint[] {
  if (deck.length !== N_CARDS) throw new Error(`deckToChain: ${deck.length} cards, expected ${N_CARDS}`);
  return deck.flatMap((e) => [toChainPoint(e.c1), toChainPoint(e.c2)]);
}

/**
 * `Point[104]` from the chain (an event or calldata) → deck, every point checked (§2.7). Throws on
 * a malformed deck: a deck the core accepted is always well formed, so the data came from a lying
 * endpoint.
 */
export function deckFromChain(points: readonly ChainPoint[]): Ciphertext[] {
  if (points.length !== DECK_POINTS) throw new Error(`deckFromChain: ${points.length} points, expected ${DECK_POINTS}`);
  return Array.from({ length: N_CARDS }, (_, i) => ({ c1: fromChainPoint(points[2 * i]!), c2: fromChainPoint(points[2 * i + 1]!) }));
}

export { D0 };
