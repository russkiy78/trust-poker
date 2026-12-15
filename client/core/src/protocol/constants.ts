// SPDX-License-Identifier: MIT OR Apache-2.0
// Protocol constants (docs/PROTOCOL.md §1): the group is BLS12-381 G1 (EIP-2537).
import type { Hex } from 'viem';
import { G as G1_GENERATOR, O as G1_IDENTITY, R as G1_ORDER, type G1 } from './bls/group';

/** Order r of G1: scalars (keys, randomness, shares) live in Z_r. */
export const R: bigint = G1_ORDER;

/** A point of G1 (an immutable noble point; `.equals`, `.add`, `.multiply`). */
export type Point = G1;

/** The generator G of G1 (the standard BLS12-381 generator). Card k is M_k = k·G. */
export const G: Point = G1_GENERATOR;

/** The identity O. */
export const O: Point = G1_IDENTITY;

/** D0 = DeckHash(deck_0) (PROTOCOL §1): the start of every hand's deck chain. */
export const D0: Hex = '0xc5880d132b9ae2bcd415380c6da43ba4140b60085ea57c6e6506273975e3a4c4';

/** Cards in a deck. */
export const N_CARDS = 52;

/** Points in an on-chain deck (`Point[104]`): card i is c1 at 2i, c2 at 2i + 1. */
export const DECK_POINTS = 2 * N_CARDS;

/** Maximum seats per table (PROTOCOL §4.1). */
export const MAX_SEATS = 9;

/** Most cards in one share batch (PROTOCOL §2.3; the core's `MAX_BATCH`). */
export const MAX_BATCH = 26;
