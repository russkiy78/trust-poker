// SPDX-License-Identifier: MIT OR Apache-2.0
// When has the player left the table? (A table window closes itself then and the web app goes back
// to the lobby, CLIENT §4.) The seat the player asked to leave — Leave clicked in this window, or
// `leaveRequested` seen turning on at chain while this window watched — is gone from the table, or,
// during a hand, its leave is requested on chain: the hand then finishes in the background (CLIENT
// §4 "Finishing hands") and the seat goes when it ends (PROTOCOL §4.2). Losing a seat without asking
// (eviction after sitting out too long) does not count, and neither does opening a table whose
// seat already asked to leave (watching its hand finish).

export interface LeaveWatch {
  /** The viewer's seat in the last snapshot. */
  seat: number | null;
  /** The viewer asked to leave that seat (here, or on chain). */
  leaving: boolean;
  /** The last snapshot showed the seat's `leaveRequested`. */
  requested: boolean;
  /** `left` has fired for this seat, or the seat was already leaving when this window saw it first. */
  done: boolean;
}

export const LEAVE_WATCH_START: LeaveWatch = { seat: null, leaving: false, requested: false, done: false };

/**
 * One snapshot further: `mySeat` and that seat's `leaveRequested` now, and whether Leave was
 * clicked in this window (`asked`: from the click until the transaction fails). `left` is true at
 * most once per seat: on the snapshot where its leave request shows up on chain, or where the seat
 * the player asked to leave has gone.
 */
export function watchLeave(prev: LeaveWatch, now: { mySeat: number | null; leaveRequested: boolean }, asked: boolean): { next: LeaveWatch; left: boolean } {
  if (now.mySeat !== null) {
    if (!now.leaveRequested) return { next: { seat: now.mySeat, leaving: asked, requested: false, done: false }, left: false };
    const watched = prev.seat === now.mySeat;
    const left = !prev.done && (asked || (watched && (prev.leaving || !prev.requested)));
    return { next: { seat: now.mySeat, leaving: true, requested: true, done: true }, left };
  }
  return { next: LEAVE_WATCH_START, left: prev.seat !== null && !prev.done && (prev.leaving || asked) };
}
