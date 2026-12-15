// SPDX-License-Identifier: MIT OR Apache-2.0
// The gas token's price in dollars (docs/CLIENT.md §3.3): read once
// when the app loads from the network profile's public price feeds (`gasUsdFeeds`, tried in order
// until one answers), so network fees can be shown in dollars. Display only: no amount that is sent
// or signed depends on it. The price is the token's market price (mainnet); test tokens are free.
import type { PriceFeed } from '@trust-poker/core';

/** The number at `path` ("data.amount", "plasma.usd") of a JSON value, if it is a positive finite number. */
export function priceAt(json: unknown, path: string): number | null {
  let v: unknown = json;
  for (const k of path.split('.')) {
    if (!v || typeof v !== 'object') return null;
    v = (v as Record<string, unknown>)[k];
  }
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The first price any of `feeds` gives (each request times out after `timeoutMs`), or null when
 * none answers: the client then shows gas amounts in the gas token.
 */
export async function fetchUsdPrice(feeds: readonly PriceFeed[], fetchImpl: typeof fetch = fetch, timeoutMs = 5000): Promise<number | null> {
  for (const f of feeds) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(f.url, { signal: ac.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
      if (!res.ok) continue;
      const price = priceAt(await res.json(), f.path);
      if (price !== null) return price;
    } catch {
      // Next feed.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
