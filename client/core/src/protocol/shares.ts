// SPDX-License-Identifier: MIT OR Apache-2.0
// Decryption shares, own-card recovery and share batches (PROTOCOL §1, §2.3, §6.4).
//
// A batch carries the shares d_k = w·c1_k of up to MAX_BATCH cards with one batched
// Chaum–Pedersen proof that w·G = P (transcript tag TrustPoker/v3/shares). The key w is the one the
// card's class takes (§1, §6.4): the full key q = sk + bk (P = Q_i) for hole cards and new-deck
// cards, the hand key sk (P = pk_i) for a resilient hand's community parts in DealHole, the board
// key bk (P = bpk_i) for its first-deck community cards after that.
import { proveShares, verifyShares } from './bls/sigma';
import { MAX_BATCH, R, type Point } from './constants';
import { fromChainPoint, toChainPoint, type ChainPoint, type Crypto } from './crypto';
import type { CardId, CardTable } from './cards';
import type { Ciphertext } from './deck';
import { cryptoRandom, scalarRng, type RandomSource } from './random';

/** d = sk·c1 (§1). */
export function decryptionShare(c: Crypto, secret: bigint, c1: Point): Point {
  return c.mul(c1, secret);
}

/** On-chain state of one used card (`ITrustPoker.card`). */
export interface CardState extends Ciphertext {
  /** Sum of the included shares. */
  acc: Point;
  /** Roster bitmask of the included shares. */
  mask: number;
}

/** Number of other players whose share is already in `acc` (for "k of n-1"). */
export function sharesFromOthers(mask: number, n: number, self: number): number {
  let k = 0;
  for (let i = 0; i < n; i++) if (i !== self && (mask >> i) & 1) k++;
  return k;
}

/** True when every participant except `self` has contributed to `acc`. */
export function readyForOwner(mask: number, n: number, self: number): boolean {
  return sharesFromOthers(mask, n, self) === n - 1 && ((mask >> self) & 1) === 0;
}

/**
 * Owner-side card recovery (§6.4): M = c2 − acc − q·c1 with the seat's full key q (`fullKey`), then
 * the card-table lookup. Returns cardId 0 if the point is not a card (wrong key or incomplete acc).
 */
export function recoverOwnCard(c: Crypto, table: CardTable, card: CardState, sk: bigint): { point: Point; cardId: CardId } {
  const point = c.sub(c.sub(card.c2, card.acc), c.mul(card.c1, sk));
  return { point, cardId: table.idOf(point) };
}

/** Plaintext from a complete accumulator: M = c2 − Σ d_i. */
export function openCard(c: Crypto, table: CardTable, card: Ciphertext, accAll: Point): { point: Point; cardId: CardId } {
  const point = c.sub(card.c2, accAll);
  return { point, cardId: table.idOf(point) };
}

// ------------------------------------------------------------------ share batches (§2.3)

/** `struct DleqProof { Point T0; Point T1; uint256 z; }` */
export interface ChainDleqProof {
  T0: ChainPoint;
  T1: ChainPoint;
  z: bigint;
}

/** `struct ShareBatch { uint8[] cards; Point[] d; DleqProof proof; }` */
export interface ChainShareBatch {
  cards: readonly number[];
  d: readonly ChainPoint[];
  proof: ChainDleqProof;
}

export interface ShareCard {
  /** Deck index (0 .. 2n+7). */
  index: number;
  c1: Point;
}

/** The statement of a batch: w·G = P. `secret` (w = sk) is SECRET. */
export interface ShareStatement {
  P: Point;
  secret: bigint;
}

/** Owed deck indices in ascending order, in batches of at most `max` cards. */
export function splitIntoBatches(indices: readonly number[], max = MAX_BATCH): number[][] {
  if (max < 1 || max > MAX_BATCH) throw new Error(`splitIntoBatches: batch size ${max} outside 1..${MAX_BATCH}`);
  const sorted = [...indices].sort((a, b) => a - b);
  const out: number[][] = [];
  for (let off = 0; off < sorted.length; off += max) out.push(sorted.slice(off, off + max));
  return out;
}

/** One batch: d_k = w·c1_k and the proof. Checks w·G = P first (a wrong key never proves). */
export function shareBatch(c: Crypto, stmt: ShareStatement, cards: readonly ShareCard[], rng: RandomSource = cryptoRandom): ChainShareBatch {
  if (cards.length === 0 || cards.length > MAX_BATCH) throw new Error(`shareBatch: ${cards.length} cards (1..${MAX_BATCH})`);
  const w = ((stmt.secret % R) + R) % R;
  if (w === 0n) throw new Error('shareBatch: secret must be non-zero mod r');
  if (!c.eq(c.mulG(w), stmt.P)) throw new Error('shareBatch: w·G differs from P');
  const { d, proof } = proveShares(stmt.P, w, cards.map((k) => k.c1), scalarRng(rng));
  return {
    cards: cards.map((k) => k.index),
    d: d.map(toChainPoint),
    proof: { T0: toChainPoint(proof.T0), T1: toChainPoint(proof.T1), z: proof.z },
  };
}

/** The verifier's check of a batch (tests, self-checks). */
export function checkShareBatch(P: Point, c1: readonly Point[], b: ChainShareBatch): boolean {
  try {
    const d = b.d.map(fromChainPoint);
    const proof = { T0: fromChainPoint(b.proof.T0), T1: fromChainPoint(b.proof.T1), z: b.proof.z };
    return verifyShares(P, c1, d, proof);
  } catch {
    return false;
  }
}
