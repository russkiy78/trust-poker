// SPDX-License-Identifier: MIT OR Apache-2.0
// When a table window may close itself and the web app goes back to the lobby (CLIENT §4): the seat
// the player asked to leave is gone, or its leave is requested on chain during a hand.
import { describe, expect, it } from 'vitest';
import { LEAVE_WATCH_START, watchLeave, type LeaveWatch } from './leaveWatch';

type Step = { mySeat: number | null; leaveRequested?: boolean; asked?: boolean };

/** Runs the snapshots through watchLeave; returns the indices where `left` fired. */
function run(steps: Step[]): number[] {
  let w: LeaveWatch = LEAVE_WATCH_START;
  const fired: number[] = [];
  steps.forEach((s, i) => {
    const r = watchLeave(w, { mySeat: s.mySeat, leaveRequested: s.leaveRequested ?? false }, s.asked ?? false);
    w = r.next;
    if (r.left) fired.push(i);
  });
  return fired;
}

describe('watchLeave (the player left the table)', () => {
  it('between hands: Leave clicked here, the seat is gone in the next snapshot', () => {
    expect(run([{ mySeat: 2 }, { mySeat: 2, asked: true }, { mySeat: null, asked: true }, { mySeat: null, asked: true }])).toEqual([2]);
  });

  it('the seat can be gone before the click is noticed in a snapshot (the transaction was fast)', () => {
    expect(run([{ mySeat: 2 }, { mySeat: null, asked: true }])).toEqual([1]);
  });

  it('during a hand: left as soon as the leave is requested on chain, not again when the hand ends', () => {
    expect(run([{ mySeat: 4 }, { mySeat: 4, asked: true }, { mySeat: 4, leaveRequested: true }, { mySeat: 4, leaveRequested: true }, { mySeat: null }])).toEqual([2]);
  });

  it('during a hand: the request can show up in the snapshot that also notices the click', () => {
    expect(run([{ mySeat: 4 }, { mySeat: 4, asked: true, leaveRequested: true }, { mySeat: 4, leaveRequested: true }])).toEqual([1]);
  });

  it('a leave requested from another window (Wallet panel) counts too', () => {
    expect(run([{ mySeat: 1 }, { mySeat: 1, leaveRequested: true }, { mySeat: null }])).toEqual([1]);
  });

  it('opening a table whose seat already asked to leave (watching its hand finish) never counts', () => {
    expect(run([{ mySeat: 6, leaveRequested: true }, { mySeat: 6, leaveRequested: true }, { mySeat: null }])).toEqual([]);
  });

  it('losing the seat without asking (eviction) does not close the window', () => {
    expect(run([{ mySeat: 3 }, { mySeat: 3 }, { mySeat: null }])).toEqual([]);
  });

  it('a failed leave transaction (asked again false) followed by an eviction does not either', () => {
    expect(run([{ mySeat: 3 }, { mySeat: 3, asked: true }, { mySeat: 3, asked: false }, { mySeat: null }])).toEqual([]);
  });

  it('a viewer who never sat here never "leaves"', () => {
    expect(run([{ mySeat: null }, { mySeat: null, asked: true }])).toEqual([]);
  });

  it('sitting down again after leaving starts over', () => {
    expect(run([{ mySeat: 0, asked: true }, { mySeat: null, asked: true }, { mySeat: 5 }, { mySeat: null }])).toEqual([1]);
  });
});
