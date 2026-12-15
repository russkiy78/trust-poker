// SPDX-License-Identifier: MIT OR Apache-2.0
// One job at a time, obligations first (PROTOCOL §6.10, docs/CLIENT.md §5b). Optional work — the
// preparation of the next hand — asks with `priority: 'low'`: such a job starts only while no
// normal job is waiting, so it delays an obligation's job by at most the one low job already
// running (a running job is never interrupted).
import type { JobResult, ProofTimings, ProveOptions, Prover, ProverJob } from './types';

interface Job {
  /** The caller's options object: a queued low job runs as normal once its priority is raised. */
  opts: ProveOptions | undefined;
  run: () => Promise<void>;
}

export class PriorityProver implements Prover {
  private readonly queue: Job[] = [];
  private running = false;

  constructor(readonly inner: Prover) {}

  /** Proofs waiting (not running), by priority. */
  get waiting(): { normal: number; low: number } {
    const low = this.queue.filter((j) => j.opts?.priority === 'low').length;
    return { normal: this.queue.length - low, low };
  }

  /**
   * Queues a job. `opts` is kept by reference: setting `opts.priority = 'normal'` later (a round
   * prepared for the next hand that an obligation now waits for) moves the queued job ahead of the
   * other low ones.
   */
  run<J extends ProverJob>(job: J, opts?: ProveOptions): Promise<{ result: JobResult<J>; timings: ProofTimings }> {
    return new Promise((resolve, reject) => {
      // A synchronous throw of the inner prover must not leave the queue stuck.
      const run = () => Promise.resolve().then(() => this.inner.run(job, opts)).then(resolve, reject);
      this.queue.push({ opts, run });
      this.pump();
    });
  }

  private pump(): void {
    if (this.running || this.queue.length === 0) return;
    const k = this.queue.findIndex((j) => j.opts?.priority !== 'low');
    const [job] = this.queue.splice(k < 0 ? 0 : k, 1);
    this.running = true;
    void job!.run().finally(() => {
      this.running = false;
      this.pump();
    });
  }
}
