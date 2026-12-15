// SPDX-License-Identifier: MIT OR Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { custom } from 'viem';
import { BLOCK_NUMBER_TTL_MS, RateLimiter, broadcastRaw, isFinal, isRateLimited, memoReads, rpcMethods } from './rpc';

describe('RPC hygiene', () => {
  it('the token bucket spaces requests at the configured rate', async () => {
    const l = new RateLimiter(20, 2);
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 8 }, () => l.acquire()));
    // 2 from the bucket, 6 more at 20/s ≈ 300 ms
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  it('lanes: queued high requests go before normal ones, low ones last; the lane follows the async chain', async () => {
    const l = new RateLimiter(50, 1);
    await l.acquire(); // empty the bucket: everything below queues
    const order: string[] = [];
    const take = (tag: string, p?: 'high' | 'normal' | 'low') => (p ? l.acquire(p) : l.acquire()).then(() => order.push(tag));
    const waits = [
      l.withPriority('low', () => take('low1')),
      take('normal1'),
      l.withPriority('low', async () => {
        await Promise.resolve();
        return take('low2'); // still low after an await
      }),
      l.withPriority('high', () => take('high1')),
      l.withPriority('low', () => l.withPriority('high', () => take('high2'))), // the inner lane wins
    ];
    await Promise.resolve();
    expect(l.waiting).toEqual({ high: 2, normal: 1, low: 2 });
    await Promise.all(waits);
    expect(order).toEqual(['high1', 'high2', 'normal1', 'low1', 'low2']);
    expect(l.priority).toBe('normal');
  });

  it('lanes never starve: a low request waits at most its lane delay for later high ones', async () => {
    const l = new RateLimiter(20, 1, { high: 0, normal: 30, low: 60 });
    await l.acquire();
    const order: string[] = [];
    const low = l.acquire('low').then(() => order.push('low'));
    // High requests keep arriving faster than the budget (the high lane never empties).
    const highs: Promise<unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      highs.push(l.acquire('high').then(() => order.push(`high${i}`)));
      await new Promise((r) => setTimeout(r, 25));
    }
    await Promise.all([low, ...highs]);
    // 50 ms a token: the low request (due at 60 ms) goes before the highs that came after it was due.
    expect(order.indexOf('low')).toBeLessThan(order.length - 1);
    expect(order.indexOf('low')).toBeLessThanOrEqual(3);
  });

  it('counts JSON-RPC methods, batches call by call', async () => {
    const l = new RateLimiter(1000, 10);
    const f = l.fetchFn((async () => new Response('{}', { status: 200 })) as typeof fetch);
    await f('https://rpc.example/', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [] }) });
    await f('https://rpc.example/', { method: 'POST', body: JSON.stringify([{ method: 'eth_call' }, { method: 'eth_blockNumber' }]) });
    expect(l.stats.byMethod).toEqual({ eth_call: 2, eth_blockNumber: 1 });
    expect(rpcMethods('not json')).toEqual([]);
  });

  it('a pause holds every request', async () => {
    const l = new RateLimiter(1000, 5);
    l.pause(200);
    const t0 = Date.now();
    await l.acquire();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(180);
  });

  it('classifies errors: rate limits fail over, reverts and nonce errors are final', () => {
    expect(isRateLimited({ status: 429 })).toBe(true);
    expect(isRateLimited({ code: -32005, message: 'limit exceeded' })).toBe(true);
    expect(isFinal({ code: -32005 })).toBe(false);
    expect(isFinal({ code: 3, message: 'execution reverted' })).toBe(true);
    expect(isFinal({ message: 'x', cause: { message: 'nonce too low' } })).toBe(true);
    expect(isFinal({ status: 503, message: 'HTTP request failed' })).toBe(false);
  });

  describe('broadcastRaw', () => {
    afterEach(() => vi.unstubAllGlobals());
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const HASH = `0x${'12'.repeat(32)}`;

    it('sends the raw transaction to every endpoint and resolves with the first hash', async () => {
      const seen: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        seen.push(url);
        const { id } = JSON.parse(String(init.body)) as { id: number };
        return url.includes('a.example') ? answer({ jsonrpc: '2.0', id, error: { code: -32000, message: 'nonce too low' } }) : answer({ jsonrpc: '2.0', id, result: HASH });
      });
      const send = broadcastRaw(['https://a.example', 'https://b.example', 'https://a.example'], new RateLimiter(1000, 10));
      expect(await send('0x02')).toBe(HASH);
      expect(seen.map((u) => new URL(u).host).sort()).toEqual(['a.example', 'b.example']); // once each
    });

    it('fails only when every endpoint failed, with the first error', async () => {
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const { id } = JSON.parse(String(init.body)) as { id: number };
        return answer({ jsonrpc: '2.0', id, error: { code: -32000, message: 'nonce too low' } });
      });
      const send = broadcastRaw(['https://a.example', 'https://b.example'], new RateLimiter(1000, 10));
      await expect(send('0x02')).rejects.toThrow(/nonce too low/);
    });
  });
});

describe('memoReads (shared quorum reads of the bots)', () => {
  it('reuses eth_blockNumber briefly and eth_call at a fixed block for good, never at a tag', async () => {
    const seen: string[] = [];
    let clock = 0;
    const inner = custom({ request: async ({ method, params }) => (seen.push(`${method} ${JSON.stringify(params ?? [])}`), method === 'eth_blockNumber' ? '0x10' : '0xabc') });
    const t = memoReads(inner, () => clock)({ chain: undefined, retryCount: 0 } as never);
    const req = t.request as (a: { method: string; params?: unknown }) => Promise<unknown>;
    expect(await req({ method: 'eth_blockNumber' })).toBe('0x10');
    expect(await req({ method: 'eth_blockNumber' })).toBe('0x10');
    clock += BLOCK_NUMBER_TTL_MS + 1;
    await req({ method: 'eth_blockNumber' });
    const call = { to: '0x0000000000000000000000000000000000000001', data: '0x1234' };
    await req({ method: 'eth_call', params: [call, '0x10'] });
    await req({ method: 'eth_call', params: [call, '0x10'] });
    await req({ method: 'eth_call', params: [call, '0x11'] });
    await req({ method: 'eth_call', params: [call, 'latest'] });
    await req({ method: 'eth_call', params: [call, 'latest'] });
    expect(seen.filter((x) => x.startsWith('eth_blockNumber'))).toHaveLength(2);
    expect(seen.filter((x) => x.startsWith('eth_call'))).toHaveLength(4); // 0x10 once, 0x11, latest twice
  });
});
