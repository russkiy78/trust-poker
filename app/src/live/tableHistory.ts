// SPDX-License-Identifier: MIT OR Apache-2.0
// Hand history of one table (docs/CLIENT.md §4, the table's History tab): every hand played at the
// table, newest first, for any viewer. Every table event indexes `tableId` as topic 1, so the
// table's logs are read with one eth_getLogs filter (topic 0 = the events the history uses, topic 1
// = tableId) instead of all core logs, a fraction of the data.
// The log is read backwards in pages of about TABLE_HISTORY_PAGE hands, so a table that has played
// thousands of hands opens at once; older pages load on request, newer hands on refresh.
// Posted blinds follow the client decision (min(blind, stack at hand start), CLIENT §4) and seat owners are
// those at hand start; both come from tableView one block before HandStarted, read in one
// Multicall3 eth_call together with that block's timestamp. If the RPC cannot serve that
// historical state, the nominal blinds are shown and the time comes from the HandStarted block.
import { encodeEventTopics, formatLog, numberToHex, pad, parseEventLogs, type Address, type Chain, type Hex, type Log, type PublicClient, type RpcLog, type Transport } from 'viem';
import { NONE, iTrustPokerAbi, logsBlockRange, normalizeTableView } from '@trust-poker/core';
import { buildHistory, type HandRecord, type PokerEvent } from '../model/events';
import { toPokerEvent } from './decode';
import { LOG_OVERLAP_BLOCKS, MULTICALL3_BLOCK_ABI, mergeLogs } from './rpc';

/** Hands one page aims for (a window of blocks may hold more). */
export const TABLE_HISTORY_PAGE = 20;
/** First window of a backward scan, in blocks (about 33 minutes on Plasma); doubles while windows hold few hands. */
export const FIRST_WINDOW_BLOCKS = 2_000n;
/** Requests per page at most: a long idle stretch is crossed over several "older hands" requests. */
export const MAX_WINDOWS_PER_PAGE = 24;
/** Historical reads in parallel (public endpoints limit the requests per second). */
const EXTRA_CONCURRENCY = 4;

/**
 * Events the history is built from, plus TableCreated (the table's first block: the scan is
 * complete). Ten topic-0 alternatives: some RPC endpoints accept at most ten.
 */
const EVENTS = ['TableCreated', 'HandStarted', 'StateChanged', 'ActionTaken', 'CardRevealed', 'Mucked', 'OffenderPenalized', 'PotAwarded', 'PenaltiesShared', 'HandEnded'] as const;
const TOPICS0: Hex[] = EVENTS.map((eventName) => encodeEventTopics({ abi: iTrustPokerAbi, eventName } as never)[0] as Hex);

interface HandExtra {
  time: number;
  owners?: Record<number, string>;
  posted?: { sb?: bigint; bb: bigint };
}

const nameOf = (l: Log): string | undefined => (l as unknown as { eventName?: string }).eventName;
const maxB = (a: bigint, b: bigint) => (a > b ? a : b);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);

export interface TableHistoryDeps {
  client: PublicClient<Transport, Chain>;
  core: Address;
  tableId: bigint;
  /** The table's TableCreated block if known, else the deployment's start block: the scan stops there. */
  lowest: bigint;
}

export class TableHistory {
  /** Logs of the table in blocks [from, to], chain order. */
  private logs: Log[] = [];
  private from: bigint | null = null;
  private to = -1n;
  private extras = new Map<string, HandExtra>();
  private reachedStart = false;
  private blinds: { sb: bigint; bb: bigint } | null = null;
  records: HandRecord[] = [];

  constructor(private readonly d: TableHistoryDeps) {}

  get tableId(): bigint {
    return this.d.tableId;
  }

  /** Every hand since the table was created has been read. */
  get complete(): boolean {
    return this.reachedStart;
  }

  /** Blocks one eth_getLogs request may span, minus one (the network profile's rpc.logsBlockRange). */
  private get page(): bigint {
    return logsBlockRange(this.d.client.chain?.id ?? 0);
  }

  /** Hands that ended since the last read; the first call reads the newest page. */
  async refresh(): Promise<void> {
    const head = await this.d.client.getBlockNumber({ cacheTime: 0 });
    if (this.from === null) {
      this.to = head;
      await this.back(head);
    } else if (head > this.to) {
      // Overlap: a lagging backend may have answered the last read without its newest blocks.
      const start = maxB(this.to + 1n - LOG_OVERLAP_BLOCKS, this.from);
      const page = this.page;
      for (let lo = start; lo <= head; lo += page + 1n) this.add(await this.read(lo, minB(lo + page, head)));
      this.to = head;
    }
    await this.build();
  }

  /** About one page of older hands. */
  async older(): Promise<void> {
    if (this.reachedStart || this.from === null) return;
    await this.back(this.from - 1n);
    await this.build();
  }

  /** Reads windows backwards from `top` until a page of hands, the table's creation, or the request cap. */
  private async back(top: bigint): Promise<void> {
    let window = FIRST_WINDOW_BLOCKS;
    let hands = 0;
    for (let i = 0; i < MAX_WINDOWS_PER_PAGE && !this.reachedStart && hands < TABLE_HISTORY_PAGE; i++) {
      const lo = maxB(top - window + 1n, this.d.lowest);
      const logs = lo <= top ? await this.read(lo, top) : [];
      this.add(logs);
      this.from = lo;
      const found = logs.filter((l) => nameOf(l) === 'HandStarted').length;
      hands += found;
      if (lo <= this.d.lowest || logs.some((l) => nameOf(l) === 'TableCreated')) this.reachedStart = true;
      top = lo - 1n;
      // Few hands in this window: the next one is wider, up to what one request may span.
      if (found < TABLE_HISTORY_PAGE / 2) window = minB(window * 2n, this.page + 1n);
    }
  }

  private async read(fromBlock: bigint, toBlock: bigint): Promise<Log[]> {
    const raw = (await this.d.client.request({
      method: 'eth_getLogs',
      params: [{ address: this.d.core, fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock), topics: [TOPICS0, pad(numberToHex(this.d.tableId), { size: 32 })] }],
    } as never)) as RpcLog[];
    const logs = parseEventLogs({ abi: iTrustPokerAbi, logs: raw.map((l) => formatLog(l)), strict: false }) as unknown as Log[];
    // topic 1 is tableId in every one of these events; the check guards against a sloppy filter.
    return logs.filter((l) => (l as unknown as { args?: { tableId?: bigint } }).args?.tableId === this.d.tableId);
  }

  private add(logs: readonly Log[]): void {
    this.logs = mergeLogs(this.logs, logs);
  }

  private async build(): Promise<void> {
    const blinds = await this.tableBlinds();
    const started = this.logs.filter((l) => nameOf(l) === 'HandStarted' && l.blockNumber !== null);
    const missing = started.filter((l) => !this.extras.has(this.handKey(l)));
    for (let i = 0; i < missing.length; i += EXTRA_CONCURRENCY) {
      await Promise.all(missing.slice(i, i + EXTRA_CONCURRENCY).map(async (l) => this.extras.set(this.handKey(l), await this.extra(l, blinds))));
    }
    const events: PokerEvent[] = [];
    for (const l of this.logs) {
      const e = toPokerEvent(l, nameOf(l) === 'HandStarted' ? (this.extras.get(this.handKey(l))?.time ?? 0) : 0);
      if (e) events.push(e);
    }
    const posted = new Map<bigint, { sb?: bigint; bb: bigint }>();
    for (const [k, x] of this.extras) if (x.posted) posted.set(BigInt(k), x.posted);
    // Hands still running are on the Hand tab; the history holds finished ones.
    this.records = buildHistory(this.d.tableId, events, blinds, posted)
      .filter((r) => r.outcome !== null)
      .map((r) => {
        const owners = this.extras.get(String(r.handId))?.owners;
        return owners ? { ...r, owners } : r;
      });
  }

  private handKey(l: Log): string {
    return String((l as unknown as { args: { handId: bigint } }).args.handId);
  }

  /** The table's blinds (fixed at creation). */
  private async tableBlinds(): Promise<{ sb: bigint; bb: bigint }> {
    if (!this.blinds) {
      const tv = normalizeTableView((await this.d.client.readContract({ address: this.d.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [this.d.tableId] } as never)) as Record<string, unknown>);
      this.blinds = { sb: tv.params.smallBlind, bb: tv.params.bigBlind };
    }
    return this.blinds;
  }

  /** Time, owners and posted blinds of the hand started by `l`, from the state one block before it. */
  private async extra(l: Log, blinds: { sb: bigint; bb: bigint }): Promise<HandExtra> {
    const block = l.blockNumber!;
    const a = (l as unknown as { args: { sbSeat: number | bigint; bbSeat: number | bigint } }).args;
    try {
      const { table, time } = await this.stateBefore(block);
      const sbSeat = Number(a.sbSeat);
      const bbSeat = Number(a.bbSeat);
      return {
        time,
        owners: Object.fromEntries(table.seats.map((x, i) => [i, x.owner] as const).filter(([, o]) => !/^0x0{40}$/i.test(o))),
        posted: {
          ...(sbSeat !== NONE ? { sb: minB(blinds.sb, table.seats[sbSeat]!.stack) } : {}),
          bb: minB(blinds.bb, table.seats[bbSeat]!.stack),
        },
      };
    } catch {
      // No historical state on this RPC: nominal blinds, owners unknown, time from the block header.
      try {
        return { time: Number((await this.d.client.getBlock({ blockNumber: block })).timestamp) };
      } catch {
        return { time: 0 };
      }
    }
  }

  private async stateBefore(block: bigint): Promise<{ table: ReturnType<typeof normalizeTableView>; time: number }> {
    const c = this.d.client;
    const mc = c.chain?.contracts?.multicall3?.address;
    const blockNumber = block - 1n;
    if (mc) {
      const [ts, tv] = (await c.multicall({
        allowFailure: false,
        blockNumber,
        contracts: [
          { address: mc, abi: MULTICALL3_BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' },
          { address: this.d.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [this.d.tableId] },
        ],
      } as never)) as unknown as [bigint, Record<string, unknown>];
      return { table: normalizeTableView(tv), time: Number(ts) };
    }
    const tv = normalizeTableView((await c.readContract({ address: this.d.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [this.d.tableId], blockNumber } as never)) as Record<string, unknown>);
    return { table: tv, time: Number((await c.getBlock({ blockNumber: block })).timestamp) };
  }
}
