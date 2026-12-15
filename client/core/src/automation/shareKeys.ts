// SPDX-License-Identifier: MIT OR Apache-2.0
// Which of a seat's keys a regular share of a card is made with (PROTOCOL §1, §6.4, §6.6, §9.1).
import { HandState, type HandView } from '../chain/types';

/**
 * `full`: `q = sk + bk` (`sk` in a strict hand) — hole cards and every card of a new deck. In a
 * resilient hand's first deck the community cards take `hand` (`sk`, the parts of `DealHole`) and
 * `board` (`bk`) after it.
 */
export type ShareKeyClass = 'full' | 'hand' | 'board';

/** The key class of a regular share of deck index `index` in `hand`. */
export function shareKeyClass(hand: HandView, index: number): ShareKeyClass {
  if (index < 2 * hand.n || !hand.resilient || hand.deckGen !== 0) return 'full';
  return hand.state === HandState.DealHole ? 'hand' : 'board';
}
