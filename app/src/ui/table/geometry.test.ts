// SPDX-License-Identifier: MIT OR Apache-2.0
// The table on every window (CLIENT.md §6): the tall table of a phone held upright, and the stage
// sizes that pick the table's shape and density.
import { describe, expect, it } from 'vitest';
import { TALL_CENTER, WIDE_LAYOUT, sceneLayout, seatGeometry } from './geometry';

describe('tall table (a phone held upright)', () => {
  it('own seat at the bottom centre, seats clockwise by index, all places distinct', () => {
    for (let n = 2; n <= 9; n++)
      for (let anchor = 0; anchor < n; anchor++) {
        const pts = Array.from({ length: n }, (_, i) => seatGeometry(i, anchor, n, 'tall'));
        expect(pts[anchor]!.side).toBe('bottom');
        expect(pts[anchor]!.seat.x).toBe(50);
        expect(new Set(pts.map((p) => `${p.seat.x},${p.seat.y}`)).size).toBe(n);
        // the next seat clockwise goes up the left side
        if (n >= 3) expect(pts[(anchor + 1) % n]!.seat.x).toBeLessThan(50);
      }
  });

  it('keeps the plates on the stage and the side seats out of the board band', () => {
    for (let n = 2; n <= 9; n++)
      for (let i = 0; i < n; i++) {
        const { seat, bet } = seatGeometry(i, 0, n, 'tall');
        expect(seat.x).toBeGreaterThanOrEqual(13);
        expect(seat.x).toBeLessThanOrEqual(87);
        expect(seat.y).toBeGreaterThanOrEqual(9);
        expect(seat.y).toBeLessThanOrEqual(90);
        if (seat.x < 30 || seat.x > 70) expect(Math.abs(seat.y - TALL_CENTER.y)).toBeGreaterThanOrEqual(10);
        // a bet lies between its seat and the board
        expect(Math.min(seat.y, TALL_CENTER.y) <= bet.y && bet.y <= Math.max(seat.y, TALL_CENTER.y)).toBe(true);
        expect(Math.min(seat.x, TALL_CENTER.x) <= bet.x && bet.x <= Math.max(seat.x, TALL_CENTER.x)).toBe(true);
      }
  });

  it('the wide table is the default shape', () => {
    expect(seatGeometry(3, 0, 9)).toEqual(seatGeometry(3, 0, 9, 'wide'));
  });
});

describe('scene layout from the stage size', () => {
  it('a desktop stage keeps the wide table at full size, down to the smallest window', () => {
    expect(sceneLayout(1100, 480)).toEqual(WIDE_LAYOUT);
    // 640 px of table screen (its minimum) less the header and the 180 px footer
    expect(sceneLayout(1024, 400)).toEqual(WIDE_LAYOUT);
  });

  it('a phone held upright: the tall compact table, five board cards in about half its width', () => {
    for (const [w, h] of [[390, 470], [375, 330], [360, 420], [430, 600]] as const) {
      const L = sceneLayout(w, h);
      expect(L).toMatchObject({ shape: 'tall', compact: true });
      expect(5 * L.board).toBeLessThanOrEqual(w * 0.56);
      expect(L.hole).toBeLessThan(L.board);
      expect(L.mine).toBeGreaterThan(L.board);
    }
  });

  it('a phone sideways: the wide compact table', () => {
    for (const [w, h] of [[540, 340], [427, 333]] as const) expect(sceneLayout(w, h)).toMatchObject({ shape: 'wide', compact: true });
  });

  it('compact plates stay on the stage, on its left and right edges too', () => {
    for (const [w, h] of [[360, 420], [427, 333], [540, 340]] as const) {
      const L = sceneLayout(w, h);
      for (let n = 2; n <= 9; n++)
        for (let i = 0; i < n; i++) {
          const x = (seatGeometry(i, 0, n, L.shape, L.edge).seat.x / 100) * w;
          expect(x - 50).toBeGreaterThanOrEqual(0);
          expect(x + 50).toBeLessThanOrEqual(w);
        }
    }
  });

  it('a tablet held upright: the tall table at full size', () => {
    expect(sceneLayout(768, 720)).toMatchObject({ shape: 'tall', compact: false, board: 64 });
  });
});
