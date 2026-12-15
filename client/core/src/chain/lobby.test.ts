// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { concatHex, getAddress, numberToHex, type Address, type Hex } from 'viem';
import { decodeOpenTables } from './lobby';
import { HandState, SeatStatus, Street } from './types';

const A = getAddress('0x00000000000000000000000000000000000000a1');
const B = getAddress('0xb0b0000000000000000000000000000000000b0b');
const C = getAddress('0xC0ffEE254729296a45a3885639AC7E10F9d54979');

/** A record as PROTOCOL §4.6 lays it out. */
function record(r: { id: bigint; hand: bigint; state: number; street: number; medium: number; strong: number; flags: number; occupied: number; out: number; owners: Address[] }): Hex {
  return concatHex([
    numberToHex(r.id, { size: 8 }),
    numberToHex(r.hand, { size: 8 }),
    numberToHex(r.state, { size: 1 }),
    numberToHex(r.street, { size: 1 }),
    numberToHex(r.medium, { size: 1 }),
    numberToHex(r.strong, { size: 1 }),
    numberToHex(r.flags, { size: 1 }),
    numberToHex(r.occupied, { size: 2 }),
    numberToHex(r.out, { size: 2 }),
    ...r.owners,
  ]);
}

describe('decodeOpenTables (PROTOCOL §4.6)', () => {
  it('decodes records field by field, owners in seat order', () => {
    const entries = concatHex([
      record({ id: 7n, hand: 12n, state: HandState.Bet, street: Street.Flop, medium: 2, strong: 1, flags: 3, occupied: 0b100001001, out: 0b1000, owners: [A, B, C] }),
      record({ id: 2n ** 40n, hand: 0n, state: HandState.Idle, street: 0, medium: 0, strong: 0, flags: 0, occupied: 1 << 5, out: 0, owners: [B] }),
    ]);
    const [x, y] = decodeOpenTables(entries);
    expect(x!.tableId).toBe(7n);
    expect(x!.handId).toBe(12n);
    expect(x!.state).toBe(HandState.Bet);
    expect(x!.street).toBe(Street.Flop);
    expect([x!.maxMediumBots, x!.maxStrongBots, x!.chat, x!.isPrivate]).toEqual([2, 1, true, true]);
    expect(x!.seats).toHaveLength(9);
    expect(x!.seats[0]).toEqual({ status: SeatStatus.Ready, owner: A });
    expect(x!.seats[3]).toEqual({ status: SeatStatus.SittingOut, owner: B });
    expect(x!.seats[8]).toEqual({ status: SeatStatus.Ready, owner: C });
    expect(x!.seats.filter((s) => s.status === SeatStatus.Empty)).toHaveLength(6);
    expect(y!.tableId).toBe(2n ** 40n);
    expect([y!.chat, y!.isPrivate]).toEqual([false, false]);
    expect(y!.seats[5]).toEqual({ status: SeatStatus.Ready, owner: B });
  });

  it('returns nothing for empty entries', () => {
    expect(decodeOpenTables('0x')).toEqual([]);
  });

  it('rejects truncated records and seat bits beyond the last seat', () => {
    const full = record({ id: 1n, hand: 0n, state: 0, street: 0, medium: 0, strong: 0, flags: 0, occupied: 0b11, out: 0, owners: [A, B] });
    expect(() => decodeOpenTables(full.slice(0, full.length - 2) as Hex)).toThrow(/truncated/);
    expect(() => decodeOpenTables(full.slice(0, 2 + 2 * 20) as Hex)).toThrow(/truncated/);
    const wide = record({ id: 1n, hand: 0n, state: 0, street: 0, medium: 0, strong: 0, flags: 0, occupied: 1 << 9, out: 0, owners: [A] });
    expect(() => decodeOpenTables(wide)).toThrow(/beyond the last seat/);
  });
});
