// SPDX-License-Identifier: MIT OR Apache-2.0
// Fill logic over lobby snapshots (pure).
import { describe, expect, it } from 'vitest';
import { BotKind as SeatKind, SeatStatus, TableMode, ZERO_ADDRESS, ZERO_HASH, ZERO_POINT, type Address, type SeatView, type TableView } from '@trust-poker/core';
import { DEFAULT_FILL, MAX_BOTS_PER_TABLE, kindRoom, planFill, tableCounts } from './fill';
import { humanPresent, humanReady, overLimitBots } from './table';

const HUMAN = '0x00000000000000000000000000000000000000a1' as Address;
const HUMAN2 = '0x00000000000000000000000000000000000000a2' as Address;
const BOT1 = '0x00000000000000000000000000000000000000b1' as Address;
const BOT2 = '0x00000000000000000000000000000000000000b2' as Address;
const BOT3 = '0x00000000000000000000000000000000000000b3' as Address;
const BOTS = new Set([BOT1, BOT2, BOT3].map((a) => a.toLowerCase()));

const empty: SeatView = {
  owner: ZERO_ADDRESS,
  operator: ZERO_ADDRESS,
  grantId: ZERO_HASH,
  status: SeatStatus.Empty,
  stack: 0n,
  bond: 0n,
  established: false,
  strikes: 0,
  handsSinceStrike: 0,
  sitOutSince: 0n,
  leaveRequested: false,
  sitOutNext: false,
  postToEnter: false,
  botKind: SeatKind.None,
  encPk: ZERO_POINT,
};
const sat = (owner: Address, o: Partial<SeatView> = {}): SeatView => ({ ...empty, owner, operator: owner, status: SeatStatus.Ready, stack: 1000n, bond: 100n, ...o });

/** Bot limits default to every seat but one (medium), so the cases without limits test the rest of the plan. */
function table(maxSeats: number, seats: SeatView[], priv = false, limits: { medium?: number; strong?: number } = {}): TableView {
  const all = Array.from({ length: 9 }, (_, i) => seats[i] ?? empty);
  return {
    params: {
      mode: TableMode.Resilient,
      maxSeats,
      smallBlind: 5n,
      bigBlind: 10n,
      minBuyIn: 100n,
      maxBuyIn: 2000n,
      bond: 100n,
      timeouts: { keyGen: 60, shuffleRound: 120, dealHole: 60, action: 45, reveal: 60 },
      penalties: { pre: 10n, deal: 20n, mid: 50n },
      strikeLimit: 3,
      strikeDecayHands: 20,
      maxSitOutTime: 900,
      inviteSigner: priv ? ('0x00000000000000000000000000000000000000ff' as Address) : ZERO_ADDRESS,
      maxMediumBots: limits.medium ?? maxSeats - 1,
      maxStrongBots: limits.strong ?? 0,
      chat: false,
      name: '',
      dynamicPenalty: 0,
    },
    host: ZERO_ADDRESS,
    hostOperator: ZERO_ADDRESS,
    inviteSigner: priv ? ('0x00000000000000000000000000000000000000ff' as Address) : ZERO_ADDRESS,
    handId: 0n,
    hasHistory: false,
    lastBBSeat: 0,
    lastSBSeat: 0,
    seats: all,
  };
}

describe('planFill', () => {
  it('heads-up with one human: one bot takes the free seat', () => {
    const joins = planFill([{ tableId: 7n, table: table(2, [sat(HUMAN)]) }], [BOT1, BOT2], BOTS, DEFAULT_FILL);
    expect(joins).toEqual([{ tableId: 7n, seat: 1, owner: BOT1 }]);
  });

  it('6-max with one human and three free bots: all three join', () => {
    const joins = planFill([{ tableId: 3n, table: table(6, [empty, sat(HUMAN)]) }], [BOT1, BOT2, BOT3], BOTS, DEFAULT_FILL);
    expect(joins).toEqual([
      { tableId: 3n, seat: 0, owner: BOT1 },
      { tableId: 3n, seat: 2, owner: BOT2 },
      { tableId: 3n, seat: 3, owner: BOT3 },
    ]);
  });

  it('counts bots already seated or joining', () => {
    const t = table(6, [sat(HUMAN), sat(BOT1)]);
    expect(planFill([{ tableId: 3n, table: t }], [BOT2, BOT3], BOTS, DEFAULT_FILL)).toEqual([
      { tableId: 3n, seat: 2, owner: BOT2 },
      { tableId: 3n, seat: 3, owner: BOT3 },
    ]);
    // With a cap of three: one seated and one joining leave room for one more, two joining for none.
    const three = { ...DEFAULT_FILL, maxBotsPerTable: 3 };
    expect(planFill([{ tableId: 3n, table: t }], [BOT2, BOT3], BOTS, three, () => false, new Map([['3', ['medium']]]))).toEqual([{ tableId: 3n, seat: 2, owner: BOT2 }]);
    expect(planFill([{ tableId: 3n, table: t }], [BOT2, BOT3], BOTS, three, () => false, new Map([['3', ['medium', 'medium']]]))).toEqual([]);
  });

  it('skips private tables, tables without a ready human, full tables, and bots-only tables', () => {
    const tables = [
      { tableId: 1n, table: table(2, [sat(HUMAN)], true) }, // private
      { tableId: 2n, table: table(2, [sat(HUMAN, { status: SeatStatus.SittingOut })]) }, // human away
      { tableId: 3n, table: table(2, [sat(HUMAN), sat(HUMAN2)]) }, // full
      { tableId: 4n, table: table(6, [sat(BOT1)]) }, // only a bot
      { tableId: 5n, table: table(2, [sat(HUMAN, { leaveRequested: true })]) }, // human leaving
      { tableId: 6n, table: table(2, []) }, // empty
    ];
    expect(planFill(tables, [BOT2, BOT3], BOTS, DEFAULT_FILL)).toEqual([]);
  });

  it('respects maxPlayers, bots per table, only-tables and cool-downs', () => {
    const t = table(9, [sat(HUMAN), sat(HUMAN2)]);
    expect(planFill([{ tableId: 9n, table: t }], [BOT1, BOT2, BOT3], BOTS, { ...DEFAULT_FILL, maxPlayers: 3 })).toHaveLength(1);
    expect(planFill([{ tableId: 9n, table: t }], [BOT1, BOT2, BOT3], BOTS, { ...DEFAULT_FILL, maxBotsPerTable: 3 })).toHaveLength(3);
    expect(planFill([{ tableId: 9n, table: t }], [BOT1, BOT2], BOTS, { ...DEFAULT_FILL, onlyTables: new Set(['8']) })).toEqual([]);
    expect(planFill([{ tableId: 9n, table: t }], [BOT1, BOT2], BOTS, DEFAULT_FILL, (o) => o === BOT1)).toEqual([{ tableId: 9n, seat: 2, owner: BOT2 }]);
  });

  it('never more than five bots at a table, whatever the config says', () => {
    const more = [4, 5, 6, 7].map((i) => `0x00000000000000000000000000000000000000b${i}` as Address);
    const many = new Set([...BOTS, ...more.map((x) => x.toLowerCase())]);
    const t = table(9, [sat(HUMAN)]);
    expect(DEFAULT_FILL.maxBotsPerTable).toBe(MAX_BOTS_PER_TABLE);
    expect(MAX_BOTS_PER_TABLE).toBe(5);
    expect(planFill([{ tableId: 9n, table: t }], [BOT1, BOT2, BOT3, ...more], many, DEFAULT_FILL)).toHaveLength(5);
    expect(planFill([{ tableId: 9n, table: t }], [BOT1, BOT2, BOT3, ...more], many, { ...DEFAULT_FILL, maxBotsPerTable: 9 })).toHaveLength(5);
  });

  it('spreads free bots over several tables, oldest table first', () => {
    const joins = planFill(
      [
        { tableId: 12n, table: table(2, [sat(HUMAN2)]) },
        { tableId: 10n, table: table(2, [sat(HUMAN)]) },
      ],
      [BOT1],
      BOTS,
      DEFAULT_FILL,
    );
    expect(joins).toEqual([{ tableId: 10n, seat: 1, owner: BOT1 }]);
  });

  it('humans are seat owners that are not bots (names do not matter)', () => {
    const t = table(3, [sat(HUMAN), sat(BOT1), sat(BOT2, { status: SeatStatus.SittingOut })]);
    expect(tableCounts(t, BOTS)).toMatchObject({ humans: 1, bots: 2, free: [] });
    expect(humanPresent(t.seats, 3, BOTS)).toBe(true);
    expect(humanReady(t.seats, 3, 100n, BOTS)).toBe(true);
    const bots = table(3, [sat(BOT1), sat(BOT2)]);
    expect(humanPresent(bots.seats, 3, BOTS)).toBe(false);
    expect(humanReady(bots.seats, 3, 100n, BOTS)).toBe(false);
    const away = table(3, [sat(HUMAN, { status: SeatStatus.SittingOut }), sat(BOT1)]);
    expect(humanPresent(away.seats, 3, BOTS)).toBe(true);
    expect(humanReady(away.seats, 3, 100n, BOTS)).toBe(false);
    const leaving = table(3, [sat(HUMAN, { leaveRequested: true }), sat(BOT1)]);
    expect(humanPresent(leaving.seats, 3, BOTS)).toBe(false);
  });
});

describe('bot limits per kind (PROTOCOL §4.1, §4.2)', () => {
  const bot = (owner: Address, kind: number) => sat(owner, { botKind: kind as SeatView['botKind'] });
  const FOREIGN = '0x00000000000000000000000000000000000000c1' as Address;

  it('a table created with defaults (0/0) gets no bot', () => {
    const t = table(6, [sat(HUMAN)], false, { medium: 0, strong: 0 });
    expect(planFill([{ tableId: 1n, table: t }], [BOT1, BOT2], BOTS, DEFAULT_FILL)).toEqual([]);
  });

  it('only bots of an allowed kind join, up to the limit of that kind', () => {
    const t = table(6, [sat(HUMAN)], false, { medium: 1, strong: 1 });
    const kinds: Record<string, 'medium' | 'strong'> = { [BOT1]: 'medium', [BOT2]: 'medium', [BOT3]: 'strong' };
    const joins = planFill([{ tableId: 1n, table: t }], [BOT1, BOT2, BOT3], BOTS, DEFAULT_FILL, () => false, new Map(), (o) => kinds[o]!);
    expect(joins.map((j) => j.owner)).toEqual([BOT1, BOT3]);
    const strongOnly = table(6, [sat(HUMAN)], false, { medium: 0, strong: 2 });
    expect(planFill([{ tableId: 1n, table: strongOnly }], [BOT1, BOT2, BOT3], BOTS, DEFAULT_FILL, () => false, new Map(), (o) => kinds[o]!).map((j) => j.owner)).toEqual([BOT3]);
  });

  it('declared bots of other rosters count against the limit and are no humans', () => {
    const t = table(6, [sat(HUMAN), bot(FOREIGN, SeatKind.Medium)], false, { medium: 1 });
    expect(kindRoom(t, 'medium')).toBe(0);
    expect(planFill([{ tableId: 1n, table: t }], [BOT1], BOTS, DEFAULT_FILL)).toEqual([]);
    const onlyForeign = table(6, [bot(FOREIGN, SeatKind.Medium)], false, { medium: 3 });
    expect(tableCounts(onlyForeign, BOTS).humans).toBe(0);
    expect(humanPresent(onlyForeign.seats, 6, BOTS)).toBe(false);
    expect(planFill([{ tableId: 1n, table: onlyForeign }], [BOT1], BOTS, DEFAULT_FILL)).toEqual([]);
  });

  it('bots on their way count by kind', () => {
    const t = table(6, [sat(HUMAN)], false, { medium: 1, strong: 1 });
    const kinds: Record<string, 'medium' | 'strong'> = { [BOT2]: 'medium', [BOT3]: 'strong' };
    const joins = planFill([{ tableId: 1n, table: t }], [BOT2, BOT3], BOTS, DEFAULT_FILL, () => false, new Map([['1', ['medium']]]), (o) => kinds[o]!);
    expect(joins.map((j) => j.owner)).toEqual([BOT3]);
  });

  it('a lowered limit on a private table: the excess of our bots leaves, highest seats first', () => {
    const t = table(6, [sat(HUMAN), bot(BOT1, SeatKind.Medium), bot(FOREIGN, SeatKind.Medium), bot(BOT2, SeatKind.Medium)], true, { medium: 1 });
    const ours = [
      { owner: BOT1, kind: 'medium' as const },
      { owner: BOT2, kind: 'medium' as const },
    ];
    expect([...overLimitBots(t, ours)]).toEqual([BOT2.toLowerCase(), BOT1.toLowerCase()]);
    const within = table(6, [sat(HUMAN), bot(BOT1, SeatKind.Medium)], true, { medium: 1 });
    expect(overLimitBots(within, ours).size).toBe(0);
  });
});
