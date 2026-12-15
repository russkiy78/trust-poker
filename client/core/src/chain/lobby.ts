// SPDX-License-Identifier: MIT OR Apache-2.0
// PROTOCOL §4.6: the lobby views. `openTables` serves the tables where someone sits as
// compact records (25 bytes plus 20 per occupied seat); `tableInfos` serves a table's summary,
// which a client reads once per table. A lobby needs no logs: what it reads depends only on the
// open tables, not on the age of the deployment or on how many tables were ever created.
import { bytesToHex, getAddress, hexToBytes, type Address, type Chain, type Hex, type PublicClient, type Transport } from 'viem';
import { iTrustPokerAbi } from './abi/ITrustPoker';
import { MAX_SEATS } from '../protocol/constants';
import { SeatStatus, type HandState, type Street, type TableMode } from './types';

/** PROTOCOL §4.6: what a lobby shows of a table and what never changes after creation. */
export interface TableInfo {
  /** The block of `createTable` (where the table's history starts). */
  createdBlock: bigint;
  maxSeats: number;
  /** §4.1: `Resilient` (escrow and recovery) or `Strict`; never changes. */
  mode: TableMode;
  /** §4.1, §8.12: dynamic penalties, 0 = off, else 50, 75 or 100; never changes. */
  dynamicPenalty: number;
  /** `inviteSigner ≠ 0`; never changes (§4.3). */
  isPrivate: boolean;
  /** Seconds (§4.4). */
  actionTimeout: number;
  smallBlind: bigint;
  bigBlind: bigint;
  minBuyIn: bigint;
  maxBuyIn: bigint;
  bond: bigint;
  host: Address;
  hostOperator: Address;
  /** Current values when read: a private table's host may change them (§4.3). */
  maxMediumBots: number;
  maxStrongBots: number;
  chat: boolean;
  name: string;
}

export interface OpenTableSeat {
  status: SeatStatus;
  /** The zero address for an empty seat. */
  owner: Address;
}

/** One record of `openTables` (PROTOCOL §4.6). */
export interface OpenTable {
  tableId: bigint;
  /** Hands started at the table. */
  handId: bigint;
  state: HandState;
  street: Street;
  maxMediumBots: number;
  maxStrongBots: number;
  chat: boolean;
  isPrivate: boolean;
  /** Seats 0..8 (`MAX_SEATS`); seats beyond the table's `maxSeats` are empty. */
  seats: readonly OpenTableSeat[];
}

const HEAD = 25;
const OWNER = 20;
const ZERO: Address = '0x0000000000000000000000000000000000000000';

const uint = (b: Uint8Array, at: number, len: number): bigint => {
  let v = 0n;
  for (let i = 0; i < len; i++) v = (v << 8n) | BigInt(b[at + i]!);
  return v;
};

/** The records of `openTables`' `entries`; throws if the bytes do not split into whole records. */
export function decodeOpenTables(entries: Hex): OpenTable[] {
  const b = hexToBytes(entries);
  const out: OpenTable[] = [];
  let p = 0;
  while (p < b.length) {
    if (b.length - p < HEAD) throw new Error('openTables: truncated record');
    const occupied = Number(uint(b, p + 21, 2));
    const sittingOut = Number(uint(b, p + 23, 2));
    const flags = b[p + 20]!;
    const seats: OpenTableSeat[] = [];
    let q = p + HEAD;
    for (let s = 0; s < MAX_SEATS; s++) {
      if (!((occupied >> s) & 1)) {
        seats.push({ status: SeatStatus.Empty, owner: ZERO });
        continue;
      }
      if (q + OWNER > b.length) throw new Error('openTables: truncated record');
      seats.push({ status: (sittingOut >> s) & 1 ? SeatStatus.SittingOut : SeatStatus.Ready, owner: getAddress(bytesToHex(b.subarray(q, q + OWNER))) });
      q += OWNER;
    }
    if (occupied >> MAX_SEATS) throw new Error('openTables: seat bit beyond the last seat');
    out.push({
      tableId: uint(b, p, 8),
      handId: uint(b, p + 8, 8),
      state: b[p + 16]! as HandState,
      street: b[p + 17]! as Street,
      maxMediumBots: b[p + 18]!,
      maxStrongBots: b[p + 19]!,
      chat: (flags & 1) !== 0,
      isPrivate: (flags & 2) !== 0,
      seats,
    });
    p = q;
  }
  return out;
}

export function normalizeTableInfo(raw: Record<string, unknown>): TableInfo {
  return {
    createdBlock: raw.createdBlock as bigint,
    maxSeats: Number(raw.maxSeats),
    mode: Number(raw.mode) as TableMode,
    dynamicPenalty: Number(raw.dynamicPenalty ?? 0),
    isPrivate: raw.isPrivate as boolean,
    actionTimeout: Number(raw.actionTimeout),
    smallBlind: raw.smallBlind as bigint,
    bigBlind: raw.bigBlind as bigint,
    minBuyIn: raw.minBuyIn as bigint,
    maxBuyIn: raw.maxBuyIn as bigint,
    bond: raw.bond as bigint,
    host: raw.host as Address,
    hostOperator: raw.hostOperator as Address,
    maxMediumBots: Number(raw.maxMediumBots),
    maxStrongBots: Number(raw.maxStrongBots),
    chat: raw.chat as boolean,
    name: raw.name as string,
  };
}

/** Records per `openTables` call: about 30k gas each, so a page stays near 6M gas (ARCHITECTURE §4). */
export const OPEN_TABLES_PAGE = 200n;
/** Ids per `tableInfos` call. */
export const TABLE_INFOS_CHUNK = 100;

type Client = PublicClient<Transport, Chain>;

/**
 * Every open table, read at one block: one call while they fit a page; further pages are read at
 * the block the first one returned (the set's order changes when a table leaves it).
 */
export async function readOpenTables(client: Client, core: Address, page = OPEN_TABLES_PAGE): Promise<{ blockNumber: bigint; tables: OpenTable[] }> {
  const call = (start: bigint, blockNumber?: bigint) =>
    client.readContract({ address: core, abi: iTrustPokerAbi, functionName: 'openTables', args: [start, page], ...(blockNumber !== undefined ? { blockNumber } : {}) } as never) as Promise<
      readonly [bigint, bigint, Hex]
    >;
  const [blockNumber, total, first] = await call(0n);
  const tables = decodeOpenTables(first);
  for (let start = page; start < total; start += page) {
    const [, , more] = await call(start, blockNumber);
    tables.push(...decodeOpenTables(more));
  }
  return { blockNumber, tables };
}

/** Summaries of `ids`, in order (`TABLE_INFOS_CHUNK` per call). Rejects an id of no table. */
export async function readTableInfos(client: Client, core: Address, ids: readonly bigint[]): Promise<TableInfo[]> {
  const out: TableInfo[] = [];
  for (let i = 0; i < ids.length; i += TABLE_INFOS_CHUNK) {
    const raw = (await client.readContract({ address: core, abi: iTrustPokerAbi, functionName: 'tableInfos', args: [ids.slice(i, i + TABLE_INFOS_CHUNK)] } as never)) as readonly Record<string, unknown>[];
    out.push(...raw.map(normalizeTableInfo));
  }
  return out;
}
