// SPDX-License-Identifier: MIT OR Apache-2.0
// The bots' lobby (PROTOCOL §4.6): which open tables are read in full.
import { describe, expect, it } from 'vitest';
import { HandState, SeatStatus, Street, type OpenTable } from '@trust-poker/core';
import { lobbyWants } from './chain';

const ZERO = '0x0000000000000000000000000000000000000000';
const BOT = '0x00000000000000000000000000000000000000b0';
const OTHER_ROSTER = '0x00000000000000000000000000000000000000b1';
const PERSON = '0x00000000000000000000000000000000000000a1';
const roster = new Set([BOT, OTHER_ROSTER]);

function open(seats: [string, SeatStatus][], over: Partial<OpenTable> = {}): OpenTable {
  return {
    tableId: 1n,
    handId: 0n,
    state: HandState.Idle,
    street: Street.Preflop,
    maxMediumBots: 1,
    maxStrongBots: 0,
    chat: false,
    isPrivate: false,
    seats: Array.from({ length: 9 }, (_, i) => (seats[i] ? { owner: seats[i]![0] as `0x${string}`, status: seats[i]![1] } : { owner: ZERO, status: SeatStatus.Empty })),
    ...over,
  };
}

describe('lobbyWants', () => {
  it('reads a table where a bot of the roster sits, whatever its rules', () => {
    expect(lobbyWants(open([[BOT, SeatStatus.SittingOut]], { isPrivate: true, maxMediumBots: 0 }), roster)).toBe(true);
  });

  it('reads a public table that admits bots and has a ready seat of someone else', () => {
    expect(lobbyWants(open([[PERSON, SeatStatus.Ready]]), roster)).toBe(true);
    expect(lobbyWants(open([[PERSON, SeatStatus.Ready]], { maxMediumBots: 0, maxStrongBots: 2 }), roster)).toBe(true);
  });

  it('skips private tables, tables without bot room, and tables where nobody else is ready', () => {
    expect(lobbyWants(open([[PERSON, SeatStatus.Ready]], { isPrivate: true }), roster)).toBe(false);
    expect(lobbyWants(open([[PERSON, SeatStatus.Ready]], { maxMediumBots: 0 }), roster)).toBe(false);
    expect(lobbyWants(open([[PERSON, SeatStatus.SittingOut]]), roster)).toBe(false);
    expect(lobbyWants(open([]), roster)).toBe(false);
  });
});
