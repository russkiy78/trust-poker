// SPDX-License-Identifier: MIT OR Apache-2.0
// The lobby model (docs/CLIENT.md §4). PROTOCOL §4.6: the lobby lists the tables where someone
// sits, from the core's compact records. A public table nobody sits at is listed while it has been
// empty for less than an age the player sets, one hour by default: it still exists afterwards
// and its link still works. Also: who sits
// where ("Players now").
import type { LobbyTable } from './snapshot';
import { HandState, SeatStatus, type Address, type HandView, type TableInfo, type TableView } from './types';

/** The default age after which an empty public table leaves the lobby, in hours. */
export const DEFAULT_HIDE_EMPTY_HOURS = 1;

/** The largest age the player may set, in hours: the lobby reads at most this much history (live/lobby.ts). */
export const MAX_HIDE_EMPTY_HOURS = 24;

/**
 * The age typed into the lobby's "hide empty" field, in hours: a number from 0 to
 * MAX_HIDE_EMPTY_HOURS, with a point or a comma as the decimal separator. Anything else is null.
 */
export function parseHideEmptyHours(text: string): number | null {
  const s = text.trim().replace(',', '.');
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  const h = Number(s);
  return Number.isFinite(h) && h <= MAX_HIDE_EMPTY_HOURS ? h : null;
}

/**
 * A public table nobody has sat at for more than `maxEmptySeconds`: no seat taken and empty since
 * longer ago. Tables listed for this device (created here, invite links) carry no `emptySince` and
 * are never hidden.
 */
export function isStaleTable(t: LobbyTable, nowSec: number, maxEmptySeconds: number): boolean {
  const empty = t.handState === HandState.Idle && t.seats.every((s) => s.status === SeatStatus.Empty);
  return !t.info.isPrivate && empty && t.emptySince !== undefined && nowSec - t.emptySince > maxEmptySeconds;
}

/** The summary of a table from its full view (PROTOCOL §4.6: what `tableInfos` returns). */
export function tableInfoFromView(t: TableView, createdBlock = 0n): TableInfo {
  const p = t.params;
  return {
    createdBlock,
    mode: p.mode,
    maxSeats: p.maxSeats,
    isPrivate: !/^0x0{40}$/i.test(t.inviteSigner),
    actionTimeout: p.timeouts.action,
    smallBlind: p.smallBlind,
    bigBlind: p.bigBlind,
    minBuyIn: p.minBuyIn,
    maxBuyIn: p.maxBuyIn,
    bond: p.bond,
    host: t.host,
    hostOperator: t.hostOperator,
    maxMediumBots: p.maxMediumBots,
    maxStrongBots: p.maxStrongBots,
    chat: p.chat,
    name: p.name,
    dynamicPenalty: p.dynamicPenalty,
  };
}

/** The lobby's entry for a table from its full views (a table engine's snapshot, mock data). */
export function lobbyTableFromView(tableId: bigint, t: TableView, hand: Pick<HandView, 'state' | 'street'>, createdBlock = 0n): LobbyTable {
  return {
    tableId,
    info: tableInfoFromView(t, createdBlock),
    handId: t.handId,
    handState: hand.state,
    street: hand.street,
    seats: t.seats.map((s) => ({ status: s.status, owner: s.owner })),
  };
}

/** Seats taken. */
export const seatedCount = (t: LobbyTable): number => t.seats.filter((s) => s.status !== SeatStatus.Empty).length;

/** The first free seat of the table, or -1. */
export const firstFreeSeat = (t: LobbyTable): number => t.seats.slice(0, t.info.maxSeats).findIndex((s) => s.status === SeatStatus.Empty);

/** `owner` holds a seat at the table. */
export const seatsOwner = (t: LobbyTable, owner: string | null | undefined): boolean =>
  !!owner && t.seats.some((s) => s.status !== SeatStatus.Empty && s.owner.toLowerCase() === owner.toLowerCase());

/**
 * What a seated player is doing (CLIENT §4 "Players now"): in a hand, between hands at a table
 * with an opponent, alone at a table, or sitting out.
 */
export type SeatActivity = 'playing' | 'waiting' | 'alone' | 'sittingOut';

export interface PlayerNow {
  owner: Address;
  activity: SeatActivity;
  /** The table of the player's most active seat (the lowest id among equals). */
  table: LobbyTable;
  /** Further tables where the player is seated. */
  moreTables: number;
}

const ACTIVITY_RANK: Record<SeatActivity, number> = { playing: 0, waiting: 1, alone: 2, sittingOut: 3 };

/**
 * Everyone seated at the given tables, one row per owner, most active first. The chain only knows
 * seats: a viewer who has the site open without sitting down is not on it.
 */
export function playersNow(lobby: readonly LobbyTable[]): PlayerNow[] {
  const byOwner = new Map<string, PlayerNow>();
  for (const t of [...lobby].sort((a, b) => (a.tableId < b.tableId ? -1 : a.tableId > b.tableId ? 1 : 0))) {
    const seats = t.seats.slice(0, t.info.maxSeats).filter((s) => s.status !== SeatStatus.Empty);
    const ready = seats.filter((s) => s.status === SeatStatus.Ready).length;
    for (const s of seats) {
      const activity: SeatActivity = s.status === SeatStatus.SittingOut ? 'sittingOut' : t.handState !== HandState.Idle ? 'playing' : ready >= 2 ? 'waiting' : 'alone';
      const key = s.owner.toLowerCase();
      const prev = byOwner.get(key);
      if (!prev) byOwner.set(key, { owner: s.owner, activity, table: t, moreTables: 0 });
      else if (ACTIVITY_RANK[activity] < ACTIVITY_RANK[prev.activity]) byOwner.set(key, { owner: s.owner, activity, table: t, moreTables: prev.moreTables + 1 });
      else prev.moreTables++;
    }
  }
  // Stable: equal ranks keep the table order.
  return [...byOwner.values()].sort((a, b) => ACTIVITY_RANK[a.activity] - ACTIVITY_RANK[b.activity]);
}
