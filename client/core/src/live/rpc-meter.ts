// SPDX-License-Identifier: MIT OR Apache-2.0
// Counts JSON-RPC traffic of the live runner by wrapping globalThis.fetch (viem's http transport
// uses it): requests per method and endpoint, JSON-RPC errors by code (-32014 = "retry", a
// lagging backend), HTTP and network failures, and the time between eth_sendRawTransaction
// and the first non-null eth_getTransactionReceipt of the same hash (inclusion latency as the
// client sees it, receipt polling every 500 ms). Endpoints are reported by label only, so an RPC
// URL that carries an API key is never written to the log.

export interface RpcErrorRecord {
  at: string;
  endpoint: string;
  method: string;
  code: number | null;
  message: string;
  /** eth_getLogs only: the filter's block range and topic-0 list size. */
  filter?: { fromBlock: string; toBlock: string; topic0Count: number };
}

export interface RpcStats {
  requests: number;
  byMethod: Record<string, number>;
  byEndpoint: Record<string, number>;
  rpcErrors: RpcErrorRecord[];
  httpErrors: RpcErrorRecord[];
  networkErrors: RpcErrorRecord[];
}

interface JsonRpcRequest {
  id?: number | string;
  method?: string;
  params?: unknown[];
}

export class RpcMeter {
  readonly stats: RpcStats = { requests: 0, byMethod: {}, byEndpoint: {}, rpcErrors: [], httpErrors: [], networkErrors: [] };
  /** tx hash → ms (performance.now) when the node accepted it. */
  readonly sentAt = new Map<string, number>();
  /** tx hash → ms when a receipt was first returned. */
  readonly receiptAt = new Map<string, number>();
  private readonly original: typeof fetch;

  /** `endpoints`: URL → label. Only requests to these URLs are counted. */
  constructor(private readonly endpoints: ReadonlyMap<string, string>) {
    this.original = globalThis.fetch;
  }

  install(): void {
    const self = this;
    globalThis.fetch = async function meteredFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const label = self.label(url);
      if (!label) return self.original(input, init);
      const reqs = self.parse(init?.body);
      self.stats.requests += reqs.length || 1;
      self.stats.byEndpoint[label] = (self.stats.byEndpoint[label] ?? 0) + (reqs.length || 1);
      for (const r of reqs) if (r.method) self.stats.byMethod[r.method] = (self.stats.byMethod[r.method] ?? 0) + 1;
      const method = reqs.map((r) => r.method ?? '?').join(',');
      let res: Response;
      try {
        res = await self.original(input, init);
      } catch (e) {
        self.stats.networkErrors.push({ at: new Date().toISOString(), endpoint: label, method, code: null, message: String((e as Error).message ?? e).slice(0, 200) });
        throw e;
      }
      const now = performance.now();
      if (!res.ok) {
        self.stats.httpErrors.push({ at: new Date().toISOString(), endpoint: label, method, code: res.status, message: res.statusText });
        return res;
      }
      try {
        const body = (await res.clone().json()) as unknown;
        const items = (Array.isArray(body) ? body : [body]) as { id?: number | string; result?: unknown; error?: { code?: number; message?: string } }[];
        for (const it of items) {
          const req = reqs.find((r) => r.id === it.id) ?? reqs[0];
          const m = req?.method ?? '?';
          if (it.error) {
            // Reverts during simulation/estimation (code 3, -32000 "execution reverted") are
            // expected answers, not transport problems; keep them apart by code.
            self.stats.rpcErrors.push({ at: new Date().toISOString(), endpoint: label, method: m, code: it.error.code ?? null, message: String(it.error.message ?? '').slice(0, 200), filter: self.filter(req) });
            continue;
          }
          if (m === 'eth_sendRawTransaction' && typeof it.result === 'string') self.sentAt.set(it.result.toLowerCase(), now);
          if (m === 'eth_getTransactionReceipt' && it.result && Array.isArray(req?.params)) {
            const h = String(req.params[0]).toLowerCase();
            if (!self.receiptAt.has(h)) self.receiptAt.set(h, now);
          }
        }
      } catch {
        // not JSON: leave it to viem
      }
      return res;
    } as typeof fetch;
  }

  uninstall(): void {
    globalThis.fetch = this.original;
  }

  /** ms from acceptance to the first receipt, if both were seen. */
  inclusionMs(hash: string): number | null {
    const a = this.sentAt.get(hash.toLowerCase());
    const b = this.receiptAt.get(hash.toLowerCase());
    return a !== undefined && b !== undefined ? Math.round(b - a) : null;
  }

  /** Errors with a given JSON-RPC code (e.g. -32014). */
  count(code: number): number {
    return this.stats.rpcErrors.filter((e) => e.code === code).length;
  }

  private filter(req: JsonRpcRequest | undefined): RpcErrorRecord['filter'] {
    if (req?.method !== 'eth_getLogs') return undefined;
    const f = (req.params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string; topics?: unknown[] };
    const t0 = f.topics?.[0];
    return { fromBlock: String(f.fromBlock), toBlock: String(f.toBlock), topic0Count: Array.isArray(t0) ? t0.length : t0 ? 1 : 0 };
  }

  private label(url: string): string | null {
    for (const [u, l] of this.endpoints) if (url === u || url.startsWith(u)) return l;
    return null;
  }

  private parse(body: unknown): JsonRpcRequest[] {
    if (typeof body !== 'string') return [];
    try {
      const j = JSON.parse(body) as unknown;
      return (Array.isArray(j) ? j : [j]) as JsonRpcRequest[];
    } catch {
      return [];
    }
  }
}
