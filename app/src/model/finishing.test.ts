// SPDX-License-Identifier: MIT OR Apache-2.0
// Leaving during a hand (CLIENT §4 "Finishing hands"): which tables the lobby lists, when a row
// stays after the hand, and when the app folds for a seat that asked to leave.
import { describe, expect, it } from 'vitest';
import { ME, hand, idleHand, mkAddr, obl, params, player, table } from '../mock/build';
import { finishingKey, finishingRow, leaverFoldDue, trackFinishing, type FinishingTable } from './finishing';
import { HandState, ObligationKind, Street, type Obligation } from './types';

const OTHER = mkAddr('owner:other');
const p = params();

function snapOf(opts: { leaving: boolean; state?: HandState; obligations?: Obligation[]; inRoster?: boolean }) {
  const t = table(p, [{ owner: ME, leaveRequested: opts.leaving }, { owner: OTHER }]);
  const players = opts.inRoster === false ? [player(1)] : [player(0), player(1)];
  const h = opts.state === HandState.Idle ? idleHand(7n) : hand({ handId: 7n, state: opts.state ?? HandState.Bet, street: Street.Flop, deadline: 1_000n, players });
  return { hand: h, table: t, obligations: opts.obligations ?? [] };
}

const row = (over: Partial<FinishingTable> = {}): FinishingTable => ({
  tableId: 3n,
  maxSeats: p.maxSeats,
  seat: 0,
  handId: 7n,
  state: HandState.Bet,
  street: Street.Flop,
  deadline: 1_000n,
  owes: false,
  penalty: 0n,
  done: false,
  ...over,
});

describe('finishingRow', () => {
  it('lists a seat that asked to leave during a running hand', () => {
    expect(finishingRow(3n, snapOf({ leaving: true, obligations: [obl(0, ObligationKind.Action)] }), 0, 0n)).toEqual(row({ owes: true }));
  });

  it('not without a leave request, between hands, or for a seat outside the hand', () => {
    expect(finishingRow(3n, snapOf({ leaving: false }), 0, 0n)).toBeNull();
    expect(finishingRow(3n, snapOf({ leaving: true, state: HandState.Idle }), 0, 0n)).toBeNull();
    expect(finishingRow(3n, snapOf({ leaving: true, inRoster: false }), 0, 0n)).toBeNull();
    expect(finishingRow(3n, snapOf({ leaving: true }), null, 0n)).toBeNull();
  });

  it('a fulfilled obligation or one of another seat is not owed', () => {
    expect(finishingRow(3n, snapOf({ leaving: true, obligations: [obl(0, ObligationKind.Release, true), obl(1, ObligationKind.Action)] }), 0, 0n)?.owes).toBe(false);
  });
});

describe('trackFinishing', () => {
  it('a hand that ended without a penalty drops its row', () => {
    expect(trackFinishing([row()], [], () => 0n)).toEqual([]);
  });

  it('a hand that ended with a penalty keeps its row, also when the penalty came with the last transaction', () => {
    expect(trackFinishing([row()], [], () => 200n)).toEqual([row({ state: HandState.Idle, penalty: 200n, done: true })]);
    expect(trackFinishing([row({ penalty: 100n })], [], () => 0n)).toEqual([row({ state: HandState.Idle, penalty: 100n, done: true })]);
  });

  it('an ended row stays until dismissed; live rows replace older ones; sorted by table', () => {
    const ended = row({ tableId: 9n, state: HandState.Idle, penalty: 100n, done: true });
    const live = row({ tableId: 2n, owes: true });
    expect(trackFinishing([ended, row({ tableId: 2n })], [live], () => 0n)).toEqual([live, ended]);
    expect(trackFinishing([ended], [], () => 0n, new Set([finishingKey(ended)]))).toEqual([]);
  });
});

describe('leaverFoldDue', () => {
  it('folds when the leaving seat is to act', () => {
    expect(leaverFoldDue(snapOf({ leaving: true, obligations: [obl(0, ObligationKind.Action)] }), 0)).toBe(true);
  });

  it('never for a seat that stays, another seat\'s turn, a protocol step, or an action already taken', () => {
    expect(leaverFoldDue(snapOf({ leaving: false, obligations: [obl(0, ObligationKind.Action)] }), 0)).toBe(false);
    expect(leaverFoldDue(snapOf({ leaving: true, obligations: [obl(1, ObligationKind.Action)] }), 0)).toBe(false);
    expect(leaverFoldDue(snapOf({ leaving: true, obligations: [obl(0, ObligationKind.Release)] }), 0)).toBe(false);
    expect(leaverFoldDue(snapOf({ leaving: true, obligations: [obl(0, ObligationKind.Action, true)] }), 0)).toBe(false);
    expect(leaverFoldDue(snapOf({ leaving: true, obligations: [obl(0, ObligationKind.Action)] }), null)).toBe(false);
  });
});
