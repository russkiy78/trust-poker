// SPDX-License-Identifier: MIT OR Apache-2.0
// Executes one prover job in the current thread (the Web Worker or, for `LocalProver`, the caller's).
// Every point of a job's input is decoded with the checks of PROTOCOL §2.7 before it meets a secret.
import { commitmentKey } from '../protocol/bls/bgshuffle';
import { crypto, fromChainPoint } from '../protocol/crypto';
import { buildKeyEscrow } from '../protocol/escrow';
import { blindPairs, exclusionDifferences, openPairs, reencryptHoleCards } from '../protocol/redeal';
import { shareBatch } from '../protocol/shares';
import { prepareShuffle, proveShuffle } from '../protocol/shuffle';
import type { ChainCiphertext, JobResult, ProverJob } from './types';

const ciphertext = (x: ChainCiphertext) => ({ c1: fromChainPoint(x.c1), c2: fromChainPoint(x.c2) });

export function runJob<J extends ProverJob>(job: J): JobResult<J> {
  const c = crypto();
  switch (job.kind) {
    case 'warmup':
      commitmentKey(); // 53 hash-to-curve evaluations, once per thread
      return null as JobResult<J>;
    case 'shufflePrep':
      return prepareShuffle(fromChainPoint(job.J)) as JobResult<J>;
    case 'shuffle':
      return proveShuffle(job.ctx, job.deckIn, job.prep) as JobResult<J>;
    case 'shares':
      return shareBatch(
        c,
        { P: fromChainPoint(job.P), secret: job.secret },
        job.cards.map((k) => ({ index: k.index, c1: fromChainPoint(k.c1) })),
      ) as JobResult<J>;
    case 'reencrypt': {
      const hole = (k: 0 | 1) => ({ ...ciphertext(job.holes[k]), acc: fromChainPoint(job.holes[k].acc) });
      return reencryptHoleCards(c, job.sk, [hole(0), hole(1)], fromChainPoint(job.J)) as JobResult<J>;
    }
    case 'blinds':
      return blindPairs(exclusionDifferences(job.candidates.map(ciphertext), job.targets.map(ciphertext))) as JobResult<J>;
    case 'openings': {
      const P = fromChainPoint(job.P);
      if (!c.eq(c.mulG(job.secret), P)) throw new Error('openings: the secret is not the key of P');
      return openPairs(c, job.secret, job.S1.map(fromChainPoint)) as JobResult<J>;
    }
    case 'escrow':
      return buildKeyEscrow(c, {
        ctxDealer: job.ctxDealer,
        sk: job.sk,
        n: job.n,
        selfIndex: job.selfIndex,
        encPks: job.encPks.map(fromChainPoint),
      }).escrow as JobResult<J>;
    default:
      throw new Error(`unknown prover job ${(job as { kind: string }).kind}`);
  }
}
