// SPDX-License-Identifier: MIT OR Apache-2.0
// The prover interface of the client (PROTOCOL §2, docs/CLIENT.md §5). A "proof" is a
// Σ-protocol or Bayer–Groth computation on BLS12-381 G1, done by @noble/curves; nothing is
// downloaded. The jobs that can take more than a few tens of milliseconds run through a `Prover`:
//
//   shufflePrep  the deck-independent part of a shuffle round (as soon as J is known)
//   shuffle      the round itself (output deck and proof); also the rounds of a new deck (§9.2)
//   shares       one share batch (≤ 26 cards) with its Chaum–Pedersen proof
//   reencrypt    the holder's two hole cards re-encrypted under a new deck's key, with its proof (§2.5)
//   blinds       blinded differences of exclusion pairs with their proof (§2.8, §9.3 step 1)
//   openings     openings e = sk·S1 of exclusion pairs with a share proof (§2.3, §9.3 step 2)
//   escrow       a resilient hand key's escrow: Feldman commitments and encrypted shares (§6.13)
//
// Implementations: `WorkerProver` (browsers: a Web Worker, ./worker-prover.ts) and `LocalProver`
// (Node, tests and bots: the same code in the calling thread, ./local.ts). Key proofs take about a
// millisecond and are made in place (protocol/keyproof.ts, protocol/escrow.ts).
//
// Inputs and results are chain structs (`ChainPoint`, bigint scalars): they cross the worker
// boundary by structured clone. Inputs hold secrets (keys, shares, a round's permutation); they
// live in this tab's memory only.
import type { Hex } from 'viem';
import type { ChainPoint } from '../protocol/crypto';
import type { ChainKeyEscrow } from '../protocol/escrow';
import type { ChainBlindProof, ChainReencProof } from '../protocol/redeal';
import type { ChainDleqProof, ChainShareBatch } from '../protocol/shares';
import type { ShufflePrep } from '../protocol/shuffle';

export type ProverJob =
  | { kind: 'warmup' }
  | { kind: 'shufflePrep'; J: ChainPoint }
  | { kind: 'shuffle'; ctx: Hex; deckIn: readonly ChainPoint[]; prep: ShufflePrep }
  | {
      kind: 'shares';
      P: ChainPoint;
      /** w with w·G = P (the hand key). SECRET. */
      secret: bigint;
      cards: readonly { index: number; c1: ChainPoint }[];
    }
  | {
      kind: 'reencrypt';
      /** The hand key. SECRET. */
      sk: bigint;
      /** The new deck's key J' (§9.1). */
      J: ChainPoint;
      /** The seat's hole cards (deck indices i, i + n): ciphertext and the other participants' shares. */
      holes: readonly [ChainHoleCard, ChainHoleCard];
    }
  | {
      kind: 'blinds';
      /** The candidates of the submission, in its order. */
      candidates: readonly ChainCiphertext[];
      /** Every target of the exclusion (§9.3), in target order. */
      targets: readonly ChainCiphertext[];
    }
  | {
      kind: 'openings';
      /** The hand key's public key. */
      P: ChainPoint;
      /** The hand key. SECRET. */
      secret: bigint;
      /** S1 of every pair of the submission, candidate-major. */
      S1: readonly ChainPoint[];
    }
  | {
      kind: 'escrow';
      /** The dealer's context in the escrow domain (§1). */
      ctxDealer: Hex;
      /** The hand key. SECRET. */
      sk: bigint;
      n: number;
      /** The dealer's roster index. */
      selfIndex: number;
      /** The recipients' seat keys, in slot order. */
      encPks: readonly ChainPoint[];
    };

/** A ciphertext as two chain points. */
export interface ChainCiphertext {
  c1: ChainPoint;
  c2: ChainPoint;
}

/** A first-deck hole card as `card()` returns it (PROTOCOL §2.5). */
export interface ChainHoleCard extends ChainCiphertext {
  acc: ChainPoint;
}

export type JobKind = ProverJob['kind'];

export interface JobResults {
  warmup: null;
  shufflePrep: ShufflePrep;
  shuffle: { deck: ChainPoint[]; proof: Hex };
  shares: ChainShareBatch;
  reencrypt: { holeH1: [ChainPoint, ChainPoint]; holeH2: [ChainPoint, ChainPoint]; proof: ChainReencProof };
  blinds: { b1: ChainPoint[]; b2: ChainPoint[]; proof: ChainBlindProof };
  openings: { e: ChainPoint[]; proof: ChainDleqProof };
  escrow: ChainKeyEscrow;
}

export type JobResult<J extends ProverJob> = JobResults[J['kind']];

export interface ProofTimings {
  job: JobKind;
  /** Wall time of the job in the prover (ms). */
  totalMs: number;
}

export interface ProveOptions {
  /**
   * 'low': optional work (a prepared next hand, PROTOCOL §6.10). With `PriorityProver`, it starts
   * only while no normal job is waiting; a running job is never interrupted.
   */
  priority?: 'normal' | 'low';
}
// `PriorityProver` keeps the options object by reference: a caller may raise a queued job's
// priority to 'normal' by setting it.

export interface Prover {
  run<J extends ProverJob>(job: J, opts?: ProveOptions): Promise<{ result: JobResult<J>; timings: ProofTimings }>;
}
