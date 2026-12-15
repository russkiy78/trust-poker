// SPDX-License-Identifier: MIT OR Apache-2.0
// The gas token's dollar price (price.ts): parsing the feeds' answers and falling back in order.
import { describe, expect, it } from 'vitest';
import { fetchUsdPrice, priceAt } from './price';

const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

describe('gas token price feeds', () => {
  it('reads the number at the path, as a string or a number (the profile feeds of 2026-12-01)', () => {
    expect(priceAt({ data: { amount: '0.04689', base: 'XPL', currency: 'USD' } }, 'data.amount')).toBe(0.04689);
    expect(priceAt({ plasma: { usd: 0.04693316 } }, 'plasma.usd')).toBe(0.04693316);
    expect(priceAt({ error: [], result: { XPLUSD: { c: ['0.04700000', '839.45'] } } }, 'result.XPLUSD.c.0')).toBe(0.047);
    for (const bad of [{}, { data: { amount: 'n/a' } }, { data: { amount: '0' } }, { data: { amount: -1 } }, { data: null }, null]) expect(priceAt(bad, 'data.amount')).toBeNull();
  });

  it('tries the feeds in order and returns the first price; null when none answers', async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(url);
      if (url === 'https://a') throw new TypeError('Failed to fetch');
      if (url === 'https://b') return answer(429, {});
      if (url === 'https://c') return answer(200, { x: { usd: 'garbage' } });
      return answer(200, { x: { usd: 0.05 } });
    }) as unknown as typeof fetch;
    const feeds = ['a', 'b', 'c', 'd', 'e'].map((k) => ({ url: `https://${k}`, path: 'x.usd' }));
    await expect(fetchUsdPrice(feeds, fake)).resolves.toBe(0.05);
    expect(urls).toEqual(['https://a', 'https://b', 'https://c', 'https://d']);
    await expect(fetchUsdPrice(feeds.slice(0, 3), fake)).resolves.toBeNull();
    await expect(fetchUsdPrice([], fake)).resolves.toBeNull();
  });

  it('gives up on a feed that does not answer in time', async () => {
    const hang = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) as unknown as typeof fetch;
    await expect(fetchUsdPrice([{ url: 'https://slow', path: 'p' }], hang, 20)).resolves.toBeNull();
  });
});
