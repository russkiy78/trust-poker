// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { mkAddr, params, table } from '../mock/build';
import { MAX_HIDE_EMPTY_HOURS, firstFreeSeat, isStaleTable, lobbyTableFromView, parseHideEmptyHours, playersNow, seatedCount, seatsOwner, tableInfoFromView } from './lobby';
import type { LobbyTable } from './snapshot';
import { HandState, SeatStatus, Street } from './types';

const p = params({ maxSeats: 6 });
const idle = { state: HandState.Idle, street: Street.Preflop };

describe('lobby entries (PROTOCOL §4.6: a summary plus the hand state and the seats)', () => {
  it('takes the summary from a full view as `tableInfos` serves it', () => {
    const host = mkAddr('host');
    const view = table(params({ maxSeats: 9, name: 'Night', chat: true, maxMediumBots: 2, inviteSigner: mkAddr('invite') }), [], { host, hostOperator: mkAddr('op') });
    const info = tableInfoFromView(view, 1234n);
    expect(info).toMatchObject({ createdBlock: 1234n, maxSeats: 9, isPrivate: true, host, hostOperator: mkAddr('op'), maxMediumBots: 2, maxStrongBots: 0, chat: true, name: 'Night' });
    expect(info.actionTimeout).toBe(view.params.timeouts.action);
    expect([info.smallBlind, info.bigBlind, info.minBuyIn, info.maxBuyIn, info.bond]).toEqual([view.params.smallBlind, view.params.bigBlind, view.params.minBuyIn, view.params.maxBuyIn, view.params.bond]);
    expect(tableInfoFromView(table(p, [])).isPrivate).toBe(false);
  });

  it('counts seats, finds the first free one and who sits there', () => {
    const view = table(p, [{ owner: mkAddr('a'), stack: 1000n }, null, { owner: mkAddr('b'), stack: 1000n }, null, null, null]);
    const x = lobbyTableFromView(7n, view, { state: HandState.Bet, street: Street.Turn });
    expect([x.tableId, x.handState, x.street, x.handId]).toEqual([7n, HandState.Bet, Street.Turn, view.handId]);
    expect(seatedCount(x)).toBe(2);
    expect(firstFreeSeat(x)).toBe(1);
    expect(seatsOwner(x, mkAddr('b').toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(seatsOwner(x, mkAddr('c'))).toBe(false);
    expect(seatsOwner(x, undefined)).toBe(false);
    // An empty seat's owner is the zero address: nobody "sits" there.
    expect(seatsOwner(x, '0x0000000000000000000000000000000000000000')).toBe(false);
  });

  it('has no free seat when every seat of the table is taken (seats past maxSeats do not count)', () => {
    const two = params({ maxSeats: 2 });
    const x = lobbyTableFromView(8n, table(two, [{ owner: mkAddr('a'), stack: 1n }, { owner: mkAddr('b'), stack: 1n }]), idle);
    expect(firstFreeSeat(x)).toBe(-1);
  });
});

describe('players now (CLIENT §4: who sits where and what they are doing)', () => {
  const at = (tableId: bigint, owners: string[], over: Partial<LobbyTable> = {}): LobbyTable => ({
    ...lobbyTableFromView(tableId, table(p, Array.from({ length: 6 }, (_, i) => (i < owners.length ? { owner: mkAddr(owners[i]!), stack: 1000n } : null))), idle),
    ...over,
  });
  const sitOut = (t: LobbyTable, seat: number): LobbyTable => ({ ...t, seats: t.seats.map((s, i) => (i === seat ? { ...s, status: SeatStatus.SittingOut } : s)) });

  it('names what each seated player is doing, most active first', () => {
    const rows = playersNow([
      at(3n, ['solo']),
      sitOut(at(2n, ['x', 'y', 'away']), 2),
      at(1n, ['a', 'b'], { handState: HandState.Bet, street: Street.Flop }),
    ]);
    expect(rows.map((r) => [r.owner, r.activity, r.table.tableId])).toEqual([
      [mkAddr('a'), 'playing', 1n],
      [mkAddr('b'), 'playing', 1n],
      [mkAddr('x'), 'waiting', 2n],
      [mkAddr('y'), 'waiting', 2n],
      [mkAddr('solo'), 'alone', 3n],
      [mkAddr('away'), 'sittingOut', 2n],
    ]);
  });

  it('a sitting-out seat does not count as an opponent', () => {
    expect(playersNow([sitOut(at(4n, ['me', 'away']), 1)]).map((r) => r.activity)).toEqual(['alone', 'sittingOut']);
  });

  it('lists a player seated at several tables once, at the most active table', () => {
    const rows = playersNow([at(5n, ['multi']), at(6n, ['multi', 'c'], { handState: HandState.Shuffle }), at(7n, ['multi', 'd'])]);
    const multi = rows.find((r) => r.owner === mkAddr('multi'))!;
    expect(rows.filter((r) => r.owner === mkAddr('multi'))).toHaveLength(1);
    expect(multi).toMatchObject({ activity: 'playing', moreTables: 2 });
    expect(multi.table.tableId).toBe(6n);
  });

  it('is empty when nobody is seated', () => {
    expect(playersNow([at(8n, [])])).toEqual([]);
  });
});

// Public tables nobody has sat at stay listed for an age the player sets.
describe('empty public tables (CLIENT §4: hidden once empty for longer than the chosen age)', () => {
  const NOW = 1_800_000_000;
  const empty = (over: Partial<LobbyTable> = {}): LobbyTable => ({ ...lobbyTableFromView(4n, table(p, []), idle), ...over });

  it('hides a public empty table only after the age; private, occupied and device-listed tables never', () => {
    const threeHours = empty({ emptySince: NOW - 3 * 3600 });
    expect(isStaleTable(threeHours, NOW, 4 * 3600)).toBe(false);
    expect(isStaleTable(threeHours, NOW, 2 * 3600)).toBe(true);
    expect(isStaleTable(empty({ emptySince: NOW - 60 }), NOW, 0)).toBe(true);
    expect(isStaleTable(empty({ emptySince: NOW }), NOW, 0)).toBe(false);
    // Created here or with an invite link: no `emptySince`, always listed.
    expect(isStaleTable(empty(), NOW, 0)).toBe(false);
    const priv = empty({ emptySince: NOW - 3 * 3600 });
    expect(isStaleTable({ ...priv, info: { ...priv.info, isPrivate: true } }, NOW, 0)).toBe(false);
    // Someone sat down since (a fresher table snapshot merged in): listed.
    const seated = lobbyTableFromView(4n, table(p, [{ owner: mkAddr('a') }]), idle);
    expect(isStaleTable({ ...seated, emptySince: NOW - 3 * 3600 }, NOW, 0)).toBe(false);
  });

  it('reads the typed age in hours: a point or a comma, from 0 to 24', () => {
    expect(parseHideEmptyHours('1')).toBe(1);
    expect(parseHideEmptyHours(' 24 ')).toBe(24);
    expect(parseHideEmptyHours('0')).toBe(0);
    expect(parseHideEmptyHours('0.5')).toBe(0.5);
    expect(parseHideEmptyHours('0,5')).toBe(0.5);
    expect(parseHideEmptyHours('.5')).toBe(0.5);
    expect(parseHideEmptyHours('2.')).toBe(2);
    expect(MAX_HIDE_EMPTY_HOURS).toBe(24);
    for (const bad of ['', ' ', '-1', '1e3', 'abc', '1h', '1.2.3', 'Infinity', '24.5', '25']) expect(parseHideEmptyHours(bad)).toBeNull();
  });
});
