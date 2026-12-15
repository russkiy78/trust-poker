// SPDX-License-Identifier: MIT OR Apache-2.0
// Shuffle rounds (PROTOCOL §2.4, §6.2): Y_l = X_{π(l)} + (ρ_l·G, ρ_l·J) with a Bayer–Groth
// argument (./bls/bgshuffle.ts), bound to the round's shuffle-domain context.
//
// A round is split in two (CLIENT §5a): `prepareShuffle` draws π and ρ and computes everything that
// does not depend on the input deck as soon as J is known; `proveShuffle` does the rest in the turn.
// The prepared part is SECRET (π and ρ reveal the permutation) and serves exactly one round: two
// rounds with the same π and ρ would show the relation of their outputs (THREAT_MODEL risk 19).
//
// Both functions take and return chain structs (`ChainPoint`), so they can run in a Web Worker
// (structured clone); the prepared part converts back without subgroup checks (`fromAbiTrusted`),
// the input deck with them.
import { bytesToHex, hexToBytes, type Hex } from 'viem';
import {
  N,
  PROOF_BYTES,
  shuffleOffline,
  shuffleProve,
  shuffleVerify,
  type Ct,
  type ShuffleOffline,
} from './bls/bgshuffle';
import { fromAbiTrusted, toAbi, writeBig } from './bls/group';
import { keccak } from './bls/transcript';
import { DECK_POINTS, type Point } from './constants';
import { fromChainPoint, toChainPoint, type ChainPoint } from './crypto';
import { cryptoRandom, scalarRng, type RandomSource } from './random';

export { PROOF_BYTES as SHUFFLE_PROOF_BYTES };

/** The deck-independent part of one round, in transferable form. SECRET; one round only. */
export interface ShufflePrep {
  J: ChainPoint;
  perm: number[];
  rho: bigint[];
  mask: { c1: ChainPoint; c2: ChainPoint }[];
  scalars: {
    rA: bigint;
    d: bigint[];
    rd: bigint;
    delta: bigint[];
    s1: bigint;
    sx: bigint;
    a0: bigint[];
    r0: bigint;
    tau0: bigint;
  };
  points: { cA: ChainPoint; cd: ChainPoint; cdelta: ChainPoint; cA0: ChainPoint };
}

function toPrep(o: ShuffleOffline): ShufflePrep {
  return {
    J: toAbi(o.J),
    perm: [...o.perm],
    rho: [...o.rho],
    mask: o.mask.map((m) => ({ c1: toAbi(m.c1), c2: toAbi(m.c2) })),
    scalars: { rA: o.rA, d: [...o.d], rd: o.rd, delta: [...o.delta], s1: o.s1, sx: o.sx, a0: [...o.a0], r0: o.r0, tau0: o.tau0 },
    points: { cA: toAbi(o.cA), cd: toAbi(o.cd), cdelta: toAbi(o.cdelta), cA0: toAbi(o.cA0) },
  };
}

function fromPrep(p: ShufflePrep): ShuffleOffline {
  const t = fromAbiTrusted;
  return {
    J: t(p.J),
    perm: p.perm,
    rho: p.rho,
    mask: p.mask.map((m) => ({ c1: t(m.c1), c2: t(m.c2) })),
    rA: p.scalars.rA,
    d: p.scalars.d,
    rd: p.scalars.rd,
    delta: p.scalars.delta,
    s1: p.scalars.s1,
    sx: p.scalars.sx,
    a0: p.scalars.a0,
    r0: p.scalars.r0,
    tau0: p.scalars.tau0,
    cA: t(p.points.cA),
    cd: t(p.points.cd),
    cdelta: t(p.points.cdelta),
    cA0: t(p.points.cA0),
  };
}

/** The deck-independent part of a round under the joint key J (fresh π and ρ from `rng`). */
export function prepareShuffle(J: Point, rng: RandomSource = cryptoRandom): ShufflePrep {
  return toPrep(shuffleOffline(J, scalarRng(rng)));
}

/** Tests: a prepared round with a chosen permutation (perm[l] = input index of output l). */
export function prepareShuffleWith(J: Point, perm: number[], rng: RandomSource = cryptoRandom): ShufflePrep {
  return toPrep(shuffleOffline(J, scalarRng(rng), perm));
}

/** `Point[104]` (chain order) → ciphertexts, every point checked (§2.7). */
function deckPoints(deck: readonly ChainPoint[]): Ct[] {
  if (deck.length !== DECK_POINTS) throw new Error(`deck: ${deck.length} points, expected ${DECK_POINTS}`);
  return Array.from({ length: N }, (_, i) => ({ c1: fromChainPoint(deck[2 * i]!), c2: fromChainPoint(deck[2 * i + 1]!) }));
}

/**
 * The round: Y = π(X) + masks and the proof for (ctx, J, X, Y). `deckIn` is the input deck as the
 * chain has it (D0's deck or the previous round's output); the caller checked its DeckHash against
 * the chain. Returns the output deck (`Point[104]`) and the 6,080-byte proof.
 */
export function proveShuffle(ctx: Hex, deckIn: readonly ChainPoint[], prep: ShufflePrep, rng: RandomSource = cryptoRandom): { deck: ChainPoint[]; proof: Hex } {
  const { deckOut, proof } = shuffleProve(hexToBytes(ctx), deckPoints(deckIn), fromPrep(prep), scalarRng(rng));
  return { deck: deckOut.flatMap((c) => [toChainPoint(c.c1), toChainPoint(c.c2)]), proof: bytesToHex(proof) };
}

/** The verifier's check of a round (tests, self-checks). */
export function checkShuffle(ctx: Hex, J: Point, deckIn: readonly ChainPoint[], deckOut: readonly ChainPoint[], proof: Hex): boolean {
  try {
    return shuffleVerify(hexToBytes(ctx), J, deckPoints(deckIn), deckPoints(deckOut), hexToBytes(proof));
  } catch {
    return false;
  }
}

/**
 * DeckHash of a `Point[104]` straight from its words (keccak256 of the 13,312-byte ABI encoding),
 * without decoding the points: the main thread compares it with the chain's `deckChain`.
 */
export function deckHashOfChain(deck: readonly ChainPoint[]): Hex {
  if (deck.length !== DECK_POINTS) throw new Error(`deck: ${deck.length} points, expected ${DECK_POINTS}`);
  const out = new Uint8Array(DECK_POINTS * 128);
  deck.forEach((p, i) => {
    writeBig(out, 128 * i, p.xHi, 32);
    writeBig(out, 128 * i + 32, p.xLo, 32);
    writeBig(out, 128 * i + 64, p.yHi, 32);
    writeBig(out, 128 * i + 96, p.yLo, 32);
  });
  return bytesToHex(keccak(out));
}
