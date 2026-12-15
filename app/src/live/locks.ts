// SPDX-License-Identifier: MIT OR Apache-2.0
// Several app windows of one player (a table in its own window, the lobby in another) share one
// origin, one IndexedDB and one session key. Web Locks (navigator.locks, MDN) keep them apart:
// - exactly one window runs the protocol of a table: it holds `tp-table:<scope>:<tableId>`; a
//   table's own window takes it over (steal), the others queue and take over when it closes;
// - one transaction at a time per session key across windows: `tp-send:<address>` is held around
//   the nonce read, the send and the receipt.
// Without Web Locks (an old engine) every window acts alone, as before.

type LockManagerLike = {
  request(name: string, options: { mode?: 'exclusive' | 'shared'; steal?: boolean; signal?: AbortSignal }, cb: () => Promise<unknown>): Promise<unknown>;
  query(): Promise<{ held?: { name?: string; clientId?: string }[]; pending?: { name?: string; clientId?: string }[] }>;
};

export const lockManager = (): LockManagerLike | null =>
  typeof navigator !== 'undefined' && (navigator as unknown as { locks?: LockManagerLike }).locks ? (navigator as unknown as { locks: LockManagerLike }).locks : null;

/** Runs `f` while holding the exclusive lock `name` (across windows of this origin). */
export async function withLock<T>(name: string, f: () => Promise<T>, locks: LockManagerLike | null = lockManager()): Promise<T> {
  if (!locks) return f();
  let out!: T;
  await locks.request(name, { mode: 'exclusive' }, async () => {
    out = await f();
  });
  return out;
}

/** The lock that serialises one session key's transactions across windows. */
export const sendLockName = (address: string): string => `tp-send:${address.toLowerCase()}`;

interface Claim {
  held: boolean;
  /** Ends the callback that holds the lock (releases it). */
  release: () => void;
  /** Withdraws a queued (not yet granted) request. */
  abort: AbortController | null;
  steal: boolean;
}

/**
 * Leadership per table for this window: `claim(id, { steal })` asks for the table's lock — the
 * table's own window steals it, other windows queue. `onChange(id, leader)` reports gains and
 * losses (a steal by another window, or `release`).
 */
export class TableLeadership {
  private claims = new Map<string, Claim>();

  constructor(
    private readonly prefix: string,
    private readonly onChange: (tableId: string, leader: boolean) => void,
    private readonly locks: LockManagerLike | null = lockManager(),
  ) {}

  /** Web Locks are available (otherwise this window always leads). */
  get supported(): boolean {
    return this.locks !== null;
  }

  name(tableId: string): string {
    return `${this.prefix}:${tableId}`;
  }

  leads(tableId: string): boolean {
    return !this.locks || this.claims.get(tableId)?.held === true;
  }

  claimed(tableId: string): boolean {
    return this.claims.has(tableId);
  }

  claim(tableId: string, opts: { steal?: boolean } = {}): void {
    if (!this.locks) {
      this.onChange(tableId, true);
      return;
    }
    const existing = this.claims.get(tableId);
    if (existing && (existing.held || !opts.steal || existing.steal)) return;
    if (existing) this.drop(tableId);
    this.request(tableId, !!opts.steal);
  }

  private request(tableId: string, steal: boolean): void {
    const locks = this.locks!;
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const abort = steal ? null : new AbortController();
    const claim: Claim = { held: false, release, abort, steal };
    this.claims.set(tableId, claim);
    // A stolen lock rejects this promise with AbortError while the callback still waits: the
    // window is no longer the leader; it queues again to take over when the thief closes.
    locks
      .request(this.name(tableId), { mode: 'exclusive', ...(steal ? { steal: true } : { signal: abort!.signal }) }, async () => {
        if (this.claims.get(tableId) !== claim) return;
        claim.held = true;
        this.onChange(tableId, true);
        await until;
      })
      .then(
        () => this.ended(tableId, claim, false),
        (e: unknown) => this.ended(tableId, claim, (e as { name?: string })?.name === 'AbortError' && claim.held),
      );
  }

  private ended(tableId: string, claim: Claim, stolen: boolean): void {
    const wasHeld = claim.held;
    claim.held = false;
    if (this.claims.get(tableId) !== claim) return;
    this.claims.delete(tableId);
    if (wasHeld) this.onChange(tableId, false);
    if (stolen) this.request(tableId, false);
  }

  private drop(tableId: string): void {
    const c = this.claims.get(tableId);
    if (!c) return;
    this.claims.delete(tableId);
    c.abort?.abort();
    const wasHeld = c.held;
    c.held = false;
    c.release();
    if (wasHeld) this.onChange(tableId, false);
  }

  /** Gives the table up (no engine wanted here any more). */
  release(tableId: string): void {
    this.drop(tableId);
  }

  releaseAll(): void {
    for (const id of [...this.claims.keys()]) this.drop(id);
  }

  /** Another window is queued for the table: it continues the protocol if this one closes. */
  async otherWindowWaits(tableId: string): Promise<boolean | null> {
    if (!this.locks) return null;
    try {
      const q = await this.locks.query();
      const name = this.name(tableId);
      const mine = this.claims.get(tableId);
      // Pending requests for this table: ours (if we are queued) is one of them.
      const pending = (q.pending ?? []).filter((p) => p.name === name).length;
      return pending - (mine && !mine.held ? 1 : 0) > 0;
    } catch {
      return null;
    }
  }
}
