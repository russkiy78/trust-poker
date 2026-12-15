// SPDX-License-Identifier: MIT OR Apache-2.0
// Seat layout on the oval table for 2..9 seats. Seat indices run clockwise (PROTOCOL.md §5:
// "clockwise means ascending seat index"); the player's own seat (or seat 0 when watching) sits at
// the bottom centre. Positions are percentages of the table stage.
//
// Two shapes (CLIENT.md §6): a wide oval for a stage wider than tall, and a tall one for a phone held
// upright, whose seats run up the sides and stay clear of the board in the middle.

export interface Pt {
  x: number;
  y: number;
}

export type TableShape = 'wide' | 'tall';

export interface SeatGeometry {
  seat: Pt;
  bet: Pt;
  /** Which side of the table the seat is on (for placing tags). */
  side: 'bottom' | 'top' | 'left' | 'right';
}

const SEAT_R = { x: 41, y: 39 };
const BET_R = { x: 28, y: 21 };

/** Screen angle (degrees, y down, so increasing = clockwise) of `seat` with `anchor` at the bottom. */
export function seatAngle(seat: number, anchor: number, maxSeats: number): number {
  const k = (((seat - anchor) % maxSeats) + maxSeats) % maxSeats;
  return 90 + (k * 360) / maxSeats;
}

const on = (r: { x: number; y: number }, deg: number, dy = 0): Pt => {
  const a = (deg * Math.PI) / 180;
  return { x: +(50 + r.x * Math.cos(a)).toFixed(2), y: +(50 + dy + r.y * Math.sin(a)).toFixed(2) };
};

/**
 * Tall table: the places of 2..9 seats, from the bottom centre clockwise (up the left side, across
 * the top, down the right side). The side seats stand above or below the board's band (`TALL_CENTER`).
 */
const TALL: Record<number, readonly (readonly [number, number])[]> = {
  2: [[50, 90], [50, 9]],
  3: [[50, 90], [13, 30], [87, 30]],
  4: [[50, 90], [13, 62], [50, 9], [87, 62]],
  5: [[50, 90], [13, 64], [22, 15], [78, 15], [87, 64]],
  6: [[50, 90], [13, 69], [13, 25], [50, 9], [87, 25], [87, 69]],
  7: [[50, 90], [14, 72], [13, 30], [33, 9], [67, 9], [87, 30], [86, 72]],
  8: [[50, 90], [17, 81], [13, 62], [13, 27], [50, 9], [87, 27], [87, 62], [83, 81]],
  9: [[50, 90], [19, 81], [13, 62], [13, 27], [31, 9], [69, 9], [87, 27], [87, 62], [81, 81]],
};
/** The board's middle on the tall table. */
export const TALL_CENTER: Pt = { x: 50, y: 40 };
/** How far a bet sits from its seat toward the board on the tall table; the player's own seat has
 * large cards above it, so its bet sits further in. */
const TALL_BET = 0.42;
const TALL_BET_OWN = 0.55;

function sideOf(p: Pt): SeatGeometry['side'] {
  if (p.x > 35 && p.x < 65) return p.y > 50 ? 'bottom' : 'top';
  return p.x < 50 ? 'left' : 'right';
}

/**
 * `edge`: the least distance of a seat's centre from the stage's left and right edges, in percent (half
 * a compact plate on a narrow stage, so that no plate runs off it).
 */
export function seatGeometry(seat: number, anchor: number, maxSeats: number, shape: TableShape = 'wide', edge = 0): SeatGeometry {
  const g = placeSeat(seat, anchor, maxSeats, shape);
  if (edge > 0) g.seat.x = Math.min(100 - edge, Math.max(edge, g.seat.x));
  return g;
}

function placeSeat(seat: number, anchor: number, maxSeats: number, shape: TableShape): SeatGeometry {
  const slots = shape === 'tall' ? TALL[maxSeats] : undefined;
  if (slots) {
    const k = (((seat - anchor) % maxSeats) + maxSeats) % maxSeats;
    const [x, y] = slots[k]!;
    const p = { x, y };
    const f = k === 0 ? TALL_BET_OWN : TALL_BET;
    const lerp = (a: number, b: number) => +(a + (b - a) * f).toFixed(2);
    return { seat: p, bet: { x: lerp(x, TALL_CENTER.x), y: lerp(y, TALL_CENTER.y) }, side: sideOf(p) };
  }
  const deg = seatAngle(seat, anchor, maxSeats);
  const norm = ((deg % 360) + 360) % 360;
  const side = norm > 45 && norm < 135 ? 'bottom' : norm >= 135 && norm <= 225 ? 'left' : norm > 225 && norm < 315 ? 'top' : 'right';
  return { seat: on(SEAT_R, deg), bet: on(BET_R, deg, -2), side };
}

/** How the table is drawn on a stage of `w` × `h` CSS pixels. */
export interface SceneLayout {
  shape: TableShape;
  /** Smaller seats, cards and type: a phone, or a small window. */
  compact: boolean;
  /** Card widths in pixels: the board, another player's cards, the player's own. */
  board: number;
  hole: number;
  mine: number;
  /** The avatar's size in pixels. */
  avatar: number;
  /** seatGeometry `edge`: keeps compact plates (100 px) on the stage. */
  edge: number;
}

export const WIDE_LAYOUT: SceneLayout = { shape: 'wide', compact: false, board: 64, hole: 40, mine: 60, avatar: 46, edge: 0 };

/**
 * The stage decides: a stage at least about as tall as wide, or under 400 px wide (a phone upright,
 * whatever its browser bars leave), gets the tall table; a narrow one or a low one (a phone sideways;
 * a desktop window's stage is at least about 400 px high) compact seats, the board cards as wide as
 * the stage allows (five cards in about 55 % of a phone's width).
 */
export function sceneLayout(w: number, h: number): SceneLayout {
  const shape: TableShape = h >= w * 0.9 || w < 400 ? 'tall' : 'wide';
  const compact = w < 720 || h < 380;
  if (!compact) return { ...WIDE_LAYOUT, shape };
  const board = Math.max(30, Math.min(48, Math.floor(shape === 'tall' ? w * 0.105 : Math.min(w * 0.07, h * 0.15))));
  const edge = +((100 * 52) / w).toFixed(2);
  return { shape, compact, board, hole: Math.round(board * 0.72), mine: Math.round(board * 1.15), avatar: 30, edge };
}
