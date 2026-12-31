// SPDX-License-Identifier: MIT OR Apache-2.0
// Table view model: posting to enter (PROTOCOL §5 rule 5a, §10.2); penalty sharing (§10.4).
import { describe, expect, it } from 'vitest';
import { hand, mkAddr, params, player, snap, table } from '../../mock/build';
import { foldedSeats, type PokerEvent } from '../../model/events';
import { Action, HandOutcome, HandState, SeatStatus, Street } from '../../model/types';
import { logEntries } from './SidePanel';
import { centerPots, seatModels } from './view';

describe('posting to enter (PROTOCOL §5 rule 5a)', () => {
  const p = params({ smallBlind: 5n, bigBlind: 10n, maxSeats: 6 });
  const seats = [null, { owner: mkAddr('a') }, null, { owner: mkAddr('b') }, { owner: mkAddr('c') }, { owner: mkAddr('d') }];

  it('the dead small blind is in the main pot, not in the poster\'s level', () => {
    // Flop: everyone put in 10 preflop; seat 4 also posted a dead 5.
    const h = hand({
      state: HandState.Bet,
      street: Street.Flop,
      players: [1, 3, 4, 5].map((s) => player(s, { contribution: 10n, posted: s === 4 })),
      pot: 45n,
    });
    const pots = centerPots(snap({ tableId: 1n, table: table(p, seats), hand: h }));
    expect(pots.pots).toHaveLength(1);
    expect(pots.pots[0]!.amount).toBe(45n);
    expect(pots.returned).toBeNull();
    expect(pots.total).toBe(45n);
  });

  it('a waiting seat that posts shows "posting" instead of "waits for big blind"', () => {
    const t = table(p, [...seats.slice(0, 2), { owner: mkAddr('n'), established: false, postToEnter: true, status: SeatStatus.Ready }, ...seats.slice(3)]);
    const h = hand({ state: HandState.Bet, players: [1, 3, 4, 5].map((s) => player(s)) });
    const models = seatModels(snap({ tableId: 1n, table: t, hand: h }));
    expect(models[2]!.badges).toContain('posting');
    const waiting = table(p, [...seats.slice(0, 2), { owner: mkAddr('n'), established: false, status: SeatStatus.Ready }, ...seats.slice(3)]);
    expect(seatModels(snap({ tableId: 1n, table: waiting, hand: h }))[2]!.badges).toContain('waitBB');
  });
});

describe('penalty sharing (PROTOCOL §10.4)', () => {
  const p = params({ smallBlind: 5n, bigBlind: 10n, maxSeats: 3 });
  const seats = [{ owner: mkAddr('a') }, { owner: mkAddr('b') }, { owner: mkAddr('c') }];

  it('after the hand each recipient shows its share and the offender its penalty', () => {
    const s = snap({
      tableId: 1n,
      table: table(p, seats),
      hand: hand({ state: HandState.Idle, players: [] }),
      result: {
        handId: 1n,
        outcome: HandOutcome.CancelledPreDeal,
        board: [],
        awards: [],
        shown: {},
        mucked: [],
        penalties: [{ seat: 2, penalty: 11n, folded: false }],
        shares: [
          { seat: 1, amount: 6n },
          { seat: 0, amount: 5n },
        ],
      },
    });
    const m = seatModels(s);
    expect(m.map((x) => x.share)).toEqual([5n, 6n, 0n]);
    expect(m[2]!.penalty).toBe(11n);
  });

  it('the hand log lists each share, or the return when nobody could receive', () => {
    const ev: PokerEvent[] = [
      { type: 'HandStarted', handId: 1n, time: 0, roster: [0, 1, 2], buttonSeat: 0, sbSeat: 1, bbSeat: 2 },
      { type: 'PenaltiesShared', handId: 1n, amount: 11n, seats: [1, 0] },
      { type: 'PenaltiesReturned', handId: 1n, amount: 30n, seats: [0, 1, 2] },
    ];
    const lines = logEntries(ev, { sb: 5n, bb: 10n }).filter((e) => e.key === 'log.penaltyShare' || e.key === 'log.penaltiesReturned');
    expect(lines).toEqual([
      { kind: 'win', key: 'log.penaltyShare', vars: { amount: 6n }, who: 1 },
      { kind: 'win', key: 'log.penaltyShare', vars: { amount: 5n }, who: 0 },
      { kind: 'line', key: 'log.penaltiesReturned', vars: { amount: 30n } },
    ]);
  });
});

// Players asked to keep seeing their own cards after a fold, until the hand is over.
describe('own cards until the end of the hand (CLIENT §4 "Own cards")', () => {
  const p = params({ smallBlind: 5n, bigBlind: 10n, maxSeats: 3 });
  const t = table(p, [{ owner: mkAddr('a') }, { owner: mkAddr('b') }, { owner: mkAddr('c') }]);
  const HOLE = [5, 18];
  const running = (state: HandState, folded: readonly number[]) =>
    snap({
      tableId: 1n,
      table: t,
      hand: hand({ state, street: Street.Turn, players: [0, 1, 2].map((s) => player(s, { folded: folded.includes(s) })) }),
      mySeat: 0,
      myHole: HOLE,
    });
  const start: PokerEvent = { type: 'HandStarted', handId: 1n, time: 0, roster: [0, 1, 2], buttonSeat: 0, sbSeat: 1, bbSeat: 2 };
  const fold = (seat: number): PokerEvent => ({ type: 'ActionTaken', handId: 1n, seat, action: Action.Fold, streetTotal: 0n, timedOut: false });
  const over = (events: PokerEvent[], shown: Record<number, number[]> = {}) =>
    snap({
      tableId: 1n,
      table: t,
      hand: hand({ state: HandState.Idle, players: [] }),
      mySeat: 0,
      myHole: HOLE,
      events: [start, ...events],
      result: { handId: 1n, outcome: HandOutcome.Settled, board: [], awards: [], shown, mucked: [], penalties: [] },
    });

  it('a fold fades the own cards and keeps them in every later state; other folded seats show none', () => {
    for (const state of [HandState.Bet, HandState.Reveal, HandState.Runout, HandState.Showdown, HandState.Redeal, HandState.Settle]) {
      const m = seatModels(running(state, [0, 1]));
      expect(m[0]).toMatchObject({ cards: HOLE, cardsFolded: true });
      expect(m[1]).toMatchObject({ cards: null, cardsFolded: false });
    }
  });

  it('cards still in play are not faded, and the others stay face down', () => {
    const m = seatModels(running(HandState.Bet, [1]));
    expect(m[0]).toMatchObject({ cards: HOLE, cardsFolded: false });
    expect(m[2]).toMatchObject({ cards: [0, 0], cardsFolded: false });
  });

  it('with the result: faded after a fold, a muck or a missed step, not after a win without a showdown', () => {
    const missed: PokerEvent = { type: 'OffenderPenalized', handId: 1n, seat: 0, penalty: 50n, strikes: 1, folded: true };
    for (const e of [fold(0), { type: 'Mucked', handId: 1n, seat: 0, forced: false } as PokerEvent, missed])
      expect(seatModels(over([e]))[0]).toMatchObject({ cards: HOLE, cardsFolded: true });
    const won = seatModels(over([fold(1), fold(2)]));
    expect(won[0]).toMatchObject({ cards: HOLE, cardsFolded: false });
    expect(won[1]!.cards).toBeNull();
  });

  it('cards shown to everybody are never faded', () => {
    expect(seatModels(over([], { 0: HOLE }))[0]).toMatchObject({ cards: HOLE, cardsFolded: false });
  });

  it('a watcher sees no folded cards', () => {
    const m = seatModels({ ...running(HandState.Bet, [0]), mySeat: null, myHole: null });
    expect(m[0]).toMatchObject({ cards: null, cardsFolded: false });
  });

  it('folds of an earlier hand do not count', () => {
    expect([...foldedSeats([start, fold(0), { ...start, handId: 2n }, { ...fold(1), handId: 2n } as PokerEvent])]).toEqual([1]);
  });
});
