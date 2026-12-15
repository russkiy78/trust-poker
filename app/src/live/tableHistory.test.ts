// SPDX-License-Identifier: MIT OR Apache-2.0
// The table's History tab loader (CLIENT §4): one eth_getLogs filter per window (topic 0 = the
// history's events, topic 1 = tableId), newest hands first, older pages on request, new hands on
// refresh, owners and posted blinds from the state before each hand.
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, getAbiItem, hexToBigInt, numberToHex, pad, type AbiEvent, type Hex, type RpcLog } from 'viem';
import { iTrustPokerAbi } from '@trust-poker/core';
import { ME, mkAddr, params, table } from '../mock/build';
import { Action, HandOutcome, HandState, Street } from '../model/types';
import { FIRST_WINDOW_BLOCKS, TABLE_HISTORY_PAGE, TableHistory } from './tableHistory';

const CORE = '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248';
const BOB = mkAddr('bob');
const P = params({ bigBlind: 10n });

let txN = 0;
function rpcLog(eventName: string, args: Record<string, unknown>, block: bigint, logIndex = 0): RpcLog {
  const item = getAbiItem({ abi: iTrustPokerAbi, name: eventName } as never) as AbiEvent;
  const indexed = Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name!, args[i.name!]]));
  const rest = item.inputs.filter((i) => !i.indexed);
  return {
    address: CORE.toLowerCase() as Hex,
    topics: encodeEventTopics({ abi: iTrustPokerAbi, eventName, args: indexed } as never) as never,
    data: encodeAbiParameters(rest, rest.map((i) => args[i.name!]) as never),
    blockNumber: numberToHex(block),
    blockHash: `0x${'11'.repeat(32)}`,
    transactionHash: `0x${(++txN).toString(16).padStart(64, '0')}`,
    transactionIndex: '0x0',
    logIndex: numberToHex(logIndex),
    removed: false,
  } as RpcLog;
}

/** A heads-up hand at `block`: seat 1 (SB, button) folds, seat 0 (BB) wins the blinds. */
function hand(tableId: bigint, handId: bigint, block: bigint, outcome: HandOutcome | null = HandOutcome.Settled): RpcLog[] {
  const out = [
    rpcLog('HandStarted', { tableId, handId, roster: [0, 1], buttonSeat: 1, sbSeat: 1, bbSeat: 0, posters: 0, resilient: false }, block, 0),
    rpcLog('StateChanged', { tableId, handId, state: HandState.Bet, street: Street.Preflop, deadline: 0n }, block, 1),
    rpcLog('ActionTaken', { tableId, handId, seat: 1, action: Action.Fold, streetTotal: 5n, timedOut: false }, block + 1n),
  ];
  if (outcome !== null) {
    out.push(rpcLog('PotAwarded', { tableId, handId, level: 0, amount: 15n, winners: [0] }, block + 2n, 0));
    out.push(rpcLog('HandEnded', { tableId, handId, outcome }, block + 2n, 1));
  }
  return out;
}

/** A chain whose node applies eth_getLogs filters (address, block range, topic alternatives). */
function chain(logs: RpcLog[], head: bigint) {
  const requests: { from: bigint; to: bigint; topics: (Hex | Hex[] | null)[] }[] = [];
  const st = { head };
  const client = {
    chain: { contracts: {} },
    getBlockNumber: async () => st.head,
    request: async ({ method, params: [f] }: { method: string; params: [{ fromBlock: Hex; toBlock: Hex; topics: (Hex | Hex[] | null)[] }] }) => {
      expect(method).toBe('eth_getLogs');
      const from = hexToBigInt(f.fromBlock);
      const to = hexToBigInt(f.toBlock);
      expect(to - from).toBeLessThan(10_000n);
      requests.push({ from, to, topics: f.topics });
      return logs.filter((l) => {
        const b = hexToBigInt(l.blockNumber!);
        if (b < from || b > to) return false;
        return f.topics.every((want, i) => want === null || (Array.isArray(want) ? want.includes(l.topics[i]!) : want === l.topics[i]));
      });
    },
    // Seat 0 is the viewer, seat 1 Bob; Bob's stack is only 3 before hand 2 (a short small blind).
    readContract: async ({ blockNumber }: { blockNumber?: bigint }) =>
      table(P, [{ owner: ME }, { owner: BOB, stack: blockNumber !== undefined && blockNumber < 30_000n && blockNumber >= 19_000n ? 3n : 1000n }]),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_000_000n + blockNumber }),
  };
  return { client: client as never, requests, st };
}

describe('TableHistory (CLIENT §4, the table window History tab)', () => {
  it('reads only this table and only the history events, newest page first, then older pages to the creation', async () => {
    const created = 1_000n;
    const logs = [
      rpcLog('TableCreated', { tableId: 5n, host: BOB, params: { ...P, inviteSigner: `0x${'00'.repeat(20)}` } }, created),
      ...hand(5n, 1n, 2_000n),
      ...hand(5n, 2n, 20_000n),
      ...hand(9n, 1n, 20_500n), // another table: never returned
      ...hand(5n, 3n, 39_000n),
      ...hand(5n, 4n, 39_900n, null), // still running: on the Hand tab, not in the history
    ];
    const { client, requests } = chain(logs, 40_000n);
    const h = new TableHistory({ client, core: CORE, tableId: 5n, lowest: 0n });
    await h.refresh();
    // Every request filters on the table id and on ten event types (some RPCs accept at most ten).
    for (const r of requests) {
      expect(r.topics[1]).toBe(pad(numberToHex(5n), { size: 32 }));
      expect((r.topics[0] as Hex[]).length).toBe(10);
    }
    // The first window is the newest FIRST_WINDOW_BLOCKS; windows widen and stop at the page or the creation.
    expect(requests[0]).toMatchObject({ from: 40_000n - FIRST_WINDOW_BLOCKS + 1n, to: 40_000n });
    expect(h.records.map((r) => r.handId)).toEqual([3n, 2n, 1n]);
    expect(h.complete).toBe(true);
    // Owners at hand start and posted blinds: Bob had only 3 before hand 2.
    const h2 = h.records.find((r) => r.handId === 2n)!;
    expect(h2.owners).toEqual({ 0: ME, 1: BOB });
    expect(h2.blinds).toEqual([
      { seat: 1, kind: 'sb', amount: 3n },
      { seat: 0, kind: 'bb', amount: 10n },
    ]);
    expect(h2.time).toBe(1_000_000 + 20_000);
    expect(h.records.find((r) => r.handId === 3n)!.blinds[0]!.amount).toBe(5n);
  });

  it('stops a page after about TABLE_HISTORY_PAGE hands; "older" continues from there', async () => {
    const logs: RpcLog[] = [];
    // 60 hands, one per 50 blocks, from block 100_000 on.
    for (let i = 1n; i <= 60n; i++) logs.push(...hand(1n, i, 100_000n + 50n * i));
    const head = 100_000n + 50n * 60n + 10n;
    const { client } = chain(logs, head);
    const h = new TableHistory({ client, core: CORE, tableId: 1n, lowest: 99_000n });
    await h.refresh();
    expect(h.records.length).toBeGreaterThanOrEqual(TABLE_HISTORY_PAGE);
    expect(h.records.length).toBeLessThan(60);
    expect(h.records[0]!.handId).toBe(60n);
    expect(h.complete).toBe(false);
    while (!h.complete) await h.older();
    expect(h.records.map((r) => r.handId)).toEqual(Array.from({ length: 60 }, (_, i) => BigInt(60 - i)));
  });

  it('adds the hands that ended since the last read, without reading the old ones again', async () => {
    const logs = [...hand(2n, 1n, 500n), ...hand(2n, 2n, 900n, null)];
    const { client, requests, st } = chain(logs, 1_000n);
    const h = new TableHistory({ client, core: CORE, tableId: 2n, lowest: 400n });
    await h.refresh();
    expect(h.records.map((r) => r.handId)).toEqual([1n]);
    // Hand 2 ends, hand 3 starts and ends.
    logs.push(rpcLog('PotAwarded', { tableId: 2n, handId: 2n, level: 0, amount: 15n, winners: [0] }, 1_100n, 0));
    logs.push(rpcLog('HandEnded', { tableId: 2n, handId: 2n, outcome: HandOutcome.Settled }, 1_100n, 1));
    logs.push(...hand(2n, 3n, 1_200n));
    st.head = 1_300n;
    const before = requests.length;
    await h.refresh();
    expect(h.records.map((r) => r.handId)).toEqual([3n, 2n, 1n]);
    // One request from just before the last read block (overlap for lagging backends) to the head.
    expect(requests.length - before).toBe(1);
    expect(requests.at(-1)!.to).toBe(1_300n);
    expect(requests.at(-1)!.from).toBeGreaterThan(900n);
  });

  it('crosses a long idle stretch over several requests per page, never past the lowest block', async () => {
    const logs = [...hand(3n, 1n, 1_000n), ...hand(3n, 2n, 500_000n)];
    const { client, requests } = chain(logs, 500_100n);
    const h = new TableHistory({ client, core: CORE, tableId: 3n, lowest: 900n });
    await h.refresh();
    expect(h.records.map((r) => r.handId)).toEqual([2n]);
    expect(h.complete).toBe(false);
    while (!h.complete) await h.older();
    expect(h.records.map((r) => r.handId)).toEqual([2n, 1n]);
    expect(requests.every((r) => r.from >= 900n)).toBe(true);
  });
});
