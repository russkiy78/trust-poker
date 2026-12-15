// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby source (docs/CLIENT.md §4, PROTOCOL §4.6). Every refresh is one eth_call: `openTables`
// (the compact records of the tables where someone sits, 25 bytes plus 20 per seated player) and
// `nextTableId`, at one block through Multicall3. A table's summary (`tableInfos`: name, blinds,
// buy-in, seats, host, created block) is read once per session. Tables this device knows although
// nobody sits there (created here, invite links) are listed from their summaries.
// Recent empty tables: a table that empties, or is created and nobody
// sits down, stays listed with the time it became empty (`emptySince`); the screen hides it once
// that is older than the player's "hide empty" age. The scan notices such tables between two
// refreshes; the ones before the lobby opened come from one read of `TableCreated` and `SeatLeft`
// logs over that age only (MAX_RECENT_SECONDS at most), so what the lobby reads still does not
// grow with the age of the deployment or with how many tables were ever created.
// Private tables are filtered by the caller (host, seated, invited).
import type { Address, Chain, Hex, PublicClient, Transport } from 'viem';
import {
  HandState,
  OPEN_TABLES_PAGE,
  SeatStatus,
  Street,
  decodeOpenTables,
  iTrustPokerAbi,
  normalizeTableView,
  pagedContractEvents,
  readOpenTables,
  readTableInfos,
  type OpenTable,
  type Snapshot,
  type TableInfo,
  type TableView,
} from '@trust-poker/core';
import type { LobbyTable } from '../model/snapshot';
import { MAX_SEATS } from '../model/types';
import { clock } from '../port/clock';

/** The longest age the lobby reads logs for, in seconds: the "hide empty" field's limit (24 h). */
export const MAX_RECENT_SECONDS = 24 * 3600;
/** Empty tables listed at most (the most recent): a burst of new tables cannot flood the lobby. */
export const MAX_RECENT_TABLES = 50;
/** Blocks between the two headers that give the chain's pace (seconds per block). */
const PACE_SAMPLE = 1000n;
/** A failed log read is tried again after this long; the lobby goes on without it meanwhile. */
const HISTORY_RETRY_MS = 60_000;

const ZERO: Address = '0x0000000000000000000000000000000000000000';
const EMPTY_SEATS = Array.from({ length: MAX_SEATS }, () => ({ status: SeatStatus.Empty, owner: ZERO }));

export class LobbyScanner {
  /** Summaries read so far (one read per table per session). */
  private infos = new Map<string, TableInfo>();
  /** Ids whose summary could not be read (no such table): not asked again. */
  private missing = new Set<string>();
  /** Tables to list while nobody sits there: created on this device this session. */
  private known = new Set<string>();
  /** Hands started at a table when it was last seen open. */
  private handIds = new Map<string, bigint>();
  /** Tables nobody sits at that became empty, or were created, recently: id → unix seconds. */
  private emptied = new Map<string, number>();
  /** The open ids and `nextTableId` of the previous scan (null before the first). */
  private openBefore: ReadonlySet<string> | null = null;
  private nextIdBefore: bigint | null = null;
  /** The chain's pace at the first log read: a block, its time and seconds per block. */
  private pace: { block: bigint; time: number; perBlock: number } | null = null;
  /** First block the log read covers so far (null: not read yet). */
  private historyFrom: bigint | null = null;
  private historyRetryAt = 0;
  /** How far back the log read goes, in seconds: the player's "hide empty" age. */
  private recentSeconds = 3600;
  /** Block of the records returned by the last scan. */
  lastBlock = -1n;

  constructor(
    private readonly client: PublicClient<Transport, Chain>,
    private readonly core: Address,
    /** The deployment's first block: no log read goes further back. */
    private readonly deployBlock = 0n,
    private readonly onError: (message: string) => void = () => {},
  ) {}

  /** The player's "hide empty" age in seconds (at most MAX_RECENT_SECONDS): a larger one reads the logs further back once. */
  setRecentSeconds(seconds: number): void {
    this.recentSeconds = Math.min(Math.max(0, Number.isFinite(seconds) ? seconds : 0), MAX_RECENT_SECONDS);
  }

  /**
   * The open tables, the recent empty ones (`emptySince`), then `extra` (e.g. tables with an invite
   * link) and the tables created here, listed as empty when they are not open. One eth_call, plus
   * `tableInfos` for tables not seen before and, once, the logs of the recent past.
   */
  async scan(extra: readonly bigint[] = [], nowSec = clock.now()): Promise<LobbyTable[]> {
    const { blockNumber, tables, nextId } = await this.readHead();
    const open = new Set(tables.map((t) => t.tableId.toString()));
    this.noteEmptied(open, nextId, nowSec);
    await this.readHistory(blockNumber, open);
    const mine = new Set([...extra.map(String), ...this.known]);
    const recent = [...this.emptied]
      .filter(([id]) => !open.has(id) && !mine.has(id))
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_RECENT_TABLES);
    // Open and recently emptied tables exist: their summaries come in one call.
    await this.loadInfos([...tables.map((t) => t.tableId), ...recent.map(([id]) => BigInt(id))], true);
    const others = [...mine].filter((id) => !open.has(id)).map(BigInt);
    await this.loadInfos(others, false);
    const out: LobbyTable[] = [];
    for (const t of tables) {
      const info = this.infos.get(t.tableId.toString());
      if (info) out.push(this.entry(t, info));
    }
    const empty = (id: bigint, info: TableInfo): LobbyTable => ({ tableId: id, info, handId: this.handIds.get(id.toString()) ?? 0n, handState: HandState.Idle, street: Street.Preflop, seats: EMPTY_SEATS });
    for (const [id, since] of recent) {
      const info = this.infos.get(id);
      if (info) out.push({ ...empty(BigInt(id), info), emptySince: since });
    }
    for (const id of others) {
      const info = this.infos.get(id.toString());
      if (info) out.push(empty(id, info));
    }
    this.lastBlock = blockNumber;
    // The set's order is unspecified and changes when a table leaves it: list by id, as created.
    return out.sort((a, b) => (a.tableId < b.tableId ? -1 : a.tableId > b.tableId ? 1 : 0));
  }

  /**
   * `openTables` and `nextTableId` at one block: one Multicall3 call where the chain has it (the
   * table polls do the same, live/rpc.ts AppSource). More than a page of open tables reads the
   * other pages at that block.
   */
  private async readHead(): Promise<{ blockNumber: bigint; tables: OpenTable[]; nextId: bigint }> {
    const nextTableId = { address: this.core, abi: iTrustPokerAbi, functionName: 'nextTableId' } as const;
    if (!this.client.chain?.contracts?.multicall3) {
      const [{ blockNumber, tables }, nextId] = await Promise.all([readOpenTables(this.client, this.core), this.client.readContract(nextTableId as never) as Promise<bigint>]);
      return { blockNumber, tables, nextId };
    }
    const [page, nextId] = (await this.client.multicall({
      contracts: [{ address: this.core, abi: iTrustPokerAbi, functionName: 'openTables', args: [0n, OPEN_TABLES_PAGE] }, nextTableId],
      allowFailure: false,
      blockTag: 'latest',
    } as never)) as unknown as [readonly [bigint, bigint, Hex], bigint];
    const [blockNumber, total, first] = page;
    const tables = decodeOpenTables(first);
    for (let start = OPEN_TABLES_PAGE; start < total; start += OPEN_TABLES_PAGE) {
      const [, , more] = (await this.client.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'openTables', args: [start, OPEN_TABLES_PAGE], blockNumber } as never)) as readonly [bigint, bigint, Hex];
      tables.push(...decodeOpenTables(more));
    }
    return { blockNumber, tables, nextId };
  }

  /** Since the previous scan: tables that left the open set, and new tables nobody sat at, became empty now. */
  private noteEmptied(open: ReadonlySet<string>, nextId: bigint, nowSec: number): void {
    if (this.openBefore) for (const id of this.openBefore) if (!open.has(id)) this.emptied.set(id, nowSec);
    if (this.nextIdBefore !== null) for (let id = this.nextIdBefore; id < nextId; id++) if (!open.has(id.toString())) this.emptied.set(id.toString(), nowSec);
    for (const id of open) this.emptied.delete(id);
    this.openBefore = open;
    this.nextIdBefore = nextId;
  }

  /**
   * Tables created or left within the player's age before the first scan: `TableCreated` and
   * `SeatLeft` over that span, one request per page of the profile's rpc.logsBlockRange, read again
   * only for the older part when the player raises the age. A table empty now became empty at its
   * last such event. The span in blocks comes from the chain's pace over PACE_SAMPLE blocks; a
   * block's time is estimated from it (minutes matter here, not seconds). Errors are reported and
   * retried a minute later; the lobby goes on without the older tables meanwhile.
   */
  private async readHistory(head: bigint, open: ReadonlySet<string>): Promise<void> {
    if (this.recentSeconds === 0 || Date.now() < this.historyRetryAt) return;
    try {
      if (!this.pace) {
        const back = head - this.deployBlock < PACE_SAMPLE ? head - this.deployBlock : PACE_SAMPLE;
        const [now, then] = await Promise.all([this.client.getBlock({ blockNumber: head }), this.client.getBlock({ blockNumber: head - back })]);
        const perBlock = back > 0n ? Number(now.timestamp - then.timestamp) / Number(back) : 1;
        this.pace = { block: head, time: Number(now.timestamp), perBlock: perBlock > 0 ? perBlock : 1 };
      }
      const p = this.pace;
      const span = BigInt(Math.ceil(this.recentSeconds / p.perBlock));
      const from = p.block - span > this.deployBlock ? p.block - span : this.deployBlock;
      const to = this.historyFrom === null ? p.block : this.historyFrom - 1n;
      if (from > to) return;
      const logs = (await pagedContractEvents(this.client, { address: this.core, eventNames: ['TableCreated', 'SeatLeft'], fromBlock: from, toBlock: to })) as unknown as { args: { tableId: bigint }; blockNumber: bigint }[];
      const last = new Map<string, number>();
      for (const l of logs) {
        const id = l.args.tableId.toString();
        const at = Math.floor(p.time - Number(p.block - l.blockNumber) * p.perBlock);
        if (at > (last.get(id) ?? -Infinity)) last.set(id, at);
      }
      // A table seen emptying during the session keeps that (later) time.
      for (const [id, at] of last) if (!open.has(id) && at > (this.emptied.get(id) ?? -Infinity)) this.emptied.set(id, at);
      this.historyFrom = from;
    } catch (e) {
      this.historyRetryAt = Date.now() + HISTORY_RETRY_MS;
      this.onError(`recent tables: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  private entry(t: OpenTable, info: TableInfo): LobbyTable {
    this.handIds.set(t.tableId.toString(), t.handId);
    // The record carries the current bot limits and chat (a private table's host may change them).
    return { tableId: t.tableId, info: { ...info, maxMediumBots: t.maxMediumBots, maxStrongBots: t.maxStrongBots, chat: t.chat }, handId: t.handId, handState: t.state, street: t.street, seats: t.seats };
  }

  /**
   * Reads the summaries not cached yet. Open tables exist, so they go in one call; other ids may
   * name no table (a broken link), so each is read alone and a failure is remembered.
   */
  private async loadInfos(ids: readonly bigint[], exist: boolean): Promise<void> {
    const want = ids.filter((id) => !this.infos.has(id.toString()) && !this.missing.has(id.toString()));
    if (!want.length) return;
    if (exist) {
      const infos = await readTableInfos(this.client, this.core, want);
      want.forEach((id, i) => this.infos.set(id.toString(), infos[i]!));
      return;
    }
    for (const id of want) {
      try {
        const [info] = await readTableInfos(this.client, this.core, [id]);
        this.infos.set(id.toString(), info!);
      } catch (e) {
        if (/TableNotFound/.test((e as Error).message)) this.missing.add(id.toString());
        else throw e;
      }
    }
  }

  /** The table's summary (read once), e.g. its created block for the hand history. */
  async info(tableId: bigint): Promise<TableInfo> {
    const cached = this.infos.get(tableId.toString());
    if (cached) return cached;
    const [info] = await readTableInfos(this.client, this.core, [tableId]);
    this.infos.set(tableId.toString(), info!);
    return info!;
  }

  /** Lists a table created on this device before anyone sits there. */
  remember(id: bigint): void {
    this.known.add(id.toString());
  }

  /** The full table view, for the few calls that need more than the lobby shows (join, invites, host calls). */
  async readTable(tableId: bigint): Promise<TableView> {
    return normalizeTableView((await this.client.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [tableId] } as never)) as Record<string, unknown>);
  }
}

/**
 * The lobby with fresher table snapshots merged in (the open table and seated tables are polled
 * every 1–3 s, the lobby every 10 s): right after joining or leaving, "my tables" is already right.
 */
export function withFresherSnapshots(lobby: readonly LobbyTable[], lobbyBlock: bigint, snapshots: ReadonlyMap<string, Snapshot | null>): LobbyTable[] {
  return lobby.map((t) => {
    const s = snapshots.get(t.tableId.toString());
    if (!s || s.blockNumber <= lobbyBlock) return t;
    const p = s.table.params;
    return {
      ...t,
      info: { ...t.info, maxMediumBots: p.maxMediumBots, maxStrongBots: p.maxStrongBots, chat: p.chat },
      handId: s.table.handId,
      handState: s.hand.state as HandState,
      street: s.hand.street as Street,
      seats: s.table.seats.map((x) => ({ status: x.status, owner: x.owner })),
    };
  });
}
