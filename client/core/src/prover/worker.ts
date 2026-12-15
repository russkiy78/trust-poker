// SPDX-License-Identifier: MIT OR Apache-2.0
// Prover Web Worker (one per tab): runs the jobs of ./types.ts off the main thread, one at a time.
import { runJob } from './jobs';
import type { WorkerRequest, WorkerResponse } from './worker-prover';

interface WorkerScope {
  postMessage(msg: WorkerResponse): void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = (ev) => {
  const { id, job } = ev.data;
  const t0 = performance.now();
  try {
    const result = runJob(job);
    scope.postMessage({ id, ok: true, result, timings: { job: job.kind, totalMs: performance.now() - t0 } });
  } catch (e) {
    scope.postMessage({ id, ok: false, message: e instanceof Error ? e.message : String(e) });
  }
};
