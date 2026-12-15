// SPDX-License-Identifier: MIT OR Apache-2.0
// Leaving during a hand (CLIENT §4, "Finishing hands"): Leave sends `leaveTable`,
// which takes effect when the hand ends (PROTOCOL §4.2), and the player goes back to the lobby at
// once. The app keeps meeting the seat's obligations in the background until the hand ends, folds
// for the seat when its turn to bet comes, and the lobby lists these tables. A row stays after the
// hand only if the seat was penalized in it (until the player dismisses it).
import { HandState, ObligationKind, rosterIndexOf, type HandView, type Obligation, type Street, type TableView } from './types';

export interface FinishingTable {
  tableId: bigint;
  maxSeats: number;
  seat: number;
  handId: bigint;
  /** State of the hand; `Idle` once it has ended (`done`). */
  state: HandState;
  street: Street;
  /** Deadline of the hand's current step (chain seconds). */
  deadline: bigint;
  /** The seat owes an obligation right now (the app is sending it). */
  owes: boolean;
  /** Chips charged to the seat as penalties in this hand. */
  penalty: bigint;
  /** The hand has ended; the row stays only to show the penalty. */
  done: boolean;
}

/**
 * The row of a table where `seat` (the owner's) asked to leave while it is in a hand that has not
 * ended; null otherwise.
 */
export function finishingRow(tableId: bigint, snap: { hand: HandView; table: TableView; obligations: readonly Obligation[] }, seat: number | null, penalty: bigint): FinishingTable | null {
  if (seat === null) return null;
  const { hand, table } = snap;
  if (!table.seats[seat]?.leaveRequested || hand.state === HandState.Idle || rosterIndexOf(hand, seat) < 0) return null;
  return {
    tableId,
    maxSeats: table.params.maxSeats,
    seat,
    handId: hand.handId,
    state: hand.state as HandState,
    street: hand.street as Street,
    deadline: hand.deadline,
    owes: snap.obligations.some((o) => o.seat === seat && !o.fulfilled),
    penalty,
    done: false,
  };
}

/**
 * The next list: `live` rows (tables whose hand is still running) replace earlier ones; a row
 * whose hand has ended stays, marked `done`, only if the seat was penalized in that hand
 * (`penaltyOf` reads the hand's `OffenderPenalized` logs: the last penalty may come with the
 * transaction that ended the hand); dismissed rows go.
 */
export function trackFinishing(
  prev: readonly FinishingTable[],
  live: readonly FinishingTable[],
  penaltyOf: (row: FinishingTable) => bigint,
  dismissed: ReadonlySet<string> = new Set(),
): FinishingTable[] {
  const out = [...live];
  const seen = new Set(live.map((r) => r.tableId));
  for (const r of prev) {
    if (seen.has(r.tableId) || dismissed.has(finishingKey(r))) continue;
    if (r.done) {
      out.push(r);
      continue;
    }
    const penalty = maxBig(r.penalty, penaltyOf(r));
    if (penalty > 0n) out.push({ ...r, state: HandState.Idle, owes: false, penalty, done: true });
  }
  return out.sort((a, b) => (a.tableId < b.tableId ? -1 : a.tableId > b.tableId ? 1 : 0));
}

export const finishingKey = (r: { tableId: bigint; handId: bigint }) => `${r.tableId}:${r.handId}`;

const maxBig = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * The seat asked to leave and it is its turn to bet: the app folds for it (a voluntary fold also
 * carries its release shares, PROTOCOL §6.5, so the seat owes little else) instead of letting the
 * table wait for the action timeout. An all-in seat never has a turn: its hand plays out.
 */
export function leaverFoldDue(snap: { hand: HandView; table: TableView; obligations: readonly Obligation[] }, seat: number | null): boolean {
  if (seat === null || snap.hand.state === HandState.Idle || !snap.table.seats[seat]?.leaveRequested) return false;
  return snap.obligations.some((o) => o.seat === seat && !o.fulfilled && o.kind === ObligationKind.Action);
}
