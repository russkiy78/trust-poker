// SPDX-License-Identifier: MIT OR Apache-2.0
// RPC hygiene on public endpoints (docs/CLIENT.md §5): rate-limit backoff, stale logs.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { HttpRequestError, LimitExceededRpcError, RpcRequestError, concatHex, createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, multicall3Abi, numberToHex, type Hex, type Log } from 'viem';
import fs from 'node:fs';
import { chainOf, clearNetworks, getCrypto, iTrustPokerAbi, parseNetwork, registerNetwork, type Snapshot } from '@trust-poker/core';
import { idleHand, mkAddr, params, table } from '../mock/build';
import { lobbyTableFromView } from '../model/lobby';
import { HandState, RedealStep, SeatStatus, Street, type HandView, type RedealView } from '../model/types';
import { ClientLog } from './diagnostics';
import { LobbyScanner, MAX_RECENT_TABLES, withFresherSnapshots } from './lobby';
import { ProgressProver } from './prover';
import { AppSource, LOG_OVERLAP_BLOCKS, MULTICALL3_BLOCK_ABI, Poller, RpcPacer, broadcastRaw, cooldownTransport, isRateLimited, makeAppClients, makeQuorum, mergeLogs, serialized } from './rpc';
import { LOG_RECHECK_BLOCKS, TableEngine } from './tableEngine';

const CORE = '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248';

describe('isRateLimited', () => {
  it('finds HTTP 429 and -32005 along the cause chain, nothing else', () => {
    const http429 = new HttpRequestError({ url: 'https://rpc.example', status: 429, body: {}, details: 'Too Many Requests' });
    const limit = new LimitExceededRpcError(new RpcRequestError({ url: 'https://rpc.example', body: {}, error: { code: -32005, message: 'limit exceeded' } }));
    const wrapped = Object.assign(new Error('ContractFunctionExecutionError'), { cause: Object.assign(new Error('CallExecutionError'), { cause: http429 }) });
    expect(isRateLimited(http429)).toBe(true);
    expect(isRateLimited(limit)).toBe(true);
    expect(isRateLimited(wrapped)).toBe(true);
    expect(isRateLimited(Object.assign(new Error('backend lag'), { code: -32014 }))).toBe(false);
    expect(isRateLimited(new HttpRequestError({ url: 'https://rpc.example', status: 403, body: {} }))).toBe(false);
    expect(isRateLimited(null)).toBe(false);
  });
});

describe('RpcPacer', () => {
  it('doubles the delay per rate limit up to the cap, decays over time, jitters ±20 %', () => {
    let now = 0;
    let rnd = 0.5;
    const p = new RpcPacer({ maxLevel: 3, decayMs: 10_000, now: () => now, random: () => rnd });
    expect(p.delay(1000)).toBe(1000);
    expect(p.failure(new Error('execution reverted'))).toBe(false);
    expect(p.delay(1000)).toBe(1000);
    const limited = Object.assign(new Error('Too Many Requests'), { status: 429 });
    expect(p.failure(limited)).toBe(true);
    expect(p.delay(1000)).toBe(2000);
    for (let i = 0; i < 5; i++) p.failure(limited);
    expect(p.current).toBe(3);
    expect(p.delay(1000)).toBe(8000);
    now += 10_000;
    expect(p.delay(1000)).toBe(4000);
    now += 30_000;
    expect(p.current).toBe(0);
    rnd = 0;
    expect(p.delay(1000)).toBe(800);
    rnd = 0.999999;
    expect(p.delay(1000)).toBe(1200);
    expect(p.hits).toBe(6);
  });
});

describe('Poller', () => {
  it('runs, reschedules, pauses while the period is null and resumes on poke', async () => {
    let runs = 0;
    let period: number | null = 10;
    const p = new Poller(async () => void runs++, () => period, new RpcPacer({ random: () => 0.5 }));
    p.start();
    await new Promise((r) => setTimeout(r, 55));
    expect(runs).toBeGreaterThanOrEqual(3);
    period = null;
    await new Promise((r) => setTimeout(r, 20));
    const paused = runs;
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(paused);
    period = 10;
    p.poke();
    await new Promise((r) => setTimeout(r, 35));
    p.stop();
    expect(runs).toBeGreaterThan(paused);
  });
});

/** networks/<id>.json as config.json's `network` block: raw, and parsed. */
const rawProfile = (id: string) => JSON.parse(fs.readFileSync(new URL(`../../../networks/${id}.json`, import.meta.url), 'utf8'));
const profile = (id: string) => parseNetwork(rawProfile(id));

describe('makeAppClients', () => {
  it("batches eth_call through the network profile's Multicall3 only", () => {
    clearNetworks();
    // The beta profile and a second, synthetic chain with the same Multicall3 address.
    const plasma = rawProfile('plasma-testnet');
    for (const raw of [plasma, { ...plasma, id: 'other-testnet', name: 'Other Testnet', chainId: 424242 }]) {
      const p = registerNetwork(parseNetwork(raw));
      const c = makeAppClients(p.chainId, p.rpcUrls);
      expect(c.chain.contracts?.multicall3?.address).toBe('0xcA11bde05977b3631167028862bE2a173976CA11');
      expect(c.publicClient.batch?.multicall).toBeTruthy();
    }
    // No profile (or a profile without one, as anvil's): view by view.
    expect(makeAppClients(31337, ['http://127.0.0.1:8545']).publicClient.batch?.multicall).toBeFalsy();
    clearNetworks();
  });
});

const handEndedLog = (block: bigint, logIndex = 0): Log =>
  ({
    address: CORE.toLowerCase(),
    topics: encodeEventTopics({ abi: iTrustPokerAbi, eventName: 'HandEnded', args: { tableId: 1n, handId: 1n } } as never),
    data: encodeAbiParameters([{ type: 'uint8' }], [0]),
    blockNumber: block,
    blockHash: `0x${'11'.repeat(32)}`,
    transactionHash: `0x${block.toString(16).padStart(64, '0')}`,
    transactionIndex: 0,
    logIndex,
    removed: false,
  }) as unknown as Log;

describe('mergeLogs', () => {
  it('drops logs already held and keeps chain order', () => {
    const a = handEndedLog(10n);
    const b = handEndedLog(12n);
    const c = handEndedLog(11n);
    const merged = mergeLogs([a, b], [b, c, a]);
    expect(merged.map((l) => l.blockNumber)).toEqual([10n, 11n, 12n]);
  });
});

describe('stale logs from a lagging backend (regression)', () => {
  it('the table engine re-reads an overlap window and recovers an event it was first served without', async () => {
    const snap: Snapshot = {
      tableId: 1n,
      table: table(params({ maxSeats: 2 }), [{ owner: mkAddr('a'), established: true }], { hasHistory: true }),
      hand: { ...idleHand(1n), state: HandState.Idle, startBlock: 10n },
      obligations: [],
      blockNumber: 100n,
      timestamp: 1n,
    };
    const ranges: [bigint, bigint][] = [];
    let stale = true;
    const publicClient = {
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        ranges.push([fromBlock, toBlock]);
        // The first answer comes from a backend three blocks behind: block 99 is missing.
        return stale ? [] : [handEndedLog(99n)];
      },
    };
    const e = new TableEngine({
      tableId: 1n,
      clients: { publicClient } as never,
      source: { readSnapshot: async () => snap, readCard: async () => Promise.reject(new Error('no cards')) } as never,
      core: CORE,
      chainId: 5042002n,
      crypto: await getCrypto(),
      prover: new ProgressProver({ run: () => Promise.reject(new Error('no prover')) }, 'test'),
      log: new ClientLog(),
      owner: null,
      master: null,
      sessionWallet: null,
      onChange: () => {},
    });
    await e.tick();
    expect(e.view()!.events.length).toBe(0);
    stale = false;
    // Same state on the next polls: no log request until the re-check LOG_RECHECK_BLOCKS later.
    snap.blockNumber = 101n;
    await e.tick();
    expect(ranges.length).toBe(1);
    snap.blockNumber = 100n + LOG_RECHECK_BLOCKS;
    await e.tick();
    // The re-check reaches back over the overlap and recovers the event, once.
    expect(ranges.map(([from]) => from)).toEqual([10n, 100n + 1n - LOG_OVERLAP_BLOCKS]);
    snap.blockNumber = 100n + LOG_RECHECK_BLOCKS + 1n;
    await e.tick();
    expect(e.view()!.events.filter((x) => x.type === 'HandEnded').length).toBe(1);
    // A quiet table: no further reads until LOG_REFRESH_MS (rate limits).
    for (const b of [200n, 201n, 202n, 203n]) {
      snap.blockNumber = b;
      await e.tick();
    }
    expect(ranges.length).toBe(2);
    // A state change reads again at once.
    snap.hand = { ...snap.hand, handId: 2n };
    snap.blockNumber = 204n;
    await e.tick();
    expect(ranges.length).toBe(3);
    expect(ranges[2]![0]).toBe(100n + LOG_RECHECK_BLOCKS + 1n - LOG_OVERLAP_BLOCKS);
    e.stop();
  });

});

/** One `openTables` record (PROTOCOL §4.6) with Ready seats for `owners`, from seat 0. */
const record = (id: bigint, hand: bigint, owners: Hex[]): Hex =>
  concatHex([numberToHex(id, { size: 8 }), numberToHex(hand, { size: 8 }), '0x0000000000', numberToHex((1 << owners.length) - 1, { size: 2 }), '0x0000', ...owners]);
const rawInfo = (id: bigint) => ({
  createdBlock: 100n + id,
  maxSeats: 2,
  mode: 0,
  isPrivate: false,
  actionTimeout: 45,
  smallBlind: 5n,
  bigBlind: 10n,
  minBuyIn: 400n,
  maxBuyIn: 2000n,
  bond: 100n,
  host: mkAddr('host'),
  hostOperator: mkAddr('op'),
  maxMediumBots: 0,
  maxStrongBots: 0,
  chat: false,
  name: `t${id}`,
});

describe('LobbyScanner (PROTOCOL §4.6: one openTables call per refresh)', () => {
  /** Logs of the fake core: `TableCreated` or `SeatLeft` of a table at a block. */
  type FakeLog = { eventName: 'TableCreated' | 'SeatLeft'; tableId: bigint; blockNumber: bigint };
  /**
   * A core at block 500 with `open` tables (id → owners), `exists` tables, `nextTableId` from
   * `state.nextId`, `state.logs`, block b at time 10,000 + 2b (two seconds a block), and a log of
   * calls. Without Multicall3 (no chain): openTables and nextTableId are two calls here.
   */
  const core = (open: Map<bigint, Hex[]>, exists: Set<bigint>, state: { nextId?: bigint; logs?: FakeLog[]; failLogs?: boolean } = {}) => {
    const calls: string[] = [];
    const client = {
      readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
        if (functionName === 'openTables') {
          calls.push('openTables');
          const entries = concatHex([...open].map(([id, owners]) => record(id, 3n, owners)));
          return [500n, BigInt(open.size), entries];
        }
        if (functionName === 'nextTableId') {
          calls.push('nextTableId');
          return state.nextId ?? 100n;
        }
        if (functionName === 'tableInfos') {
          const ids = args[0] as bigint[];
          calls.push(`tableInfos:${ids.join(',')}`);
          if (ids.some((id) => !exists.has(id))) throw new Error('The contract function "tableInfos" reverted. Error: TableNotFound()');
          return ids.map(rawInfo);
        }
        throw new Error(`unexpected ${functionName}`);
      },
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
        calls.push(`getBlock:${blockNumber}`);
        return { number: blockNumber, timestamp: 10_000n + 2n * blockNumber };
      },
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        calls.push(`getLogs:${fromBlock}-${toBlock}`);
        if (state.failLogs) throw new Error('HTTP 400: block range too large');
        return (state.logs ?? []).filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock).map((l) => ({ eventName: l.eventName, args: { tableId: l.tableId }, blockNumber: l.blockNumber }));
      },
    };
    return { client, calls };
  };
  const reads = (calls: string[]) => calls.filter((c) => c.startsWith('openTables') || c.startsWith('tableInfos'));

  it('reads each summary once; later refreshes are one call', async () => {
    const open = new Map<bigint, Hex[]>([
      [5n, [mkAddr('a')]],
      [6n, [mkAddr('b'), mkAddr('c')]],
    ]);
    const { client, calls: all } = core(open, new Set([5n, 6n, 7n]), { nextId: 8n });
    const calls = { filter: () => reads(all) };
    const lobby = new LobbyScanner(client as never, CORE);
    lobby.setRecentSeconds(0);
    const first = await lobby.scan();
    expect(first.map((t) => [t.tableId, t.info.name, t.handId])).toEqual([
      [5n, 't5', 3n],
      [6n, 't6', 3n],
    ]);
    expect(first[1]!.seats.slice(0, 2).map((s) => s.owner.toLowerCase())).toEqual([mkAddr('b'), mkAddr('c')]);
    expect(lobby.lastBlock).toBe(500n);
    await lobby.scan();
    open.set(7n, [mkAddr('d')]);
    await lobby.scan();
    expect(calls.filter()).toEqual(['openTables', 'tableInfos:5,6', 'openTables', 'openTables', 'tableInfos:7']);
    // The created block for the table's history comes from the cache.
    expect((await lobby.info(6n)).createdBlock).toBe(106n);
    expect(calls.filter()).toHaveLength(5);
    // No log read with the age at 0.
    expect(all.some((c) => c.startsWith('getLogs') || c.startsWith('getBlock'))).toBe(false);
  });

  it('lists a known table nobody sits at as empty; an id of no table is asked once', async () => {
    const open = new Map<bigint, Hex[]>([[5n, [mkAddr('a')]]]);
    const { client, calls } = core(open, new Set([5n, 8n, 9n]), { nextId: 10n });
    const lobby = new LobbyScanner(client as never, CORE);
    lobby.setRecentSeconds(0);
    lobby.remember(8n);
    const out = await lobby.scan([9n, 10n]);
    expect(out.map((t) => t.tableId)).toEqual([5n, 8n, 9n]);
    const nine = out.find((t) => t.tableId === 9n)!;
    expect([nine.handState, nine.handId, nine.seats.every((s) => s.status === SeatStatus.Empty)]).toEqual([HandState.Idle, 0n, true]);
    // Table 5 empties: still listed while known, with the hands it had.
    open.delete(5n);
    lobby.remember(5n);
    const later = await lobby.scan([9n, 10n]);
    expect(later.find((t) => t.tableId === 5n)!.handId).toBe(3n);
    // Listed for this device, so never hidden by the age (no `emptySince`).
    expect(later.find((t) => t.tableId === 5n)!.emptySince).toBeUndefined();
    expect(calls.filter((c) => c === 'tableInfos:10')).toHaveLength(1);
  });

  // Tables nobody sits at stay listed for the player's "hide empty" age.
  it('notices a table emptying and a new table nobody sits at between two refreshes, without logs', async () => {
    const open = new Map<bigint, Hex[]>([[5n, [mkAddr('a')]]]);
    const state = { nextId: 7n };
    const { client, calls } = core(open, new Set([5n, 6n, 7n]), state);
    const lobby = new LobbyScanner(client as never, CORE);
    lobby.setRecentSeconds(0);
    expect((await lobby.scan([], 1000)).map((t) => t.tableId)).toEqual([5n]);
    open.delete(5n);
    state.nextId = 8n; // table 7 created, nobody sat down
    const later = await lobby.scan([], 1010);
    expect(later.map((t) => [t.tableId, t.emptySince, t.seats.every((x) => x.status === SeatStatus.Empty)])).toEqual([
      [5n, 1010, true],
      [7n, 1010, true],
    ]);
    // Somebody sits at table 5 again: an open table, no `emptySince`.
    open.set(5n, [mkAddr('b')]);
    const again = await lobby.scan([], 1020);
    expect(again.find((t) => t.tableId === 5n)!.emptySince).toBeUndefined();
    expect(calls.filter((c) => c.startsWith('tableInfos'))).toEqual(['tableInfos:5', 'tableInfos:7']);
  });

  it('reads TableCreated and SeatLeft of the chosen age once; a longer age reads only the older part', async () => {
    const open = new Map<bigint, Hex[]>([[5n, [mkAddr('a')]]]);
    const logs: FakeLog[] = [
      { eventName: 'SeatLeft', tableId: 3n, blockNumber: 450n }, // emptied 100 s before the head
      { eventName: 'SeatLeft', tableId: 5n, blockNumber: 480n }, // someone still sits there
      { eventName: 'TableCreated', tableId: 4n, blockNumber: 100n }, // 800 s before the head
    ];
    const { client, calls } = core(open, new Set([3n, 4n, 5n]), { nextId: 6n, logs });
    const lobby = new LobbyScanner(client as never, CORE);
    lobby.setRecentSeconds(600); // 300 blocks at two seconds a block
    const first = await lobby.scan([], 11_000);
    expect(first.map((t) => [t.tableId, t.emptySince])).toEqual([
      [3n, 10_900],
      [5n, undefined],
    ]);
    // The pace comes from two headers (the head and the deployment's first block here).
    expect(calls.filter((c) => c.startsWith('getBlock'))).toEqual(['getBlock:500', 'getBlock:0']);
    await lobby.scan([], 11_010);
    lobby.setRecentSeconds(900);
    const longer = await lobby.scan([], 11_020);
    expect(longer.map((t) => [t.tableId, t.emptySince])).toEqual([
      [3n, 10_900],
      [4n, 10_200],
      [5n, undefined],
    ]);
    await lobby.scan([], 11_030);
    expect(calls.filter((c) => c.startsWith('getLogs'))).toEqual(['getLogs:200-500', 'getLogs:50-199']);
    expect(calls.filter((c) => c.startsWith('getBlock'))).toHaveLength(2);
  });

  it('a failed log read is reported, the lobby still lists the open tables, and it is not retried at once', async () => {
    const open = new Map<bigint, Hex[]>([[5n, [mkAddr('a')]]]);
    const { client, calls } = core(open, new Set([5n]), { failLogs: true });
    const errors: string[] = [];
    const lobby = new LobbyScanner(client as never, CORE, 0n, (m) => errors.push(m));
    expect((await lobby.scan()).map((t) => t.tableId)).toEqual([5n]);
    await lobby.scan();
    expect(calls.filter((c) => c.startsWith('getLogs'))).toHaveLength(1);
    expect(errors).toEqual(['recent tables: HTTP 400: block range too large']);
  });

  it('lists at most MAX_RECENT_TABLES empty tables, the most recent', async () => {
    const ids = Array.from({ length: 70 }, (_, i) => BigInt(i + 1));
    const state = { nextId: 1n };
    const { client } = core(new Map(), new Set(ids), state);
    const lobby = new LobbyScanner(client as never, CORE);
    lobby.setRecentSeconds(0);
    await lobby.scan([], 1000);
    state.nextId = 21n;
    await lobby.scan([], 1010); // tables 1–20
    state.nextId = 71n;
    const out = await lobby.scan([], 1020); // tables 21–70
    expect(out).toHaveLength(MAX_RECENT_TABLES);
    expect(out.every((t) => t.emptySince === 1020)).toBe(true);
  });

  it('reads openTables and nextTableId in one Multicall3 call where the chain has it', async () => {
    const calls: unknown[] = [];
    const client = {
      chain: { id: 9746, contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
      multicall: async (args: { contracts: { functionName: string }[] }) => {
        calls.push(args.contracts.map((c) => c.functionName));
        return [[500n, 1n, record(5n, 3n, [mkAddr('a')])], 9n];
      },
      readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
        calls.push(functionName);
        return (args[0] as bigint[]).map(rawInfo);
      },
    };
    const lobby = new LobbyScanner(client as never, CORE);
    lobby.setRecentSeconds(0);
    expect((await lobby.scan()).map((t) => t.tableId)).toEqual([5n]);
    await lobby.scan();
    expect(calls).toEqual([['openTables', 'nextTableId'], 'tableInfos', ['openTables', 'nextTableId']]);
  });
});

// Regression (live run): right after joining, the lobby (10 s poll, possibly a lagging backend)
// did not show the table as "mine" although the table view already did.
describe('lobby merged with fresher table snapshots', () => {
  it('uses a table snapshot newer than the lobby scan, keeps the scan otherwise', () => {
    const p = params({ maxSeats: 2 });
    const before = lobbyTableFromView(4n, table(p, [], { hasHistory: false }), { state: HandState.Idle, street: Street.Preflop });
    const seated: Snapshot = { tableId: 4n, table: table(p, [{ owner: mkAddr('me'), established: false }], { hasHistory: false }), hand: { ...idleHand(0n) }, obligations: [], blockNumber: 120n, timestamp: 1n };
    const merged = withFresherSnapshots([before], 100n, new Map([['4', seated]]));
    expect(merged[0]!.seats[0]!.owner).toBe(mkAddr('me'));
    const older = withFresherSnapshots([before], 130n, new Map([['4', seated]]));
    expect(older[0]).toBe(before);
    expect(withFresherSnapshots([before], 100n, new Map())[0]).toBe(before);
  });
});

describe('AppSource (one request per table poll)', () => {
  const NEXT = { handId: 1n, startBlock: 0n, n: 0, keyMask: 0, round: 0, ready: false, fingerprintMatches: false, roster: [], J: { xHi: 0n, xLo: 0n, yHi: 0n, yLo: 0n }, deckChain: `0x${'00'.repeat(32)}` };
  it('reads block, timestamp and the five views in one multicall where the chain has Multicall3', async () => {
    const calls: unknown[] = [];
    const t = table(params({ maxSeats: 2 }), [{ owner: mkAddr('a'), established: true }], { hasHistory: false });
    const ok = (result: unknown) => ({ status: 'success', result });
    const pc = {
      chain: { id: 5042002, contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
      multicall: async (args: { contracts: unknown[]; blockTag: string; allowFailure: boolean }) => {
        calls.push(args);
        // redealView is read only in Redeal: its failure outside does not matter.
        return [ok(123n), ok(456n), ok(t), ok(idleHand(0n)), ok([]), ok(NEXT), { status: 'failure', error: new Error('no redealView') }];
      },
      getBlock: async () => {
        throw new Error('no separate block request expected');
      },
    };
    const src = new AppSource(pc as never, CORE, 1n);
    const snap = await src.readSnapshot(7n);
    expect(calls.length).toBe(1);
    const c = calls[0] as { contracts: { functionName: string; args?: unknown[] }[]; blockTag: string; allowFailure: boolean };
    expect(c.contracts.map((x) => x.functionName)).toEqual(['getBlockNumber', 'getCurrentBlockTimestamp', 'tableView', 'handView', 'obligations', 'nextHand', 'redealView']);
    expect(c.contracts[2]!.args).toEqual([7n]);
    expect(c.blockTag).toBe('latest');
    expect(c.allowFailure).toBe(true);
    expect(snap.blockNumber).toBe(123n);
    expect(snap.timestamp).toBe(456n);
    expect(snap.table.seats[0]!.owner).toBe(mkAddr('a'));
    expect(snap.next).toMatchObject({ handId: 1n, n: 0, roster: [] });
  });

  it('fails the snapshot when one of the required views fails', async () => {
    const t = table(params({ maxSeats: 2 }), [{ owner: mkAddr('a'), established: true }], { hasHistory: false });
    const ok = (result: unknown) => ({ status: 'success', result });
    const pc = {
      chain: { id: 5042002, contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
      multicall: async () => [ok(1n), ok(2n), ok(t), { status: 'failure', error: new Error('handView reverted') }, ok([]), ok(NEXT)],
    };
    await expect(new AppSource(pc as never, CORE, 1n).readSnapshot(7n)).rejects.toThrow('handView reverted');
    const noNext = { ...pc, multicall: async () => [ok(1n), ok(2n), ok(t), ok(idleHand(0n)), ok([]), { status: 'failure', error: new Error('nextHand reverted') }, ok(null)] };
    await expect(new AppSource(noNext as never, CORE, 1n).readSnapshot(7n)).rejects.toThrow('nextHand reverted');
  });
});

// Regression (live run): "Leave after this hand" and the hand-key obligation were sent by the
// same session key at the same moment; both read the same pending nonce and one failed with
// "replacement transaction underpriced".
describe('serialized sends per session key', () => {
  it('runs tasks of one key one after another, other keys in parallel, and survives failures', async () => {
    const log: string[] = [];
    const task = (name: string, ms: number, fail = false) => async () => {
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    };
    const a1 = serialized('0xa', task('a1', 30, true));
    const a2 = serialized('0xa', task('a2', 5));
    const b1 = serialized('0xb', task('b1', 5));
    await expect(a1).rejects.toThrow('a1');
    expect(await a2).toBe('a2');
    expect(await b1).toBe('b1');
    expect(log.indexOf('end a1')).toBeLessThan(log.indexOf('start a2'));
    expect(log.indexOf('start b1')).toBeLessThan(log.indexOf('end a1'));
  });
});

// Regression (live run): ~40 % of the requests got HTTP 429 from the primary RPC;
// viem retried the same endpoint after 150 ms before failing over, doubling the load on it.
describe('cooldownTransport', () => {
  const servers: http.Server[] = [];
  afterAll(() => servers.forEach((s) => s.close()));
  async function server(handler: (body: { id: number; method: string }) => { status?: number; json?: unknown }): Promise<{ url: string; hits: string[] }> {
    const hits: string[] = [];
    const s = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        const body = JSON.parse(data) as { id: number; method: string };
        hits.push(body.method);
        const r = handler(body);
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r.json ?? { jsonrpc: '2.0', id: body.id, result: '0x1' }));
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, hits };
  }

  it('skips a rate-limited endpoint while it cools down, never retries it at once, comes back later', async () => {
    let limited = true;
    const primary = await server((b) => (limited ? { status: 429, json: { jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'rate limit exceeded' } } } : {}));
    const second = await server(() => ({}));
    const cools: number[] = [];
    const t = cooldownTransport([primary.url, second.url], { baseMs: 80, random: () => 0.5, onRateLimit: (_u, ms) => cools.push(ms) })({});
    const ask = () => t.request({ method: 'eth_blockNumber' });
    expect(await ask()).toBe('0x1');
    expect(primary.hits.length).toBe(1);
    expect(second.hits.length).toBe(1);
    expect(await ask()).toBe('0x1');
    expect(primary.hits.length).toBe(1); // cooling: not asked
    expect(second.hits.length).toBe(2);
    await new Promise((r) => setTimeout(r, 120));
    expect(await ask()).toBe('0x1'); // tried again after the cool-down, still limited: 2× longer
    expect(primary.hits.length).toBe(2);
    expect(cools).toEqual([80, 160]);
    limited = false;
    await new Promise((r) => setTimeout(r, 200));
    expect(await ask()).toBe('0x1');
    expect(primary.hits.length).toBe(3);
    expect(second.hits.length).toBe(3);
  });

  it('a revert is final: the next endpoint is not asked', async () => {
    const primary = await server((b) => ({ json: { jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'execution reverted: NotYourTurn', data: '0x' } } }));
    const second = await server(() => ({}));
    const t = cooldownTransport([primary.url, second.url])({});
    await expect(t.request({ method: 'eth_call', params: [{ to: CORE, data: '0x' }, 'latest'] })).rejects.toThrow(/execution reverted/);
    expect(second.hits.length).toBe(0);
  });

  // Regression (Plasma Testnet, 2026-12-02): the official endpoint answers its daily request limit
  // with HTTP 429 and -32003, which was taken for a final rejection before the rate-limit check:
  // the app did not start, and the table chat stayed empty, although Tenderly answered.
  it('a daily request limit (HTTP 429, -32003) cools the endpoint down and fails over', async () => {
    const primary = await server((b) => ({ status: 429, json: { jsonrpc: '2.0', id: b.id, error: { code: -32003, message: 'daily request limit reached' } } }));
    const second = await server(() => ({}));
    const t = cooldownTransport([primary.url, second.url], { baseMs: 1000, random: () => 0.5 })({});
    expect(await t.request({ method: 'eth_chainId' })).toBe('0x1');
    expect(await t.request({ method: 'eth_chainId' })).toBe('0x1');
    expect(primary.hits.length).toBe(1); // cooling down
    expect(second.hits.length).toBe(2);
  });

  it('a real -32003 rejection (no limit) stays final', async () => {
    const primary = await server((b) => ({ json: { jsonrpc: '2.0', id: b.id, error: { code: -32003, message: 'transaction rejected: nonce too low' } } }));
    const second = await server(() => ({}));
    const t = cooldownTransport([primary.url, second.url])({});
    await expect(t.request({ method: 'eth_chainId' })).rejects.toThrow();
    expect(second.hits.length).toBe(0);
  });

  it('other errors (HTTP 403, a method a provider refuses) fail over to the next endpoint', async () => {
    const primary = await server(() => ({ status: 403, json: { error: 'forbidden' } }));
    const second = await server(() => ({}));
    const t = cooldownTransport([primary.url, second.url])({});
    expect(await t.request({ method: 'eth_chainId' })).toBe('0x1');
    expect(primary.hits.length).toBe(1);
    expect(second.hits.length).toBe(1);
  });

  // Live lobby run on Plasma Testnet (2026-12-02): both public endpoints were limiting and a wizard
  // step failed with "Request exceeds defined limit."; the request now waits for a cool-down.
  it('when every endpoint is rate-limited, waits for the first cool-down and asks again, within a budget', async () => {
    const limit = (n: number) => {
      let calls = 0;
      return (b: { id: number }) => (++calls <= n ? { status: 429, json: { jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'Request exceeds defined limit.' } } } : {});
    };
    const a = await server(limit(1));
    const b = await server(limit(1));
    const t = cooldownTransport([a.url, b.url], { baseMs: 40, random: () => 0.5 })({});
    expect(await t.request({ method: 'eth_blockNumber' })).toBe('0x1');
    expect(a.hits.length + b.hits.length).toBe(3);
    const never = await server(limit(1000));
    const u = cooldownTransport([never.url], { baseMs: 20, random: () => 0.5, waitBudgetMs: 100 })({});
    await expect(u.request({ method: 'eth_blockNumber' })).rejects.toSatisfy(isRateLimited);
    expect(never.hits.length).toBeGreaterThan(1);
  });

  it('broadcastRaw asks every endpoint again after a pause only when all of them were rate-limited', async () => {
    let n = 0;
    const lim = (b: { id: number }) => (++n <= 2 ? { status: 429, json: { jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'limit' } } } : { json: { jsonrpc: '2.0', id: b.id, result: `0x${'ab'.repeat(32)}` } });
    const a = await server(lim);
    const b = await server(lim);
    expect(await broadcastRaw([a.url, b.url], [5])('0x01')).toBe(`0x${'ab'.repeat(32)}`);
    expect(a.hits.length + b.hits.length).toBe(4);
    const nonce = await server((b) => ({ json: { jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'nonce too low' } } }));
    await expect(broadcastRaw([nonce.url], [5])('0x01')).rejects.toThrow(/nonce too low/);
    expect(nonce.hits.length).toBe(1);
  });
});

// Regression (live run): the snapshot multicall named getBlockNumber on viem's multicall3Abi,
// which has only aggregate3, so every table poll failed with 'Function "getBlockNumber" not found'.
// This test goes through viem's real multicall encoding and an aggregate3 answer.
describe('AppSource through a real aggregate3 round trip', () => {
  const t = table(params({ maxSeats: 2 }), [{ owner: mkAddr('a'), established: true }], { hasHistory: false });
  const O = { xHi: 0n, xLo: 0n, yHi: 0n, yLo: 0n };
  const emptyRedeal: RedealView = { deckGen: 0, step: RedealStep.None, holders: 0, targets: 0, passStart: 0, passEnd: 0, cleanMask: 0, candC1: [], candC2: [], holeH1: [], holeH2: [], pairS1: [], pairZ: [] };
  const read = async (hand: HandView, redeal: RedealView) => {
    const results: Hex[] = [
      encodeFunctionResult({ abi: MULTICALL3_BLOCK_ABI, functionName: 'getBlockNumber', result: 900n }),
      encodeFunctionResult({ abi: MULTICALL3_BLOCK_ABI, functionName: 'getCurrentBlockTimestamp', result: 1_800_000_000n }),
      encodeFunctionResult({ abi: iTrustPokerAbi, functionName: 'tableView', result: t } as never),
      encodeFunctionResult({ abi: iTrustPokerAbi, functionName: 'handView', result: hand } as never),
      encodeFunctionResult({ abi: iTrustPokerAbi, functionName: 'obligations', result: [] } as never),
      encodeFunctionResult({
        abi: iTrustPokerAbi,
        functionName: 'nextHand',
        result: { handId: 4n, startBlock: 880n, n: 2, resilient: false, keyMask: 1, round: 0, ready: false, fingerprintMatches: true, roster: [0, 1], J: O, deckChain: `0x${'05'.padStart(64, '0')}` },
      } as never),
      encodeFunctionResult({ abi: iTrustPokerAbi, functionName: 'redealView', result: redeal } as never),
    ];
    const methods: string[] = [];
    const transport = custom({
      async request({ method, params }) {
        methods.push(method);
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: (params as [{ data: Hex }])[0].data });
        expect((args![0] as unknown[]).length).toBe(7);
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results.map((returnData) => ({ success: true, returnData })) });
      },
    });
    const chain = chainOf(profile('plasma-testnet'));
    const pc = createPublicClient({ chain, transport });
    const snap = await new AppSource(pc as never, CORE, 1n).readSnapshot(7n);
    expect(methods).toEqual(['eth_call']);
    return snap;
  };

  it('encodes the seven calls into one eth_call and decodes the snapshot', async () => {
    const snap = await read(idleHand(3n), emptyRedeal);
    expect(snap.blockNumber).toBe(900n);
    expect(snap.timestamp).toBe(1_800_000_000n);
    expect(snap.hand.handId).toBe(3n);
    expect(snap.next).toMatchObject({ handId: 4n, startBlock: 880n, n: 2, keyMask: 1, round: 0, roster: [0, 1], fingerprintMatches: true });
    expect(snap.redeal).toBeUndefined();
    expect(snap.table.seats[0]!.owner.toLowerCase()).toBe(mkAddr('a').toLowerCase());
    expect(encodeFunctionData({ abi: MULTICALL3_BLOCK_ABI, functionName: 'getBlockNumber' })).toBe('0x42cbb15c');
    expect(encodeFunctionData({ abi: MULTICALL3_BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' })).toBe('0x0f28c97d');
  });

  // The executor computes blinds and openings from redealView (PROTOCOL §9.3): a snapshot in
  // Redeal without it would leave a holder unable to fulfil its obligation.
  it('carries the new deck\'s exclusion in Redeal (PROTOCOL §9.3)', async () => {
    const redeal = { ...emptyRedeal, deckGen: 1, step: RedealStep.Blind, holders: 0b11, targets: 7, passStart: 0, passEnd: 2, candC1: [O, O], candC2: [O, O] };
    const snap = await read({ ...idleHand(3n), state: HandState.Redeal, redealStep: RedealStep.Blind, deckGen: 1, passEnd: 2 }, redeal);
    expect(snap.redeal).toMatchObject({ deckGen: 1, step: RedealStep.Blind, holders: 3, targets: 7, passStart: 0, passEnd: 2 });
    expect(snap.redeal!.candC1).toHaveLength(2);
  });
});

// THREAT_MODEL §4.5 / residual risk 13: two distinct endpoints form a quorum; a single one (anvil, one
// custom RPC) is trusted and reported as such.
describe('makeQuorum', () => {
  const core = '0x00000000000000000000000000000000000000cc' as const;
  it('needs two distinct endpoints; duplicates do not count', () => {
    expect(makeQuorum(5042002, ['https://a.example', 'https://b.example'], core).singleEndpoint).toBe(false);
    expect(makeQuorum(5042002, ['https://a.example', 'https://a.example'], core).singleEndpoint).toBe(true);
    expect(makeQuorum(31337, ['http://127.0.0.1:8545'], core).singleEndpoint).toBe(true);
  });
});
