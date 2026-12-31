// SPDX-License-Identifier: MIT OR Apache-2.0
// Contract events the client shows (ITrustPoker.sol), and the hand history built from them
// (CLIENT.md §4 "Hand history": actions, board, shown hands, pots won).
import type { CardId } from './cards';
import { Action, HandOutcome, HandState, NONE, Street } from './types';

export type PokerEvent =
  | {
      type: 'HandStarted';
      handId: bigint;
      time: number;
      roster: number[];
      buttonSeat: number;
      sbSeat: number;
      bbSeat: number;
      /** Seats that posted to enter (PROTOCOL §5 rule 5a): big blind live, small blind dead. */
      posters?: number[];
    }
  | { type: 'StateChanged'; handId: bigint; state: HandState; street: Street; deadline: bigint }
  | { type: 'ActionTaken'; handId: bigint; seat: number; action: Action; streetTotal: bigint; timedOut: boolean }
  | { type: 'CardRevealed'; handId: bigint; deckIndex: number; cardId: CardId }
  | { type: 'Mucked'; handId: bigint; seat: number; forced: boolean }
  /**
   * `folded`: a community failure folded the offender (PROTOCOL §8.6); false for a holder that
   * had folded already (it stays folded).
   */
  | { type: 'OffenderPenalized'; handId: bigint; seat: number; penalty: bigint; strikes: number; folded: boolean }
  /** PROTOCOL §6.11: the contender drawn to submit the last share of a community card. */
  | { type: 'Designated'; handId: bigint; seat: number }
  /**
   * PROTOCOL §8.12: the amount frozen from a contender that failed at a community card, at the end
   * of the hand: `burned` (a new deck replaced a card it withheld; nobody receives it) or returned
   * to the seat.
   */
  | { type: 'FrozenSettled'; handId: bigint; seat: number; amount: bigint; burned: boolean }
  /**
   * PROTOCOL §8.11: in a resilient hand the offender `seat` is recovered: the others supply its
   * shares of the community cards in `cardMask` and the hand goes on with its deck.
   */
  | { type: 'RecoveryStarted'; handId: bigint; seat: number; cardMask: bigint }
  /** A helper's recovery shares for the recovered seat. */
  | { type: 'RecoverySharesSubmitted'; handId: bigint; seat: number; recoveredSeat: number }
  /**
   * PROTOCOL §6.13: `complainerSeat` proved that `dealerSeat`'s escrow share to it is wrong. In the
   * current hand it is cancelled with the dealer as the offender; `prepared`: the preparation of
   * the next hand was discarded, nobody penalized.
   */
  | { type: 'EscrowComplaint'; handId: bigint; dealerSeat: number; complainerSeat: number; prepared: boolean }
  /**
   * PROTOCOL §9: a new deck held by `holders` after a community failure: every player that has
   * not missed a step, folded ones included; those not folded shuffle it.
   */
  | { type: 'RedealStarted'; handId: bigint; deckGen: number; holders: number[] }
  /** PROTOCOL §9.2 step 1: `seat` re-encrypted its hole cards for the new deck. */
  | { type: 'HolesReencrypted'; handId: bigint; deckGen: number; seat: number }
  /** Shuffle round `round` of the new deck (shuffler `round` in roster order: the holders not folded). */
  | { type: 'RedealRound'; handId: bigint; deckGen: number; round: number }
  /** A holder's blinds (step 1 of the exclusion) or openings (step 2) for `candidates`. */
  | { type: 'Blinded'; handId: bigint; seat: number; candidates: number[] }
  | { type: 'Opened'; handId: bigint; seat: number; candidates: number[] }
  /** A pass of the exclusion is decided: `cleanMask` bit k = candidate k is free to use. */
  | { type: 'PassTested'; handId: bigint; passStart: number; passEnd: number; cleanMask: number }
  | { type: 'PotAwarded'; handId: bigint; level: number; amount: bigint; winners: number[] }
  /**
   * PROTOCOL §10.4: the hand's penalties, shared at its end among `seats` (the players not
   * penalized in it, clockwise after the button; odd chips to the first).
   */
  | { type: 'PenaltiesShared'; handId: bigint; amount: bigint; seats: number[] }
  /**
   * PROTOCOL §10.4: every player of the hand was penalized, so nobody could receive the penalties:
   * each of `seats` got its own back (`amount` is their sum).
   */
  | { type: 'PenaltiesReturned'; handId: bigint; amount: bigint; seats: number[] }
  | { type: 'HandEnded'; handId: bigint; outcome: HandOutcome };

/** Each seat's part of a `PenaltiesShared` (PROTOCOL §10.4): equal shares, odd chips one each to the first seats. */
export function penaltyShares(amount: bigint, seats: readonly number[]): { seat: number; amount: bigint }[] {
  if (seats.length === 0) return [];
  const n = BigInt(seats.length);
  const share = amount / n;
  const odd = amount - share * n;
  return seats.map((seat, i) => ({ seat, amount: share + (BigInt(i) < odd ? 1n : 0n) }));
}

/** §6.3 deck layout for n players: what deck index `idx` is. */
export function deckSlot(n: number, idx: number): { kind: 'hole'; rosterIndex: number } | { kind: 'board'; position: number } | { kind: 'burn' } {
  if (idx < 2 * n) return { kind: 'hole', rosterIndex: idx % n };
  const rel = idx - 2 * n;
  const board: Record<number, number> = { 1: 0, 2: 1, 3: 2, 5: 3, 7: 4 };
  const position = board[rel];
  return position === undefined ? { kind: 'burn' } : { kind: 'board', position };
}

export interface HistoryAction {
  seat: number;
  action: Action;
  streetTotal: bigint;
  timedOut: boolean;
}

export interface HandRecord {
  tableId: bigint;
  handId: bigint;
  time: number;
  roster: number[];
  buttonSeat: number;
  sbSeat: number;
  bbSeat: number;
  /** `post`: posted to enter (PROTOCOL §5 rule 5a): `amount` live big blind, `dead` small blind for the main pot. */
  blinds: { seat: number; kind: 'sb' | 'bb' | 'post'; amount: bigint; dead?: bigint }[];
  /** Actions per street, index = Street. */
  streets: HistoryAction[][];
  board: CardId[];
  shown: Record<number, CardId[]>;
  mucked: { seat: number; forced: boolean }[];
  penalties: { seat: number; penalty: bigint; folded: boolean }[];
  /** PROTOCOL §10.4: chips received per seat from the hand's penalties. */
  shares: Record<number, bigint>;
  /**
   * PROTOCOL §10.4: penalties nobody could receive (every player of the hand penalized), returned
   * to their payers, each its own; 0 otherwise.
   */
  penaltiesReturned: bigint;
  /** PROTOCOL §8.12: amounts frozen in the hand, burned or returned at its end. */
  frozen?: { seat: number; amount: bigint; burned: boolean }[];
  awards: { level: number; amount: bigint; winners: number[] }[];
  outcome: HandOutcome | null;
  /** Chips put in per seat (blinds and street totals). */
  contributions: Record<number, bigint>;
  /** Chips won per seat. */
  won: Record<number, bigint>;
  /** The table's big blind (amounts in BB when the player chose that unit). */
  bigBlind?: bigint;
  /** Seat owners when the hand started (historical tableView; absent when the RPC cannot serve it). */
  owners?: Record<number, string>;
}

/**
 * Groups events by hand. `blinds` are the table's small and big blind; blinds are not events, so
 * `posted` may give the amounts actually posted per hand (CLIENT §4 decision: min(blind, stack at
 * hand start)); hands without an entry show the nominal blinds.
 */
export function buildHistory(
  tableId: bigint,
  events: readonly PokerEvent[],
  blinds: { sb: bigint; bb: bigint },
  posted: ReadonlyMap<bigint, { sb?: bigint; bb: bigint }> = new Map(),
): HandRecord[] {
  const out: HandRecord[] = [];
  let cur: HandRecord | null = null;
  let street: Street = Street.Preflop;
  // seat → max street total per street
  let streetTotals: Map<number, bigint>[] = [];

  const flushStreet = (rec: HandRecord, s: number) => {
    for (const [seat, v] of streetTotals[s] ?? []) rec.contributions[seat] = (rec.contributions[seat] ?? 0n) + v;
  };

  for (const e of events) {
    if (e.type === 'HandStarted') {
      cur = {
        tableId,
        bigBlind: blinds.bb,
        handId: e.handId,
        time: e.time,
        roster: e.roster,
        buttonSeat: e.buttonSeat,
        sbSeat: e.sbSeat,
        bbSeat: e.bbSeat,
        blinds: [
          ...(e.sbSeat !== NONE ? [{ seat: e.sbSeat, kind: 'sb' as const, amount: posted.get(e.handId)?.sb ?? blinds.sb }] : []),
          { seat: e.bbSeat, kind: 'bb' as const, amount: posted.get(e.handId)?.bb ?? blinds.bb },
          // A poster holds at least both blinds (rule 5a), so it posts them in full.
          ...(e.posters ?? []).map((seat) => ({ seat, kind: 'post' as const, amount: blinds.bb, dead: blinds.sb })),
        ],
        streets: [[], [], [], []],
        board: [0, 0, 0, 0, 0],
        shown: {},
        mucked: [],
        penalties: [],
        shares: {},
        penaltiesReturned: 0n,
        awards: [],
        outcome: null,
        contributions: {},
        won: {},
      };
      street = Street.Preflop;
      streetTotals = [new Map(), new Map(), new Map(), new Map()];
      for (const b of cur.blinds) streetTotals[0]!.set(b.seat, b.amount);
      out.push(cur);
      continue;
    }
    if (!cur || e.handId !== cur.handId) continue;
    switch (e.type) {
      case 'StateChanged':
        if (e.state === HandState.Bet) street = e.street;
        break;
      case 'ActionTaken': {
        cur.streets[street]!.push({ seat: e.seat, action: e.action, streetTotal: e.streetTotal, timedOut: e.timedOut });
        const m = streetTotals[street]!;
        if (e.streetTotal > (m.get(e.seat) ?? 0n)) m.set(e.seat, e.streetTotal);
        break;
      }
      case 'CardRevealed': {
        const slot = deckSlot(cur.roster.length, e.deckIndex);
        if (slot.kind === 'board') cur.board[slot.position] = e.cardId;
        else if (slot.kind === 'hole') {
          const seat = cur.roster[slot.rosterIndex]!;
          const hole = (cur.shown[seat] ??= []);
          // deck index i → first card, i + n → second card
          hole[e.deckIndex < cur.roster.length ? 0 : 1] = e.cardId;
        }
        break;
      }
      case 'Mucked':
        cur.mucked.push({ seat: e.seat, forced: e.forced });
        break;
      case 'OffenderPenalized':
        cur.penalties.push({ seat: e.seat, penalty: e.penalty, folded: e.folded });
        break;
      case 'FrozenSettled':
        (cur.frozen ??= []).push({ seat: e.seat, amount: e.amount, burned: e.burned });
        break;
      case 'PotAwarded': {
        cur.awards.push({ level: e.level, amount: e.amount, winners: e.winners });
        // An award without winners pays nobody (a hand nobody can win is voided, PROTOCOL §8.6).
        if (e.winners.length === 0) break;
        // Odd chips go one each to winners clockwise after the button (§10.2).
        const share = e.amount / BigInt(e.winners.length);
        let odd = e.amount - share * BigInt(e.winners.length);
        const order = clockwiseFrom(e.winners, cur.buttonSeat);
        for (const w of order) {
          const extra = odd > 0n ? 1n : 0n;
          odd -= extra;
          cur.won[w] = (cur.won[w] ?? 0n) + share + extra;
        }
        break;
      }
      case 'PenaltiesShared':
        for (const p of penaltyShares(e.amount, e.seats)) cur.shares[p.seat] = (cur.shares[p.seat] ?? 0n) + p.amount;
        break;
      case 'PenaltiesReturned':
        cur.penaltiesReturned = e.amount;
        break;
      case 'HandEnded': {
        cur.outcome = e.outcome;
        // PROTOCOL §10.4: with every player penalized each gets its own penalty back. The table
        // history does not fetch `PenaltiesReturned` (ten topics at most), so it follows the rule.
        const rec = cur;
        if (rec.penaltiesReturned === 0n && rec.penalties.length > 0 && rec.roster.every((seat) => rec.penalties.some((p) => p.seat === seat))) {
          rec.penaltiesReturned = rec.penalties.reduce((s, p) => s + p.penalty, 0n);
        }
        // Cancelled and voided hands return every contribution and dead blind (§8.1, §8.6, §8.8).
        if (e.outcome === HandOutcome.Settled || e.outcome === HandOutcome.SplitSettled) {
          for (let s = 0; s < 4; s++) flushStreet(cur, s);
          for (const b of cur.blinds) if (b.dead) cur.contributions[b.seat] = (cur.contributions[b.seat] ?? 0n) + b.dead;
        }
        break;
      }
      default:
        break;
    }
  }
  return out.reverse();
}

/**
 * Index of the StateChanged that opened the current betting round. The core emits
 * StateChanged(Bet, street) again whenever the player to act changes (the deadline is re-armed),
 * so a round starts only where the state or the street actually changes. -1 if none.
 */
export function roundStartIndex(events: readonly PokerEvent[]): number {
  let start = -1;
  let prev: { state: number; street: number } | null = null;
  events.forEach((e, i) => {
    if (e.type === 'HandStarted') prev = null;
    if (e.type !== 'StateChanged') return;
    if (e.state === HandState.Bet && (!prev || prev.state !== HandState.Bet || prev.street !== e.street)) start = i;
    prev = { state: e.state, street: e.street };
  });
  return start;
}

/** Seats out of the last hand in `events`: folded, mucked, or folded by a missed step (PROTOCOL §8). */
export function foldedSeats(events: readonly PokerEvent[]): Set<number> {
  const out = new Set<number>();
  for (const e of events) {
    if (e.type === 'HandStarted') out.clear();
    else if (e.type === 'Mucked' || (e.type === 'ActionTaken' && e.action === Action.Fold) || (e.type === 'OffenderPenalized' && e.folded)) out.add(e.seat);
  }
  return out;
}

/** `seats` ordered clockwise (ascending, wrapping) starting after `from`. */
export function clockwiseFrom(seats: readonly number[], from: number): number[] {
  return [...seats].sort((a, b) => ((a - from + 9) % 9 || 9) - ((b - from + 9) % 9 || 9));
}

/**
 * Net result of `seat` in a hand: chips won and penalty shares received, minus chips put in and
 * penalties not returned (PROTOCOL §10.4: a returned penalty comes back to its payer in full).
 */
export function netResult(rec: HandRecord, seat: number): bigint {
  const penalty = rec.penalties.filter((p) => p.seat === seat).reduce((s, p) => s + p.penalty, 0n);
  const kept = (rec.penaltiesReturned ?? 0n) > 0n ? 0n : penalty;
  return (rec.won[seat] ?? 0n) + (rec.shares?.[seat] ?? 0n) - (rec.contributions[seat] ?? 0n) - kept;
}
