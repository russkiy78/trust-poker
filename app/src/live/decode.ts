// SPDX-License-Identifier: MIT OR Apache-2.0
// Contract logs (decoded by viem's getContractEvents) → the UI's event model (model/events.ts),
// and the result of a finished hand from its events.
import type { Log } from 'viem';
import { deckSlot, penaltyShares, roundStartIndex, type PokerEvent } from '../model/events';
import type { HandResult } from '../model/snapshot';
import type { HandOutcome } from '../model/types';

type Decoded = Log & { eventName?: string; args?: Record<string, unknown> };

const num = (v: unknown): number => Number(v as number | bigint);
const big = (v: unknown): bigint => BigInt(v as number | bigint);

/** Seats of `HandStarted.posters` (roster bits, PROTOCOL §5 rule 5a). */
function posterSeats(roster: readonly (number | bigint)[], bits: unknown): number[] {
  const m = bits === undefined ? 0 : num(bits);
  return roster.map(num).filter((_, i) => (m >> i) & 1);
}

/** One log as a PokerEvent, or null for events the UI does not show. `time` is filled for HandStarted. */
export function toPokerEvent(l: Log, time = 0): PokerEvent | null {
  const { eventName: name, args: a } = l as Decoded;
  if (!name || !a) return null;
  const handId = a.handId === undefined ? 0n : big(a.handId);
  switch (name) {
    case 'HandStarted':
      return {
        type: 'HandStarted',
        handId,
        time,
        roster: (a.roster as readonly (number | bigint)[]).map(num),
        buttonSeat: num(a.buttonSeat),
        sbSeat: num(a.sbSeat),
        bbSeat: num(a.bbSeat),
        posters: posterSeats(a.roster as readonly (number | bigint)[], a.posters),
      };
    case 'StateChanged':
      return { type: 'StateChanged', handId, state: num(a.state) as never, street: num(a.street) as never, deadline: big(a.deadline) };
    case 'ActionTaken':
      return { type: 'ActionTaken', handId, seat: num(a.seat), action: num(a.action) as never, streetTotal: big(a.streetTotal), timedOut: Boolean(a.timedOut) };
    case 'CardRevealed':
      return { type: 'CardRevealed', handId, deckIndex: num(a.deckIndex), cardId: num(a.cardId) };
    case 'Mucked':
      return { type: 'Mucked', handId, seat: num(a.seat), forced: Boolean(a.forced) };
    case 'OffenderPenalized':
      return { type: 'OffenderPenalized', handId, seat: num(a.seat), penalty: big(a.penalty), strikes: num(a.strikes), folded: Boolean(a.folded) };
    case 'Designated':
      return { type: 'Designated', handId, seat: num(a.seat) };
    case 'FrozenSettled':
      return { type: 'FrozenSettled', handId, seat: num(a.seat), amount: big(a.amount), burned: Boolean(a.burned) };
    case 'RecoveryStarted':
      return { type: 'RecoveryStarted', handId, seat: num(a.recoveredSeat), cardMask: big(a.cardMask) };
    case 'RecoverySharesSubmitted':
      return { type: 'RecoverySharesSubmitted', handId, seat: num(a.seat), recoveredSeat: num(a.recoveredSeat) };
    case 'EscrowComplaint':
      return { type: 'EscrowComplaint', handId, dealerSeat: num(a.dealerSeat), complainerSeat: num(a.complainerSeat), prepared: Boolean(a.prepared) };
    case 'RedealStarted':
      return { type: 'RedealStarted', handId, deckGen: num(a.deckGen), holders: (a.holders as readonly (number | bigint)[]).map(num) };
    case 'HolesReencrypted':
      return { type: 'HolesReencrypted', handId, deckGen: num(a.deckGen), seat: num(a.seat) };
    case 'RedealRound':
      return { type: 'RedealRound', handId, deckGen: num(a.deckGen), round: num(a.round) };
    case 'Blinded':
      return { type: 'Blinded', handId, seat: num(a.seat), candidates: (a.candidates as readonly (number | bigint)[]).map(num) };
    case 'Opened':
      return { type: 'Opened', handId, seat: num(a.seat), candidates: (a.candidates as readonly (number | bigint)[]).map(num) };
    case 'PassTested':
      return { type: 'PassTested', handId, passStart: num(a.passStart), passEnd: num(a.passEnd), cleanMask: num(a.cleanMask) };
    case 'PotAwarded':
      return { type: 'PotAwarded', handId, level: num(a.level), amount: big(a.amount), winners: (a.winners as readonly (number | bigint)[]).map(num) };
    case 'PenaltiesShared':
      return { type: 'PenaltiesShared', handId, amount: big(a.amount), seats: (a.seats as readonly (number | bigint)[]).map(num) };
    case 'PenaltiesReturned':
      return { type: 'PenaltiesReturned', handId, amount: big(a.amount), seats: (a.seats as readonly (number | bigint)[]).map(num) };
    case 'HandEnded':
      return { type: 'HandEnded', handId, outcome: num(a.outcome) as HandOutcome };
    default:
      return null;
  }
}

export function toPokerEvents(logs: readonly Log[]): PokerEvent[] {
  return logs.map((l) => toPokerEvent(l)).filter((e): e is PokerEvent => e !== null);
}

/** Events of the last hand in `events` (from its HandStarted on). */
export function lastHand(events: readonly PokerEvent[]): PokerEvent[] {
  let start = -1;
  events.forEach((e, i) => {
    if (e.type === 'HandStarted') start = i;
  });
  return start < 0 ? [...events] : events.slice(start);
}

/** Result banner data of a hand that ended (HandEnded present), else null. */
export function handResult(events: readonly PokerEvent[]): HandResult | null {
  const hand = lastHand(events);
  const started = hand.find((e) => e.type === 'HandStarted');
  const ended = hand.find((e) => e.type === 'HandEnded');
  if (!started || started.type !== 'HandStarted' || !ended || ended.type !== 'HandEnded') return null;
  const n = started.roster.length;
  const board = [0, 0, 0, 0, 0];
  const shown: Record<number, number[]> = {};
  for (const e of hand) {
    if (e.type !== 'CardRevealed') continue;
    const slot = deckSlot(n, e.deckIndex);
    if (slot.kind === 'board') board[slot.position] = e.cardId;
    else if (slot.kind === 'hole') {
      const seat = started.roster[slot.rosterIndex]!;
      (shown[seat] ??= [0, 0])[e.deckIndex < n ? 0 : 1] = e.cardId;
    }
  }
  return {
    handId: started.handId,
    outcome: ended.outcome,
    board: board.some((c) => c > 0) ? board : [],
    awards: hand.flatMap((e) => (e.type === 'PotAwarded' ? [{ level: e.level, amount: e.amount, winners: e.winners }] : [])),
    shown,
    mucked: hand.flatMap((e) => (e.type === 'Mucked' ? [e.seat] : [])),
    penalties: hand.flatMap((e) => (e.type === 'OffenderPenalized' ? [{ seat: e.seat, penalty: e.penalty, folded: e.folded }] : [])),
    shares: hand.flatMap((e) => (e.type === 'PenaltiesShared' ? penaltyShares(e.amount, e.seats) : [])),
    penaltiesReturned: hand.reduce((s, e) => (e.type === 'PenaltiesReturned' ? s + e.amount : s), 0n),
    frozen: hand.flatMap((e) => (e.type === 'FrozenSettled' ? [{ seat: e.seat, amount: e.amount, burned: e.burned }] : [])),
  };
}

/** Hole cards revealed so far in the current hand (Runout step 2, Showdown), by seat. */
export function revealedHoles(events: readonly PokerEvent[]): Record<number, number[]> {
  const hand = lastHand(events);
  const started = hand.find((e) => e.type === 'HandStarted');
  if (!started || started.type !== 'HandStarted') return {};
  const n = started.roster.length;
  const out: Record<number, number[]> = {};
  for (const e of hand) {
    if (e.type !== 'CardRevealed' || e.deckIndex >= 2 * n) continue;
    const seat = started.roster[e.deckIndex % n]!;
    (out[seat] ??= [0, 0])[e.deckIndex < n ? 0 : 1] = e.cardId;
  }
  return out;
}

/** Last action of each seat in the current betting round. */
export function roundActions(events: readonly PokerEvent[]): Record<number, { action: number; total: bigint; timedOut: boolean }> {
  const hand = lastHand(events);
  const from = Math.max(0, roundStartIndex(hand));
  const out: Record<number, { action: number; total: bigint; timedOut: boolean }> = {};
  for (const e of hand.slice(from)) if (e.type === 'ActionTaken') out[e.seat] = { action: e.action, total: e.streetTotal, timedOut: e.timedOut };
  return out;
}
