// SPDX-License-Identifier: UNLICENSED
// Seat layout on the oval table for 2..9 seats. Seat indices run clockwise (PROTOCOL.md §5:
// "clockwise means ascending seat index"); the player's own seat (or seat 0 when watching) sits at
// the bottom centre. Positions are percentages of the table stage.

export interface Pt {
  x: number;
  y: number;
}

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

export function seatGeometry(seat: number, anchor: number, maxSeats: number): SeatGeometry {
  const deg = seatAngle(seat, anchor, maxSeats);
  const norm = ((deg % 360) + 360) % 360;
  const side = norm > 45 && norm < 135 ? 'bottom' : norm >= 135 && norm <= 225 ? 'left' : norm > 225 && norm < 315 ? 'top' : 'right';
  return { seat: on(SEAT_R, deg), bet: on(BET_R, deg, -2), side };
}
