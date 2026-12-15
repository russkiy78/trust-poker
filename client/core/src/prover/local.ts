// SPDX-License-Identifier: MIT OR Apache-2.0
// `LocalProver`: runs the prover jobs in the calling thread (Node: bots, tests, the e2e driver).
import { runJob } from './jobs';
import type { JobResult, ProofTimings, ProveOptions, Prover, ProverJob } from './types';

export class LocalProver implements Prover {
  /** Timings of every job (diagnostics). */
  readonly history: ProofTimings[] = [];

  async run<J extends ProverJob>(job: J, _opts?: ProveOptions): Promise<{ result: JobResult<J>; timings: ProofTimings }> {
    await new Promise((r) => setTimeout(r, 0)); // let the caller's pending I/O run first
    const t0 = performance.now();
    const result = runJob(job);
    const timings = { job: job.kind, totalMs: performance.now() - t0 };
    this.history.push(timings);
    return { result, timings };
  }
}
