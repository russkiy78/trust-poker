// SPDX-License-Identifier: MIT OR Apache-2.0
// Browser implementation of the Prover interface: the jobs run in a Web Worker (./worker.ts), so a
// shuffle round (about 0.2–1 s) never blocks the page.
import type { JobResult, ProofTimings, ProveOptions, Prover, ProverJob } from './types';

export interface WorkerRequest {
  id: number;
  job: ProverJob;
}

export type WorkerResponse =
  | { id: number; ok: true; result: unknown; timings: ProofTimings }
  | { id: number; ok: false; message: string };

type Pending = { resolve: (v: { result: unknown; timings: ProofTimings }) => void; reject: (e: Error) => void };

export class WorkerProver implements Prover {
  private worker: Worker | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(t: ProofTimings) => void>();
  /** Timings of every job in this tab (developer panel). */
  readonly history: ProofTimings[] = [];

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'prover' });
      this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => this.onMessage(ev.data);
      this.worker.onerror = (ev) => {
        for (const p of this.pending.values()) p.reject(new Error(`prover worker error: ${ev.message}`));
        this.pending.clear();
        this.worker?.terminate();
        this.worker = undefined;
      };
    }
    return this.worker;
  }

  private onMessage(m: WorkerResponse): void {
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (!m.ok) {
      p.reject(new Error(m.message));
      return;
    }
    this.history.push(m.timings);
    if (this.history.length > 500) this.history.splice(0, this.history.length - 500);
    for (const l of this.listeners) l(m.timings);
    p.resolve({ result: m.result, timings: m.timings });
  }

  run<J extends ProverJob>(job: J, _opts?: ProveOptions): Promise<{ result: JobResult<J>; timings: ProofTimings }> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as Pending['resolve'], reject });
      this.ensureWorker().postMessage({ id, job } satisfies WorkerRequest);
    });
  }

  /** Starts the worker and derives the shuffle commitment key ahead of the first round. */
  async warmup(): Promise<void> {
    await this.run({ kind: 'warmup' });
  }

  onProof(listener: (t: ProofTimings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  terminate(): void {
    this.worker?.terminate();
    this.worker = undefined;
    for (const p of this.pending.values()) p.reject(new Error('prover terminated'));
    this.pending.clear();
  }
}
