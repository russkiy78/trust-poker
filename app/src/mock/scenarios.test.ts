// SPDX-License-Identifier: MIT OR Apache-2.0
// The mock scenarios must look like real contract state, or the review is misleading.
import { describe, expect, it } from 'vitest';
import { legalActions } from '../betting/betting';
import { evaluate, winners } from '../model/handEval';
import { HandState, NONE, SeatStatus } from '../model/types';
import { myBetting } from '../ui/table/view';
import { seatGeometry } from '../ui/table/geometry';
import { ME } from './build';
import { allFrames } from './mockPort';
import { SCENARIOS } from './scenarios';

const frames = allFrames();

describe('scenario frames are consistent with PROTOCOL views', () => {
  it.each(frames.map((f) => [`${f.scenario}/${f.frame}`, f.snapshot] as const))('%s', (_name, s) => {
    const { hand, table } = s;
    if (s.mySeat !== null) expect(table.seats[s.mySeat]!.owner).toBe(ME);
    if (hand.state === HandState.Idle) return;
    // roster in ascending seat order (§1), occupied seats, n = roster size
    const seats = hand.players.map((p) => p.seat);
    expect([...seats].sort((a, b) => a - b)).toEqual(seats);
    expect(hand.n).toBe(seats.length);
    for (const seat of seats) expect(table.seats[seat]!.status).not.toBe(SeatStatus.Empty);
    // pot = contributions
    expect(hand.pot).toBe(hand.players.reduce((x, p) => x + p.contribution, 0n));
    // positions are seats of the table; SB may be absent (§5 rule 5)
    expect(seats).toContain(hand.bbSeat);
    if (hand.sbSeat !== NONE) expect(seats).toContain(hand.sbSeat);
    if (hand.state === HandState.Bet) {
      expect(hand.toAct).not.toBe(NONE);
      const actor = hand.players[hand.toAct]!;
      expect(actor.folded || actor.allIn).toBe(false);
      const b = myBetting(s);
      if (b) expect(legalActions(b.ctx)).toEqual(b.legal);
    }
    // the board only holds revealed cards, no duplicates with own hole cards
    const known = [...hand.board.filter((c) => c > 0), ...(s.myHole ?? [])];
    expect(new Set(known).size).toBe(known.length);
  });

  it('chips are conserved across the heads-up and 6-max hands', () => {
    const sum = (id: string, i: number) => {
      const s = SCENARIOS.find((x) => x.id === id)!.frames[i]!.build(0);
      return s.table.seats.reduce((x, seat) => x + seat.stack, 0n) + s.hand.pot;
    };
    const hu = SCENARIOS.find((x) => x.id === 'hu')!;
    for (let i = 0; i < hu.frames.length; i++) expect(sum('hu', i)).toBe(2225n);
    for (let i = 0; i < 3; i++) expect(sum('sidepots', i)).toBe(7220n);
    for (let i = 0; i < 3; i++) expect(sum('allin', i)).toBe(4500n);
  });

  it('awarded winners hold the best shown hands (main pot among all, side pot among its players)', () => {
    for (const f of frames) {
      const r = f.snapshot.result;
      if (!r || Object.keys(r.shown).length < 2) continue;
      const shownSeats = Object.keys(r.shown).map(Number);
      const values = shownSeats.map((seat) => evaluate([...r.shown[seat]!, ...r.board]));
      expect(winners(values).map((i) => shownSeats[i])).toEqual(r.awards[0]!.winners);
    }
    const sp = SCENARIOS.find((x) => x.id === 'sidepots')!.frames[2]!.build(0).result!;
    // side pot: seats 2 (you), 3 and 5; the short stack (seat 1) is not eligible
    const sideSeats = [2, 3, 5];
    const side = sideSeats.map((seat) => evaluate([...sp.shown[seat]!, ...sp.board]));
    expect(winners(side).map((i) => sideSeats[i])).toEqual(sp.awards[1]!.winners);
  });
});

describe('seat geometry', () => {
  it('own seat at the bottom, seats clockwise by index, all positions distinct', () => {
    for (let n = 2; n <= 9; n++)
      for (let anchor = 0; anchor < n; anchor++) {
        const pts = Array.from({ length: n }, (_, i) => seatGeometry(i, anchor, n));
        expect(pts[anchor]!.side).toBe('bottom');
        expect(pts[anchor]!.seat.x).toBeCloseTo(50, 5);
        expect(new Set(pts.map((p) => `${p.seat.x},${p.seat.y}`)).size).toBe(n);
        if (n >= 3) {
          // the next seat clockwise sits left of the bottom seat (screen coordinates)
          expect(pts[(anchor + 1) % n]!.seat.x).toBeLessThan(50);
        }
      }
  });
});
