// SPDX-License-Identifier: MIT OR Apache-2.0
// The hand record the strong strategy reads on chain: actions with their streets from the
// core's events, participants and stacks from the views.
import { describe, expect, it } from 'vitest';
import type { Log } from 'viem';
import { Action, NONE, type HandView, type TableView } from '@trust-poker/core';
import { actionsFromLogs, handHeader } from './handlog';

const ev = (eventName: string, args: Record<string, unknown>) => ({ eventName, args }) as unknown as Log;

describe('handlog', () => {
  it('actions in order, each with the street of the last StateChanged before it; other hands skipped', () => {
    const logs = [
      ev('ActionTaken', { tableId: 1n, handId: 6n, seat: 0, action: Action.Fold, streetTotal: 0n, timedOut: false }), // previous hand (preparation window)
      ev('StateChanged', { tableId: 1n, handId: 7n, state: 4, street: 0, deadline: 0n }),
      ev('ActionTaken', { tableId: 1n, handId: 7n, seat: 2, action: Action.RaiseTo, streetTotal: 30n, timedOut: false }),
      ev('ActionTaken', { tableId: 1n, handId: 7n, seat: 0, action: Action.Call, streetTotal: 30n, timedOut: false }),
      ev('StateChanged', { tableId: 1n, handId: 7n, state: 5, street: 1, deadline: 0n }),
      ev('KeySubmitted', { tableId: 1n, handId: 8n, seat: 0 }),
      ev('StateChanged', { tableId: 1n, handId: 7n, state: 4, street: 1, deadline: 0n }),
      ev('ActionTaken', { tableId: 1n, handId: 7n, seat: 0, action: Action.Check, streetTotal: 0n, timedOut: true }),
    ];
    expect(actionsFromLogs(logs, 7n)).toEqual([
      { seat: 2, street: 0, action: Action.RaiseTo, total: 30n, timedOut: false },
      { seat: 0, street: 0, action: Action.Call, total: 30n, timedOut: false },
      { seat: 0, street: 1, action: Action.Check, total: 0n, timedOut: true },
    ]);
  });

  it('participants with owner ids and their stacks at the start of the hand', () => {
    const table = { params: { smallBlind: 5n, bigBlind: 10n }, seats: [{ owner: '0xAbC', stack: 970n }, { owner: '0xdef', stack: 500n }, { owner: '0x123', stack: 0n }] } as unknown as TableView;
    const hand = { handId: 7n, buttonSeat: 0, sbSeat: NONE, bbSeat: 1, players: [{ seat: 0, contribution: 30n }, { seat: 1, contribution: 10n }] } as unknown as HandView;
    const r = handHeader(3n, hand, table);
    expect(r.key).toBe('3/7');
    expect(r.sbSeat).toBe(-1);
    expect(r.players).toEqual([
      { seat: 0, id: '0xabc', startStack: 1000n },
      { seat: 1, id: '0xdef', startStack: 510n },
    ]);
  });
});
