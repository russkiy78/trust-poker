// SPDX-License-Identifier: MIT OR Apache-2.0
// One protocol engine per table across app windows (Web Locks), with an in-memory LockManager that
// follows the spec's behaviour for queueing, AbortSignal and steal.
import { describe, expect, it } from 'vitest';
import { TableLeadership, withLock } from './locks';

class FakeLocks {
  private held = new Map<string, { reject: (e: unknown) => void; client: string }>();
  private queue = new Map<string, { grant: () => void; client: string }[]>();
  view(client: string) {
    const outer = this;
    return {
      request: (name: string, opts: { steal?: boolean; signal?: AbortSignal }, cb: () => Promise<unknown>) => outer.request(client, name, opts, cb),
      query: async () => ({
        held: [...outer.held].map(([name, h]) => ({ name, clientId: h.client })),
        pending: [...outer.queue].flatMap(([name, q]) => q.map((x) => ({ name, clientId: x.client }))),
      }),
    };
  }
  private request(client: string, name: string, opts: { steal?: boolean; signal?: AbortSignal }, cb: () => Promise<unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const run = () => {
        const me = { reject, client };
        this.held.set(name, me);
        void cb().then(
          (v) => {
            if (this.held.get(name) === me) {
              this.held.delete(name);
              this.next(name);
            }
            resolve(v);
          },
          (e) => reject(e),
        );
      };
      const cur = this.held.get(name);
      if (opts.steal && cur) {
        this.held.delete(name);
        cur.reject(Object.assign(new Error('stolen'), { name: 'AbortError' }));
        run();
        return;
      }
      if (!cur) return run();
      const q = this.queue.get(name) ?? [];
      const entry = { grant: run, client };
      q.push(entry);
      this.queue.set(name, q);
      opts.signal?.addEventListener('abort', () => {
        const i = q.indexOf(entry);
        if (i >= 0) q.splice(i, 1);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  }
  private next(name: string) {
    const q = this.queue.get(name);
    const n = q?.shift();
    if (n) n.grant();
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('TableLeadership (one engine per table across windows)', () => {
  it('the table window takes the table over; the main window queues and takes it back when it closes', async () => {
    const locks = new FakeLocks();
    const events: string[] = [];
    const main = new TableLeadership('tp-table:x', (id, l) => events.push(`main ${id} ${l}`), locks.view('main') as never);
    const tab = new TableLeadership('tp-table:x', (id, l) => events.push(`tab ${id} ${l}`), locks.view('tab') as never);
    main.claim('5');
    await flush();
    expect(main.leads('5')).toBe(true);
    tab.claim('5', { steal: true });
    await flush();
    expect(tab.leads('5')).toBe(true);
    expect(main.leads('5')).toBe(false);
    // The main window queued again: closing the table window hands the table back.
    expect(await tab.otherWindowWaits('5')).toBe(true);
    tab.release('5');
    await flush();
    await flush();
    expect(main.leads('5')).toBe(true);
    expect(events).toEqual(['main 5 true', 'tab 5 true', 'main 5 false', 'tab 5 false', 'main 5 true']);
    expect(await main.otherWindowWaits('5')).toBe(false);
  });

  it('a queued claim can be withdrawn; without Web Locks a window always leads', async () => {
    const locks = new FakeLocks();
    const a = new TableLeadership('p', () => {}, locks.view('a') as never);
    const b = new TableLeadership('p', () => {}, locks.view('b') as never);
    a.claim('1');
    await flush();
    b.claim('1');
    await flush();
    expect(b.leads('1')).toBe(false);
    b.release('1');
    a.release('1');
    await flush();
    expect(b.leads('1')).toBe(false);
    const solo = new TableLeadership('p', () => {}, null);
    expect(solo.leads('9')).toBe(true);
  });

  it('withLock runs one task at a time per name', async () => {
    const locks = new FakeLocks().view('w') as never;
    const log: string[] = [];
    const task = (n: string, ms: number) => async () => {
      log.push(`start ${n}`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`end ${n}`);
      return n;
    };
    const [x, y] = await Promise.all([withLock('tp-send:0xa', task('x', 20), locks), withLock('tp-send:0xa', task('y', 1), locks)]);
    expect([x, y]).toEqual(['x', 'y']);
    expect(log).toEqual(['start x', 'end x', 'start y', 'end y']);
  });
});
