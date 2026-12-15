// SPDX-License-Identifier: MIT OR Apache-2.0
// Timers that keep running in a hidden browser tab.
//
// Browsers throttle chained main-thread timers of hidden pages (Chrome: to once per minute after
// about five minutes hidden; macOS App Nap similarly), while obligations have deadlines of 30–60 s.
// Timers of a dedicated Worker are not throttled that way, so the client's poll loops, receipt
// polling and retries schedule through one small Worker. Where there is no Worker (Node: bots,
// tests) or it cannot start (CSP), plain `setTimeout` is used.

export type TimerHandle = number;

type Pending = { fn: () => void; fallback?: ReturnType<typeof setTimeout> };

const WORKER_SOURCE = `
const t = new Map();
onmessage = (e) => {
  const { id, ms, cancel } = e.data;
  if (cancel) { clearTimeout(t.get(id)); t.delete(id); return; }
  t.set(id, setTimeout(() => { t.delete(id); postMessage(id); }, ms));
};`;

let worker: Worker | null | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();

function fallbackAll(): void {
  // The Worker failed: every timer it held runs on the main thread instead (at once; callers
  // re-check their state when they run).
  for (const [id, p] of pending) {
    if (p.fallback === undefined) p.fallback = setTimeout(() => fire(id), 0);
  }
}

function fire(id: number): void {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (p.fallback !== undefined) clearTimeout(p.fallback);
  p.fn();
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  worker = null;
  const g = globalThis as { Worker?: typeof Worker; Blob?: typeof Blob; URL?: typeof URL; document?: unknown };
  if (!g.Worker || !g.Blob || !g.URL?.createObjectURL || !g.document) return null;
  try {
    const url = g.URL.createObjectURL(new g.Blob([WORKER_SOURCE], { type: 'text/javascript' }));
    const w = new g.Worker(url, { name: 'timers' });
    w.onmessage = (e: MessageEvent<number>) => fire(e.data);
    w.onerror = () => {
      worker = null;
      fallbackAll();
    };
    worker = w;
  } catch {
    worker = null;
  }
  return worker;
}

/** `setTimeout` that is not throttled in a hidden tab (Worker-driven where available). */
export function setBackgroundTimeout(fn: () => void, ms: number): TimerHandle {
  const id = nextId++;
  const w = getWorker();
  if (!w) {
    pending.set(id, { fn, fallback: setTimeout(() => fire(id), ms) });
    return id;
  }
  pending.set(id, { fn });
  try {
    w.postMessage({ id, ms });
  } catch {
    pending.get(id)!.fallback = setTimeout(() => fire(id), ms);
  }
  return id;
}

export function clearBackgroundTimeout(id: TimerHandle | null | undefined): void {
  if (id === null || id === undefined) return;
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (p.fallback !== undefined) clearTimeout(p.fallback);
  else worker?.postMessage({ id, cancel: true });
}

/** A promise that resolves after `ms`, also in a hidden tab. */
export function backgroundSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setBackgroundTimeout(resolve, ms));
}
