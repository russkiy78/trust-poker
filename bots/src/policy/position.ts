// SPDX-License-Identifier: MIT OR Apache-2.0
// A seat's position in a hand from the order of action of PROTOCOL §5 ("clockwise" = ascending
// seat index, wrapping): preflop from the first participant after `bbSeat`, postflop from the
// first participant after `buttonSeat` (the button seat may hold no participant). Heads-up the
// button is the small blind: it acts first preflop and last postflop.

export type PositionLabel = 'BTN' | 'SB' | 'BB' | 'CO' | 'HJ' | 'LJ' | 'EP';

export interface Position {
  /** Participants of the hand. */
  players: number;
  /**
   * Players still to act after this seat in the current betting round's order: participants after
   * it in the order who are neither folded nor all-in. Preflop before anyone opened: those who
   * have yet to act (the big blind last).
   */
  behind: number;
  /** Participants acting after this seat postflop (0 = last to act, "in position" against all). */
  afterPostflop: number;
  isButton: boolean;
  isSB: boolean;
  isBB: boolean;
  label: PositionLabel;
}

export interface PositionInput {
  /** Participant seats (any order). */
  seats: readonly number[];
  buttonSeat: number;
  /** NONE (or a seat without a participant) when no small blind is posted. */
  sbSeat: number;
  bbSeat: number;
  /** 0 = preflop. */
  street: number;
  me: number;
  /** Folded or all-in seats (they never act again). */
  out: ReadonlySet<number>;
}

/** Participants in clockwise order starting after `after`. */
export function orderAfter(seats: readonly number[], after: number): number[] {
  const key = (s: number) => (s - after - 1 + 1024) % 1024;
  return [...seats].sort((a, b) => key(a) - key(b));
}

export function positionOf(p: PositionInput): Position {
  const players = p.seats.length;
  const pre = orderAfter(p.seats, p.bbSeat);
  const post = orderAfter(p.seats, p.buttonSeat);
  const order = p.street === 0 ? pre : post;
  const i = order.indexOf(p.me);
  const behind = i < 0 ? 0 : order.slice(i + 1).filter((s) => !p.out.has(s)).length;
  const j = post.indexOf(p.me);
  const afterPostflop = j < 0 ? 0 : players - 1 - j;
  const isBB = p.me === p.bbSeat;
  const isSB = p.me === p.sbSeat && p.seats.includes(p.sbSeat);
  const isButton = players === 2 ? !isBB : afterPostflop === 0;
  let label: PositionLabel;
  if (players === 2) label = isBB ? 'BB' : 'BTN';
  else if (isSB) label = 'SB';
  else if (isBB) label = 'BB';
  else label = (['BTN', 'CO', 'HJ', 'LJ'] as const)[afterPostflop] ?? 'EP'; // six-handed: LJ is UTG
  return { players, behind, afterPostflop, isButton, isSB, isBB, label };
}
