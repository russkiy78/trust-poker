// SPDX-License-Identifier: MIT OR Apache-2.0
// Fill logic (pure): which free bots join which public tables, from a lobby snapshot.
// A table is filled when it is public (inviteSigner = 0), at least one human (a seat owner that is
// neither a bot of this roster nor a seat that declared itself a bot) is seated, ready and not
// leaving, and seats are free. Bots per table: up to min(maxBotsPerTable, maxSeats − humans,
// maxPlayers − humans) — heads-up gets one bot, bigger tables up to min(maxSeats, humans + 5)
// players with the default of five bots per table.
// Never more than MAX_BOTS_PER_TABLE bots at one table.
// PROTOCOL §4.1, §4.2: a bot joins only while the table's limit for its kind (maxMediumBots,
// maxStrongBots) leaves room, counting every seat that declared that kind (other rosters' bots
// too); new tables allow none unless their creator chose otherwise.
import { BotKind as SeatKind, SeatStatus, type Address, type SeatView, type TableView } from '@trust-poker/core';
import type { BotKind } from './policy/strategy';

export interface FillConfig {
  /** Bots per table at most (default and ceiling MAX_BOTS_PER_TABLE). */
  maxBotsPerTable: number;
  /** Players per table at most, humans included (null: the table's maxSeats). */
  maxPlayers: number | null;
  /** Fill only tables with these ids (null: every public table). */
  onlyTables: ReadonlySet<string> | null;
}

/** At most five bots at one table; `--bots-per-table` above it is refused. */
export const MAX_BOTS_PER_TABLE = 5;

export const DEFAULT_FILL: FillConfig = { maxBotsPerTable: MAX_BOTS_PER_TABLE, maxPlayers: null, onlyTables: null };

export interface FillTable {
  tableId: bigint;
  table: TableView;
}

export interface Join {
  tableId: bigint;
  seat: number;
  owner: Address;
}

/** The `join` declaration of a bot kind (PROTOCOL §4.2). */
export const SEAT_KIND: Readonly<Record<BotKind, SeatKind>> = { medium: SeatKind.Medium, strong: SeatKind.Strong };

/** The table's limit for `kind` (PROTOCOL §4.1). */
export function kindLimit(t: TableView, kind: BotKind): number {
  return kind === 'strong' ? t.params.maxStrongBots : t.params.maxMediumBots;
}

/** Occupied seats that declared `kind` (any roster). */
export function declaredOf(t: TableView, kind: BotKind): number {
  const code = SEAT_KIND[kind];
  return t.seats.slice(0, t.params.maxSeats).filter((s) => s.status !== SeatStatus.Empty && s.botKind === code).length;
}

/** How many more bots of `kind` the table admits now (≥ 0). */
export function kindRoom(t: TableView, kind: BotKind, joining = 0): number {
  return Math.max(0, kindLimit(t, kind) - declaredOf(t, kind) - joining);
}

const isPublic = (t: TableView) => /^0x0{40}$/i.test(t.inviteSigner);

/** A seat of a person: neither a bot of this roster nor a seat that declared itself a bot (PROTOCOL §4.2). */
export const isPersonSeat = (s: SeatView, botOwners: ReadonlySet<string>) => s.status !== SeatStatus.Empty && !botOwners.has(s.owner.toLowerCase()) && !s.botKind;

export function tableCounts(t: TableView, botOwners: ReadonlySet<string>) {
  const seats = t.seats.slice(0, t.params.maxSeats);
  const occupied = seats.filter((s) => s.status !== SeatStatus.Empty);
  const humans = occupied.filter((s) => isPersonSeat(s, botOwners));
  return {
    humans: humans.length,
    readyHumans: humans.filter((s) => s.status === SeatStatus.Ready && !s.leaveRequested && s.stack > 0n).length,
    bots: occupied.length - humans.length,
    free: seats.map((s, i) => (s.status === SeatStatus.Empty ? i : -1)).filter((i) => i >= 0),
  };
}

/** Bots wanted at a table (seated ones included). */
export function botTarget(t: TableView, humans: number, cfg: FillConfig): number {
  const maxPlayers = Math.min(cfg.maxPlayers ?? t.params.maxSeats, t.params.maxSeats);
  return Math.max(0, Math.min(cfg.maxBotsPerTable, MAX_BOTS_PER_TABLE, maxPlayers - humans));
}

/**
 * Joins for this round. `freeBots`: owners of bots that sit nowhere (in roster order).
 * `cooldown(owner, tableId)`: the bot recently left or failed to join that table.
 * `joining`: kinds of the bots already on their way to a table (by table id), counted as seated.
 * `kindOf(owner)`: the bot's kind, from its strategy (policy/strategy.ts `strategyKind`).
 */
export function planFill(
  tables: readonly FillTable[],
  freeBots: readonly Address[],
  botOwners: ReadonlySet<string>,
  cfg: FillConfig,
  cooldown: (owner: Address, tableId: bigint) => boolean = () => false,
  joining: ReadonlyMap<string, readonly BotKind[]> = new Map(),
  kindOf: (owner: Address) => BotKind = () => 'medium',
): Join[] {
  const pool = [...freeBots];
  const out: Join[] = [];
  // Oldest tables first: a human who has waited longest gets a bot first.
  for (const { tableId, table } of [...tables].sort((a, b) => (a.tableId < b.tableId ? -1 : 1))) {
    if (!pool.length) break;
    if (!isPublic(table) || table.params.maxSeats === 0) continue;
    if (cfg.onlyTables && !cfg.onlyTables.has(tableId.toString())) continue;
    const c = tableCounts(table, botOwners);
    if (c.readyHumans === 0 || c.free.length === 0) continue;
    const onTheWay = joining.get(tableId.toString()) ?? [];
    let want = botTarget(table, c.humans, cfg) - c.bots - onTheWay.length;
    const room: Record<BotKind, number> = {
      medium: kindRoom(table, 'medium', onTheWay.filter((k) => k === 'medium').length),
      strong: kindRoom(table, 'strong', onTheWay.filter((k) => k === 'strong').length),
    };
    const seats = [...c.free];
    while (want > 0 && seats.length) {
      const i = pool.findIndex((o) => !cooldown(o, tableId) && room[kindOf(o)] > 0);
      if (i < 0) break;
      const [owner] = pool.splice(i, 1);
      room[kindOf(owner!)]--;
      out.push({ tableId, seat: seats.shift()!, owner: owner! });
      want--;
    }
  }
  return out;
}
