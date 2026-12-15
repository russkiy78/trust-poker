// SPDX-License-Identifier: MIT OR Apache-2.0
// Prover used by the app (docs/CLIENT.md §1, §5a): the core's Web Worker runs the shuffle
// rounds, share batches, key escrows, a new deck's re-encryptions, blinds and openings with @noble/curves on
// BLS12-381, in the browser and in the desktop shell alike; nothing is downloaded and there is no
// native prover. Wrapped to expose the running job (kind, estimated progress) for the status card,
// over a PriorityProver: one job at a time, obligations before the preparation of the next hand.
import { PriorityProver, WorkerProver, type JobKind, type JobResult, type ProofTimings, type ProveOptions, type Prover, type ProverJob } from '@trust-poker/core';

export interface ProvingNow {
  job: JobKind;
  startedAt: number;
}

/** Typical job times (Chrome, ordinary laptop; docs/CLIENT.md §5a) for the progress estimate. */
const EXPECTED_MS: Record<JobKind, number> = {
  warmup: 400,
  shufflePrep: 600,
  shuffle: 400,
  shares: 80,
  escrow: 80,
  reencrypt: 120,
  blinds: 150,
  openings: 150,
};

export class ProgressProver implements Prover {
  now: ProvingNow | null = null;
  readonly timings: { job: JobKind; ms: number }[] = [];
  private listeners = new Set<() => void>();

  constructor(
    readonly inner: Prover,
    readonly mode: string,
  ) {}

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit() {
    for (const l of this.listeners) l();
  }

  async run<J extends ProverJob>(job: J, opts?: ProveOptions): Promise<{ result: JobResult<J>; timings: ProofTimings }> {
    // Background work is not shown: low priority (preparing the next hand, PROTOCOL §6.10), the
    // deck-independent part of a round prepared ahead, and the warm-up.
    if (opts?.priority === 'low' || job.kind === 'shufflePrep' || job.kind === 'warmup') return this.inner.run(job, opts);
    const startedAt = Date.now();
    this.now = { job: job.kind, startedAt };
    this.emit();
    try {
      const r = await this.inner.run(job, opts);
      this.timings.push({ job: job.kind, ms: Date.now() - startedAt });
      if (this.timings.length > 50) this.timings.shift();
      return r;
    } finally {
      this.now = null;
      this.emit();
    }
  }

  /** 0..1 estimate of the running job (elapsed against the typical time). */
  progress(at = Date.now()): number | undefined {
    const n = this.now;
    if (!n) return undefined;
    const past = this.timings.filter((t) => t.job === n.job).slice(-3);
    const expected = past.length ? past.reduce((s, t) => s + t.ms, 0) / past.length : EXPECTED_MS[n.job];
    return Math.min(0.97, (at - n.startedAt) / Math.max(expected, 1));
  }
}

/** The app's prover: the core's Web Worker (also inside the desktop shell's webview). */
export async function makeProver(): Promise<ProgressProver> {
  const worker = new WorkerProver();
  // Derives the shuffle commitment key in the worker ahead of the first round.
  void worker.warmup().catch(() => {});
  return new ProgressProver(new PriorityProver(worker), 'web worker (@noble/curves BLS12-381)');
}
