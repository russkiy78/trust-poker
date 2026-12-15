// SPDX-License-Identifier: MIT OR Apache-2.0
// RPC list behaviour (docs/CLIENT.md §5): -32014 retry, failover to the next endpoint, paged logs.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicClient, custom, getAbiItem, pad, toEventSelector } from 'viem';
import { afterAll, describe, expect, it } from 'vitest';
import { isRateLimitError, makeClients, retryOnRpcCodes, rpcErrorCodes } from './clients';
import { chainOf } from './network';
import { syntheticNetwork } from '../test/networks';
import { iTrustPokerAbi } from './abi/ITrustPoker';
import { pagedContractEvents } from './source';

const chain = chainOf(syntheticNetwork());

const lagging = (failures: number, code: number) => {
  let calls = 0;
  const transport = custom({
    async request({ method }) {
      if (method !== 'eth_chainId') throw new Error(`unexpected ${method}`);
      calls++;
      if (calls <= failures) throw Object.assign(new Error('backend has not imported the block'), { code });
      return '0x7a69';
    },
  }, { retryCount: 0 }); // measure only retryOnRpcCodes (viem's own retry is off)
  return { transport, calls: () => calls };
};

describe('-32014 retry (a lagging backend: retry after a brief backoff)', () => {
  it('retries -32014 and succeeds', async () => {
    const f = lagging(2, -32014);
    const client = createPublicClient({ transport: retryOnRpcCodes(f.transport, { backoffMs: 1 }) });
    expect(await client.getChainId()).toBe(31337);
    expect(f.calls()).toBe(3);
  });

  it('gives up after the attempt budget and never retries other codes', async () => {
    const f = lagging(10, -32014);
    await expect(createPublicClient({ transport: retryOnRpcCodes(f.transport, { backoffMs: 1, attempts: 3 }) }).getChainId()).rejects.toSatisfy((e) =>
      rpcErrorCodes(e).includes(-32014),
    );
    expect(f.calls()).toBe(3);
    const g = lagging(1, -32602);
    await expect(createPublicClient({ transport: retryOnRpcCodes(g.transport, { backoffMs: 1 }) }).getChainId()).rejects.toThrow();
    expect(g.calls()).toBe(1);
  });
});

describe('failover over an RPC list', () => {
  const servers: http.Server[] = [];
  const serve = (handler: (body: { id: number; method: string }) => unknown, status = 200) =>
    new Promise<string>((resolve) => {
      const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw) as { id: number; method: string };
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...(handler(body) as object) }));
        });
      });
      servers.push(srv);
      srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`));
    });
  afterAll(() => servers.forEach((s) => s.close()));

  it('a failing primary hands over to the next endpoint', async () => {
    const down = await serve(() => ({ error: { code: -32000, message: 'down' } }), 503);
    const lag = await serve(() => ({ error: { code: -32014, message: 'lagging backend' } }));
    const up = await serve(() => ({ result: '0x7a69' }));
    const { publicClient } = makeClients(31337, [down, lag, up], { backoffMs: 1, attempts: 2 });
    expect(await publicClient.getChainId()).toBe(31337);
  });

  // Regression (Plasma Testnet, 2026-12-02): the official endpoint answers its daily request limit
  // with HTTP 429 and JSON-RPC code -32003, which viem's fallback took for a final "transaction
  // rejected": the app did not start although the second endpoint worked.
  it('a daily request limit (HTTP 429, code -32003) hands over to the next endpoint', async () => {
    const daily = await serve(() => ({ error: { code: -32003, message: 'daily request limit reached' } }), 429);
    const up = await serve(() => ({ result: '0x7a69' }));
    const { publicClient } = makeClients(31337, [daily, up], { backoffMs: 1, attempts: 1, rateLimitBackoffMs: 1 });
    expect(await publicClient.getChainId()).toBe(31337);
    const limitedOnly = await serve(() => ({ error: { code: -32003, message: 'daily request limit reached' } }), 429);
    await expect(makeClients(31337, [limitedOnly], { attempts: 1, rateLimitRounds: 1 }).publicClient.getChainId()).rejects.toSatisfy(isRateLimitError);
  });

  it('a real rejection (-32003 without a limit) still stops at the first endpoint', async () => {
    let second = 0;
    const rejects = await serve(() => ({ error: { code: -32003, message: 'transaction rejected: nonce too low' } }));
    const other = await serve(() => (second++, { result: '0x7a69' }));
    await expect(makeClients(31337, [rejects, other], { attempts: 1 }).publicClient.getChainId()).rejects.toThrow();
    expect(second).toBe(0);
  });

  // Plasma Testnet (live run 2026-12-02): both public endpoints answered HTTP 429 to one
  // eth_sendRawTransaction within 0.4 s; the list is asked again after a pause.
  it('when every endpoint is rate-limited, the list is asked again after a pause', async () => {
    // Each endpoint answers HTTP 429 to its first `n` requests (viem's http asks twice per round).
    const limited = (n: number) =>
      new Promise<string>((resolve) => {
        let calls = 0;
        const srv = http.createServer((req, res) => {
          let raw = '';
          req.on('data', (c) => (raw += c));
          req.on('end', () => {
            const { id } = JSON.parse(raw) as { id: number };
            const busy = ++calls <= n;
            res.writeHead(busy ? 429 : 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, ...(busy ? { error: { code: -32005, message: 'Request exceeds defined limit.' } } : { result: '0x7a69' }) }));
          });
        });
        servers.push(srv);
        srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`));
      });
    const { publicClient } = makeClients(31337, [await limited(2), await limited(2)], { backoffMs: 1, attempts: 1, rateLimitBackoffMs: 5 });
    expect(await publicClient.getChainId()).toBe(31337);
    await expect(makeClients(31337, [await limited(1000)], { attempts: 1, rateLimitRounds: 2, rateLimitBackoffMs: 1 }).publicClient.getChainId()).rejects.toSatisfy(isRateLimitError);
    // Other errors are not retried by rounds.
    let asked = 0;
    const bad = await serve(() => (asked++, { error: { code: -32602, message: 'invalid params' } }));
    await expect(makeClients(31337, [bad], { attempts: 1, rateLimitBackoffMs: 1 }).publicClient.getChainId()).rejects.toThrow();
    expect(asked).toBe(1);
  });
});

describe('paged logs (public RPCs: eth_getLogs ≤ 10,000 blocks per request)', () => {
  it('splits a 25,001-block range into ≤ 9,999-block pages', async () => {
    const ranges: [bigint, bigint][] = [];
    const transport = custom({
      async request({ method, params }) {
        if (method === 'eth_blockNumber') return '0x61a8'; // 25000
        if (method === 'eth_getLogs') {
          const p = (params as { fromBlock: string; toBlock: string }[])[0]!;
          ranges.push([BigInt(p.fromBlock), BigInt(p.toBlock)]);
          return [];
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const client = createPublicClient({ chain, transport });
    await pagedContractEvents(client as never, { address: '0x0000000000000000000000000000000000000001', fromBlock: 0n });
    expect(ranges).toEqual([
      [0n, 9999n],
      [10000n, 19999n],
      [20000n, 25000n],
    ]);
    expect(ranges.every(([a, b]) => b - a + 1n <= 10_000n)).toBe(true);
  });

  it('asks for all events without a topic list and decodes them locally (an RPC refusing > 10 topics; regression)', async () => {
    const core = '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248';
    // A HandEnded(tableId 7, handId 3, outcome 0) log, ABI-encoded.
    const log = {
      address: core.toLowerCase(),
      topics: [
        toEventSelector(getAbiItem({ abi: iTrustPokerAbi, name: 'HandEnded' }) as never),
        pad('0x07'),
        pad('0x03'),
      ],
      data: pad('0x00'),
      blockNumber: '0x5',
      blockHash: pad('0x01'),
      transactionHash: pad('0x02'),
      transactionIndex: '0x0',
      logIndex: '0x0',
      removed: false,
    };
    const filters: { topics?: unknown[] }[] = [];
    const transport = custom({
      async request({ method, params }) {
        if (method === 'eth_blockNumber') return '0x5';
        if (method === 'eth_getLogs') {
          const f = (params as { topics?: unknown[] }[])[0]!;
          filters.push(f);
          const t0 = f.topics?.[0];
          if (Array.isArray(t0) && t0.length > 10) throw Object.assign(new Error('requested range too large'), { code: -32012 });
          return [log];
        }
        throw new Error(`unexpected ${method}`);
      },
    }, { retryCount: 0 });
    const client = createPublicClient({ chain, transport });
    const logs = (await pagedContractEvents(client as never, { address: core, fromBlock: 0n })) as unknown as { eventName: string; args: { tableId: bigint; handId: bigint } }[];
    expect(filters.every((f) => !f.topics || f.topics.length === 0)).toBe(true);
    expect(logs.map((l) => [l.eventName, l.args.tableId, l.args.handId])).toEqual([['HandEnded', 7n, 3n]]);
  });

  it('eventNames: one request per page with a topic-0 OR-list of just those events', async () => {
    const core = '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248';
    const selector = (name: string) => toEventSelector(getAbiItem({ abi: iTrustPokerAbi, name } as never) as never);
    // SeatLeft(tableId 4, seat 1, owner 0x…01, released 0).
    const log = {
      address: core.toLowerCase(),
      topics: [selector('SeatLeft'), pad('0x04'), pad('0x01'), pad('0x01')],
      data: pad('0x00'),
      blockNumber: '0x5',
      blockHash: pad('0x01'),
      transactionHash: pad('0x02'),
      transactionIndex: '0x0',
      logIndex: '0x0',
      removed: false,
    };
    const filters: { topics?: unknown[] }[] = [];
    const transport = custom({
      async request({ method, params }) {
        if (method === 'eth_getLogs') {
          filters.push((params as { topics?: unknown[] }[])[0]!);
          return [log];
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const client = createPublicClient({ chain, transport });
    const logs = (await pagedContractEvents(client as never, { address: core, eventNames: ['TableCreated', 'SeatLeft'], fromBlock: 0n, toBlock: 5n })) as unknown as { eventName: string; args: { tableId: bigint } }[];
    expect(filters).toHaveLength(1);
    expect(filters[0]!.topics?.[0]).toEqual([selector('TableCreated'), selector('SeatLeft')]);
    expect(logs.map((l) => [l.eventName, l.args.tableId])).toEqual([['SeatLeft', 4n]]);
  });

  it('reads the head uncached, so the newest block is always included (regression)', async () => {
    let head = 100n;
    let lastTo = -1n;
    const transport = custom({
      async request({ method, params }) {
        if (method === 'eth_blockNumber') return `0x${(head++).toString(16)}`;
        if (method === 'eth_getLogs') {
          lastTo = BigInt((params as { toBlock: string }[])[0]!.toBlock);
          return [];
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const client = createPublicClient({ chain, transport, pollingInterval: 60_000 });
    await pagedContractEvents(client as never, { address: '0x0000000000000000000000000000000000000001', fromBlock: 0n });
    await pagedContractEvents(client as never, { address: '0x0000000000000000000000000000000000000001', fromBlock: 0n });
    expect(lastTo).toBe(101n);
  });
});
