// SPDX-License-Identifier: MIT OR Apache-2.0
// The current hand as a HandRecord (policy/history.ts) from the core's view and events, for the
// strong strategy: participants (owner addresses as ids), positions, blinds, and every betting
// action in order with its street (ActionTaken, the street of the last StateChanged before it).
// Public information only.
import type { Log } from 'viem';
import { NONE, type HandView, type TableView } from '@trust-poker/core';
import type { ActionRecord, HandRecord } from './policy/history';

interface DecodedLog {
  eventName?: string;
  args?: Record<string, unknown>;
}

/** Betting actions of hand `handId` in chain order (logs as returned by readHandEvents). */
export function actionsFromLogs(logs: readonly Log[], handId: bigint): ActionRecord[] {
  let street = 0;
  const out: ActionRecord[] = [];
  for (const l of logs as readonly DecodedLog[]) {
    const a = l.args;
    if (!a || a.handId !== handId) continue;
    if (l.eventName === 'StateChanged') street = Number(a.street);
    else if (l.eventName === 'ActionTaken') {
      out.push({ seat: Number(a.seat), street, action: Number(a.action) as ActionRecord['action'], total: BigInt(a.streetTotal as bigint), timedOut: Boolean(a.timedOut) });
    }
  }
  return out;
}

/** The hand's record without actions (participants and their stacks at the start of the hand). */
export function handHeader(tableId: bigint, hand: HandView, table: TableView): HandRecord {
  return {
    key: `${tableId}/${hand.handId}`,
    players: hand.players.map((p) => ({ seat: p.seat, id: (table.seats[p.seat]?.owner ?? '').toLowerCase(), startStack: (table.seats[p.seat]?.stack ?? 0n) + p.contribution })),
    buttonSeat: hand.buttonSeat,
    sbSeat: hand.sbSeat === NONE ? -1 : hand.sbSeat,
    bbSeat: hand.bbSeat,
    smallBlind: table.params.smallBlind,
    bigBlind: table.params.bigBlind,
    actions: [],
  };
}
