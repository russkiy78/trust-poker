// SPDX-License-Identifier: MIT OR Apache-2.0
// Why a hand starts with the full key generation and shuffle (CLIENT.md §5b): the next hand is
// prepared during the current one only for the same participants, so a player who joined, left
// the table or sits this hand out makes the next hand start from scratch, which takes longer.
// The table status says so, from the participants seen in the two hands.
import { sameAddress } from './types';

export interface RosterChange {
  /** Participants of this hand who were not in the previous one (seat and owner). */
  joined: number;
  /** Participants of the previous hand whose seat is now empty or someone else's. */
  left: number;
  /** Participants of the previous hand still seated but not in this hand (sitting out, no chips). */
  satOut: number;
}

/**
 * Participants are compared as (seat, owner): a seat taken over by another owner counts as one
 * player leaving and one joining. `prev` and `cur` map roster seats to owners; `seatOwners` are the
 * table's current seat owners. Null when nobody changed.
 */
export function rosterChange(
  prev: Readonly<Record<number, string>>,
  cur: Readonly<Record<number, string>>,
  seatOwners: readonly (string | undefined)[],
): RosterChange | null {
  const has = (m: Readonly<Record<number, string>>, seat: string, owner: string) => sameAddress(m[Number(seat)], owner);
  let joined = 0;
  let left = 0;
  let satOut = 0;
  for (const [seat, owner] of Object.entries(cur)) if (!has(prev, seat, owner)) joined++;
  for (const [seat, owner] of Object.entries(prev)) {
    if (has(cur, seat, owner)) continue;
    if (sameAddress(seatOwners[Number(seat)], owner)) satOut++;
    else left++;
  }
  return joined + left + satOut > 0 ? { joined, left, satOut } : null;
}

/** The status line for a change: one player joined, left or sat out, or several changes. */
export function rosterChangeKind(c: RosterChange): 'joined' | 'left' | 'satOut' | 'changed' {
  if (c.joined + c.left + c.satOut > 1) return 'changed';
  return c.joined ? 'joined' : c.left ? 'left' : 'satOut';
}
