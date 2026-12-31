// SPDX-License-Identifier: MIT OR Apache-2.0
// Scripted table scenarios for review (milestone A1). Each frame is a full snapshot as the real
// client would assemble it from `tableView`, `handView`, `obligations`, events and local state.
// Deadlines are relative to the moment a frame is shown, so countdowns run.
import { cards, type CardId } from '../model/cards';
import type { PokerEvent } from '../model/events';
import type { TableSnapshot } from '../model/snapshot';
import { Action, HandOutcome, HandState, NONE, ObligationKind, RedealStep, SeatStatus, Street, TableMode, type HandPlayerView } from '../model/types';
import { ME, boardOf, hand, mkAddr, obl, obls, params, player, snap, table, type SeatSpec } from './build';

export interface Frame {
  id: string;
  /** Short caption for the scenario switcher (developer tool, English only). */
  title: string;
  build: (t0: number) => TableSnapshot;
  /** A betting action by the player in this frame moves to the next frame. */
  advanceOnAct?: boolean;
}

export interface Scenario {
  id: string;
  title: string;
  tableId: bigint;
  frames: Frame[];
}

const at = (t0: number, s: number) => BigInt(Math.floor(t0) + s);
const act = (action: Action, total: bigint, timedOut = false) => ({ action, total, timedOut });

/** Events with labels, so frames can show "the log up to here". */
function eventLog(entries: [string | null, PokerEvent][]) {
  const list = entries.map(([, e]) => e);
  return {
    all: list,
    until(label: string): PokerEvent[] {
      const i = entries.findIndex(([l]) => l === label);
      if (i < 0) throw new Error(`eventLog: no label ${label}`);
      return list.slice(0, i + 1);
    },
  };
}

// ------------------------------------------------------------------ heads-up (#7)

export const OPP_HU = mkAddr('owner:hu-opponent');
// A named table that admits one medium bot (the opponent is that bot).
const HU_P = params({ maxSeats: 2, bigBlind: 10n, smallBlind: 5n, minBuyIn: 400n, maxBuyIn: 2000n, bond: 100n, name: 'Evening heads-up', maxMediumBots: 1 });
const HU_START = { me: 1240n, opp: 985n };
const HU_HOLE = { me: cards('Ah Qc'), opp: cards('Kd 9d') };
const HU_BOARD = cards('Qh 9c 4s 2d Ad');
const HU_ID = 12n;

export function huEvents(t: number) {
  const id = HU_ID;
  const sc = (state: HandState, street: Street = Street.Preflop): PokerEvent => ({ type: 'StateChanged', handId: id, state, street, deadline: 0n });
  const a = (seat: number, action: Action, streetTotal: bigint): PokerEvent => ({ type: 'ActionTaken', handId: id, seat, action, streetTotal, timedOut: false });
  const card = (deckIndex: number, cardId: CardId): PokerEvent => ({ type: 'CardRevealed', handId: id, deckIndex, cardId });
  return eventLog([
    ['start', { type: 'HandStarted', handId: id, time: t, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 }],
    ['keys', sc(HandState.KeyGen)],
    ['shuffle', sc(HandState.Shuffle)],
    ['deal', sc(HandState.DealHole)],
    ['preflop', sc(HandState.Bet)],
    ['raise', a(0, Action.RaiseTo, 30n)],
    ['call', a(1, Action.Call, 30n)],
    ['flopReveal', sc(HandState.Reveal, Street.Flop)],
    [null, card(5, HU_BOARD[0]!)],
    [null, card(6, HU_BOARD[1]!)],
    [null, card(7, HU_BOARD[2]!)],
    [null, sc(HandState.Bet, Street.Flop)],
    ['flopCheck', a(1, Action.Check, 0n)],
    ['flopBet', a(0, Action.RaiseTo, 30n)],
    [null, a(1, Action.Call, 30n)],
    [null, sc(HandState.Reveal, Street.Turn)],
    [null, card(9, HU_BOARD[3]!)],
    ['turn', sc(HandState.Bet, Street.Turn)],
    [null, a(1, Action.Check, 0n)],
    [null, a(0, Action.Check, 0n)],
    [null, sc(HandState.Reveal, Street.River)],
    [null, card(11, HU_BOARD[4]!)],
    [null, sc(HandState.Bet, Street.River)],
    [null, a(1, Action.Check, 0n)],
    [null, a(0, Action.RaiseTo, 100n)],
    [null, a(1, Action.Call, 100n)],
    ['showdown', sc(HandState.Showdown, Street.River)],
    [null, card(0, HU_HOLE.me[0]!)],
    [null, card(2, HU_HOLE.me[1]!)],
    [null, card(1, HU_HOLE.opp[0]!)],
    [null, card(3, HU_HOLE.opp[1]!)],
    [null, { type: 'PotAwarded', handId: id, level: 0, amount: 320n, winners: [0] }],
    ['end', { type: 'HandEnded', handId: id, outcome: HandOutcome.Settled }],
  ]);
}

function huTable(meIn: bigint, oppIn: bigint, over: { meStack?: bigint; oppStack?: bigint } = {}) {
  return table(
    HU_P,
    [
      { owner: ME, stack: over.meStack ?? HU_START.me - meIn },
      { owner: OPP_HU, stack: over.oppStack ?? HU_START.opp - oppIn, botKind: 1 },
    ],
    { handId: HU_ID, lastBBSeat: 0, lastSBSeat: 1 },
  );
}

function huHand(over: Parameters<typeof hand>[0]) {
  return hand({ handId: HU_ID, buttonSeat: 0, sbSeat: 0, bbSeat: 1, currentBet: 10n, raiseIncrement: 10n, ...over });
}

const blindsHU = (): HandPlayerView[] => [player(0, { streetAmount: 5n, contribution: 5n }), player(1, { streetAmount: 10n, contribution: 10n })];

const heads: Scenario = {
  id: 'hu',
  title: 'Heads-up hand, preflop → showdown',
  tableId: 7n,
  frames: [
    {
      id: 'keys',
      title: 'KeyGen: hand keys 1/2',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(5n, 10n),
          hand: huHand({ state: HandState.KeyGen, deadline: at(t0, 52), players: blindsHU() }),
          obligations: obls([0, 1], ObligationKind.Key, [0]),
          mySeat: 0,
          events: huEvents(t0).until('keys'),
        }),
    },
    {
      id: 'shuffle-mine',
      title: 'Shuffle 1/2: this device proves',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(5n, 10n),
          hand: huHand({ state: HandState.Shuffle, shuffleRound: 0, deadline: at(t0, 113), players: blindsHU() }),
          obligations: [obl(0, ObligationKind.ShuffleRound)],
          mySeat: 0,
          work: { kind: 'shuffle', progress: 0.62 },
          events: huEvents(t0).until('shuffle'),
        }),
    },
    {
      id: 'shuffle-opp',
      title: 'Shuffle 2/2: opponent proves',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(5n, 10n),
          hand: huHand({ state: HandState.Shuffle, shuffleRound: 1, deadline: at(t0, 104), players: blindsHU() }),
          obligations: [obl(1, ObligationKind.ShuffleRound)],
          mySeat: 0,
          events: huEvents(t0).until('shuffle'),
        }),
    },
    {
      id: 'deal',
      title: 'DealHole: dealing 1/2',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(5n, 10n),
          hand: huHand({ state: HandState.DealHole, deadline: at(t0, 48), players: blindsHU() }),
          obligations: obls([0, 1], ObligationKind.HoleShares, [0]),
          mySeat: 0,
          events: huEvents(t0).until('deal'),
        }),
    },
    {
      id: 'preflop-me',
      title: 'Preflop: your action (SB/button)',
      advanceOnAct: true,
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(5n, 10n),
          hand: huHand({
            state: HandState.Bet,
            toAct: 0,
            deadline: at(t0, 38),
            players: [player(0, { streetAmount: 5n, contribution: 5n, raiseOpen: true }), player(1, { streetAmount: 10n, contribution: 10n })],
          }),
          obligations: [obl(0, ObligationKind.Action)],
          mySeat: 0,
          myHole: HU_HOLE.me,
          events: huEvents(t0).until('preflop'),
        }),
    },
    {
      id: 'preflop-opp',
      title: 'Preflop: opponent to act after your raise',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(30n, 10n),
          hand: huHand({
            state: HandState.Bet,
            toAct: 1,
            currentBet: 30n,
            raiseIncrement: 20n,
            deadline: at(t0, 31),
            players: [
              player(0, { streetAmount: 30n, contribution: 30n, level: 30n, acted: true }),
              player(1, { streetAmount: 10n, contribution: 10n, raiseOpen: true }),
            ],
          }),
          obligations: [obl(1, ObligationKind.Action)],
          mySeat: 0,
          myHole: HU_HOLE.me,
          lastActions: { 0: act(Action.RaiseTo, 30n) },
          events: huEvents(t0).until('raise'),
        }),
    },
    {
      id: 'flop-reveal',
      title: 'Reveal: revealing the flop',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(30n, 30n),
          hand: huHand({
            state: HandState.Reveal,
            street: Street.Flop,
            currentBet: 0n,
            deadline: at(t0, 55),
            players: [player(0, { contribution: 30n }), player(1, { contribution: 30n })],
          }),
          obligations: [obl(0, ObligationKind.StreetShares, true), obl(1, ObligationKind.StreetShares)],
          mySeat: 0,
          myHole: HU_HOLE.me,
          events: huEvents(t0).until('flopReveal'),
        }),
    },
    {
      id: 'flop-me',
      title: 'Flop: opponent checked, your bet',
      advanceOnAct: true,
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(30n, 30n),
          hand: huHand({
            state: HandState.Bet,
            street: Street.Flop,
            toAct: 0,
            currentBet: 0n,
            deadline: at(t0, 41),
            board: boardOf(HU_BOARD, 3),
            players: [player(0, { contribution: 30n, raiseOpen: true }), player(1, { contribution: 30n, acted: true })],
          }),
          obligations: [obl(0, ObligationKind.Action)],
          mySeat: 0,
          myHole: HU_HOLE.me,
          lastActions: { 1: act(Action.Check, 0n) },
          events: huEvents(t0).until('flopCheck'),
        }),
    },
    {
      id: 'turn-opp',
      title: 'Turn: opponent clock at 9 s',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(60n, 60n),
          hand: huHand({
            state: HandState.Bet,
            street: Street.Turn,
            toAct: 1,
            currentBet: 0n,
            deadline: at(t0, 9),
            board: boardOf(HU_BOARD, 4),
            players: [player(0, { contribution: 60n }), player(1, { contribution: 60n, raiseOpen: true })],
          }),
          obligations: [obl(1, ObligationKind.Action)],
          mySeat: 0,
          myHole: HU_HOLE.me,
          events: huEvents(t0).until('turn'),
        }),
    },
    {
      id: 'showdown',
      title: 'Showdown: revealing hands 1/2',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(160n, 160n),
          hand: huHand({
            state: HandState.Showdown,
            street: Street.River,
            currentBet: 0n,
            deadline: at(t0, 50),
            board: HU_BOARD,
            players: [player(0, { contribution: 160n }), player(1, { contribution: 160n })],
          }),
          obligations: obls([0, 1], ObligationKind.ShowdownReveal, [0]),
          mySeat: 0,
          myHole: HU_HOLE.me,
          events: huEvents(t0).until('showdown'),
        }),
    },
    {
      id: 'result',
      title: 'Settled: you win 320',
      build: (t0) =>
        snap({
          tableId: 7n,
          table: huTable(0n, 0n, { meStack: 1400n, oppStack: 825n }),
          hand: { ...huHand({ players: [] }), state: HandState.Idle, n: 0, pot: 0n, toAct: NONE },
          mySeat: 0,
          result: {
            handId: HU_ID,
            outcome: HandOutcome.Settled,
            board: HU_BOARD,
            awards: [{ level: 0, amount: 320n, winners: [0] }],
            shown: { 0: HU_HOLE.me, 1: HU_HOLE.opp },
            mucked: [],
            penalties: [],
          },
          events: huEvents(t0).all,
        }),
    },
  ],
};

// ------------------------------------------------------------------ 6-max, side pots (#3)

const SP = {
  A: mkAddr('owner:6max-a'),
  B: mkAddr('owner:6max-b'),
  C: mkAddr('owner:6max-c'),
  D: mkAddr('owner:6max-d'),
};
// Chat on (the Chat tab opens first, CLIENT §4.4).
const SP_P = params({ maxSeats: 6, bigBlind: 20n, smallBlind: 10n, minBuyIn: 400n, maxBuyIn: 4000n, bond: 200n, chat: true });
const SP_ID = 57n;
const SP_BOARD = cards('Kc 8d 3s 5h Ks');
const SP_HOLE = { B: cards('8h 8c'), me: cards('Ah Kh'), C: cards('Qd Qs'), D: cards('Ad Jd') };
// Start stacks: A 2000, B 340, you 1500, C 780, D 2600 (7,220 in total).

function spTable(stacks: [bigint, bigint, bigint, bigint, bigint], over: { cSittingOut?: boolean } = {}) {
  const [a, b, me, c, d] = stacks;
  const seats: (SeatSpec | null)[] = [
    { owner: SP.A, stack: a },
    { owner: SP.B, stack: b },
    { owner: ME, stack: me },
    { owner: SP.C, stack: c, ...(over.cSittingOut ? { status: SeatStatus.SittingOut, established: false, sitOutSince: 0n } : {}) },
    null,
    { owner: SP.D, stack: d },
  ];
  return table(SP_P, seats, { handId: SP_ID, lastBBSeat: 0, lastSBSeat: 5 });
}

function spEvents(t: number) {
  const id = SP_ID;
  const a = (seat: number, action: Action, streetTotal: bigint): PokerEvent => ({ type: 'ActionTaken', handId: id, seat, action, streetTotal, timedOut: false });
  const sc = (state: HandState, street: Street = Street.Preflop): PokerEvent => ({ type: 'StateChanged', handId: id, state, street, deadline: 0n });
  const card = (deckIndex: number, cardId: CardId): PokerEvent => ({ type: 'CardRevealed', handId: id, deckIndex, cardId });
  // n = 5: hole 0..9 (roster index i → i and i + 5), burn 10, flop 11..13, burn 14, turn 15, burn 16, river 17
  return eventLog([
    [null, { type: 'HandStarted', handId: id, time: t, roster: [0, 1, 2, 3, 5], buttonSeat: 5, sbSeat: 0, bbSeat: 1 }],
    [null, sc(HandState.Bet)],
    [null, a(2, Action.RaiseTo, 60n)],
    [null, a(3, Action.Call, 60n)],
    [null, a(5, Action.Call, 60n)],
    [null, a(0, Action.Fold, 10n)],
    [null, a(1, Action.RaiseTo, 340n)],
    [null, a(2, Action.Call, 340n)],
    [null, a(3, Action.Call, 340n)],
    [null, a(5, Action.Call, 340n)],
    [null, sc(HandState.Reveal, Street.Flop)],
    [null, card(11, SP_BOARD[0]!)],
    [null, card(12, SP_BOARD[1]!)],
    [null, card(13, SP_BOARD[2]!)],
    [null, sc(HandState.Bet, Street.Flop)],
    [null, a(2, Action.RaiseTo, 400n)],
    [null, a(3, Action.RaiseTo, 440n)],
    ['facing', a(5, Action.Call, 440n)],
    [null, a(2, Action.Call, 440n)],
    [null, sc(HandState.Reveal, Street.Turn)],
    [null, card(15, SP_BOARD[3]!)],
    [null, sc(HandState.Bet, Street.Turn)],
    [null, a(2, Action.Check, 0n)],
    [null, a(5, Action.Check, 0n)],
    [null, sc(HandState.Reveal, Street.River)],
    [null, card(17, SP_BOARD[4]!)],
    [null, sc(HandState.Bet, Street.River)],
    [null, a(2, Action.Check, 0n)],
    [null, a(5, Action.Check, 0n)],
    ['showdown', sc(HandState.Showdown, Street.River)],
    [null, card(1, SP_HOLE.B[0]!)],
    [null, card(6, SP_HOLE.B[1]!)],
    [null, card(2, SP_HOLE.me[0]!)],
    [null, card(7, SP_HOLE.me[1]!)],
    [null, card(3, SP_HOLE.C[0]!)],
    [null, card(8, SP_HOLE.C[1]!)],
    [null, card(4, SP_HOLE.D[0]!)],
    [null, card(9, SP_HOLE.D[1]!)],
    [null, { type: 'PotAwarded', handId: id, level: 0, amount: 1370n, winners: [1] }],
    [null, { type: 'PotAwarded', handId: id, level: 1, amount: 1320n, winners: [2] }],
    ['end', { type: 'HandEnded', handId: id, outcome: HandOutcome.Settled }],
  ]);
}

const spPlayers = (me: Partial<HandPlayerView>, c: Partial<HandPlayerView>, d: Partial<HandPlayerView>): HandPlayerView[] => [
  player(0, { contribution: 10n, folded: true, released: true, acted: true }),
  player(1, { contribution: 340n, allIn: true, acted: true }),
  player(2, me),
  player(3, c),
  player(5, d),
];

const sidePots: Scenario = {
  id: 'sidepots',
  title: '6-max: short all-in, side pots, showdown',
  tableId: 3n,
  frames: [
    {
      id: 'flop-raise-closed',
      title: 'Flop: facing a short all-in, raising closed (B3)',
      advanceOnAct: true,
      build: (t0) =>
        snap({
          tableId: 3n,
          table: spTable([1990n, 0n, 760n, 0n, 1820n]),
          hand: hand({
            handId: SP_ID,
            state: HandState.Bet,
            street: Street.Flop,
            buttonSeat: 5,
            sbSeat: 0,
            bbSeat: 1,
            toAct: 2,
            currentBet: 440n,
            raiseIncrement: 400n,
            deadline: at(t0, 40),
            board: boardOf(SP_BOARD, 3),
            players: spPlayers(
              { contribution: 740n, streetAmount: 400n, level: 400n, acted: true, raiseOpen: false },
              { contribution: 780n, streetAmount: 440n, level: 440n, acted: true, allIn: true },
              { contribution: 780n, streetAmount: 440n, level: 440n, acted: true },
            ),
          }),
          obligations: [obl(2, ObligationKind.Action)],
          mySeat: 2,
          myHole: SP_HOLE.me,
          lastActions: { 2: act(Action.RaiseTo, 400n), 3: act(Action.RaiseTo, 440n), 5: act(Action.Call, 440n) },
          events: spEvents(t0).until('facing'),
        }),
    },
    {
      id: 'showdown',
      title: 'Showdown: revealing hands 2/4',
      build: (t0) =>
        snap({
          tableId: 3n,
          table: spTable([1990n, 0n, 720n, 0n, 1820n]),
          hand: hand({
            handId: SP_ID,
            state: HandState.Showdown,
            street: Street.River,
            buttonSeat: 5,
            sbSeat: 0,
            bbSeat: 1,
            deadline: at(t0, 52),
            board: SP_BOARD,
            players: spPlayers({ contribution: 780n, acted: true }, { contribution: 780n, acted: true, allIn: true }, { contribution: 780n, acted: true }),
          }),
          obligations: obls([1, 2, 3, 5], ObligationKind.ShowdownReveal, [1, 2]),
          mySeat: 2,
          myHole: SP_HOLE.me,
          events: spEvents(t0).until('showdown'),
        }),
    },
    {
      id: 'result',
      title: 'Settled: main pot and side pot',
      build: (t0) =>
        snap({
          tableId: 3n,
          table: spTable([1990n, 1370n, 2040n, 0n, 1820n], { cSittingOut: true }),
          hand: { ...hand({ handId: SP_ID, players: [] }), state: HandState.Idle, n: 0, pot: 0n, buttonSeat: 5, sbSeat: 0, bbSeat: 1 },
          mySeat: 2,
          result: {
            handId: SP_ID,
            outcome: HandOutcome.Settled,
            board: SP_BOARD,
            awards: [
              { level: 0, amount: 1370n, winners: [1] },
              { level: 1, amount: 1320n, winners: [2] },
            ],
            shown: { 1: SP_HOLE.B, 2: SP_HOLE.me, 3: SP_HOLE.C, 5: SP_HOLE.D },
            mucked: [],
            penalties: [],
          },
          events: spEvents(t0).all,
        }),
    },
  ],
};

// ------------------------------------------------------------------ heads-up all-in, runout (#44)

const AI_OPP = mkAddr('owner:allin-opp');
const AI_P = params({ maxSeats: 2, bigBlind: 50n, smallBlind: 25n, minBuyIn: 2000n, maxBuyIn: 10000n, bond: 500n });
const AI_ID = 3n;
const AI_BOARD = cards('9c 7d 2s Ah 4c');
const AI_HOLE = { me: cards('Ac Ad'), opp: cards('Kh Ks') };
// Start stacks: opponent 2500 (seat 0, button/SB), you 2000 (seat 1, BB).

function aiEvents(t: number) {
  const id = AI_ID;
  const a = (seat: number, action: Action, streetTotal: bigint): PokerEvent => ({ type: 'ActionTaken', handId: id, seat, action, streetTotal, timedOut: false });
  const sc = (state: HandState, street: Street = Street.Preflop): PokerEvent => ({ type: 'StateChanged', handId: id, state, street, deadline: 0n });
  const card = (deckIndex: number, cardId: CardId): PokerEvent => ({ type: 'CardRevealed', handId: id, deckIndex, cardId });
  return eventLog([
    [null, { type: 'HandStarted', handId: id, time: t, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 }],
    [null, sc(HandState.Bet)],
    [null, a(0, Action.RaiseTo, 150n)],
    [null, a(1, Action.RaiseTo, 2000n)],
    [null, a(0, Action.Call, 2000n)],
    ['runout', sc(HandState.Runout)],
    [null, card(5, AI_BOARD[0]!)],
    [null, card(6, AI_BOARD[1]!)],
    [null, card(7, AI_BOARD[2]!)],
    [null, card(9, AI_BOARD[3]!)],
    ['board', card(11, AI_BOARD[4]!)],
    [null, card(1, AI_HOLE.me[0]!)],
    [null, card(3, AI_HOLE.me[1]!)],
    [null, card(0, AI_HOLE.opp[0]!)],
    [null, card(2, AI_HOLE.opp[1]!)],
    [null, { type: 'PotAwarded', handId: id, level: 0, amount: 4000n, winners: [1] }],
    ['end', { type: 'HandEnded', handId: id, outcome: HandOutcome.Settled }],
  ]);
}

const aiTable = (opp: bigint, me: bigint) => table(AI_P, [{ owner: AI_OPP, stack: opp }, { owner: ME, stack: me }], { handId: AI_ID, lastBBSeat: 0, lastSBSeat: 1 });
const aiPlayers = () => [player(0, { contribution: 2000n, acted: true }), player(1, { contribution: 2000n, acted: true, allIn: true })];

const allIn: Scenario = {
  id: 'allin',
  title: 'Heads-up all-in preflop: runout (B11)',
  tableId: 44n,
  frames: [
    {
      id: 'runout-board',
      title: 'Runout step 1: board 1/2',
      build: (t0) =>
        snap({
          tableId: 44n,
          table: aiTable(500n, 0n),
          hand: hand({ handId: AI_ID, state: HandState.Runout, runoutStep: 1, buttonSeat: 0, sbSeat: 0, bbSeat: 1, deadline: at(t0, 49), players: aiPlayers() }),
          obligations: obls([0, 1], ObligationKind.RunoutShares, [1]),
          mySeat: 1,
          myHole: AI_HOLE.me,
          events: aiEvents(t0).until('runout'),
        }),
    },
    {
      id: 'runout-hands',
      title: 'Runout step 2: opening hands 1/2',
      build: (t0) =>
        snap({
          tableId: 44n,
          table: aiTable(500n, 0n),
          hand: hand({ handId: AI_ID, state: HandState.Runout, runoutStep: 2, street: Street.River, buttonSeat: 0, sbSeat: 0, bbSeat: 1, deadline: at(t0, 55), board: AI_BOARD, players: aiPlayers() }),
          obligations: obls([0, 1], ObligationKind.RunoutShares, [1]),
          mySeat: 1,
          myHole: AI_HOLE.me,
          events: aiEvents(t0).until('board'),
        }),
    },
    {
      id: 'result',
      title: 'Settled: you win 4,000',
      build: (t0) =>
        snap({
          tableId: 44n,
          table: aiTable(500n, 4000n),
          hand: { ...hand({ handId: AI_ID, players: [] }), state: HandState.Idle, n: 0, pot: 0n, buttonSeat: 0, sbSeat: 0, bbSeat: 1 },
          mySeat: 1,
          result: {
            handId: AI_ID,
            outcome: HandOutcome.Settled,
            board: AI_BOARD,
            awards: [{ level: 0, amount: 4000n, winners: [1] }],
            shown: { 0: AI_HOLE.opp, 1: AI_HOLE.me },
            mucked: [],
            penalties: [],
          },
          events: aiEvents(t0).all,
        }),
    },
  ],
};

// ------------------------------------------------------------------ protocol steps, 6 seats (#12)

const PR = [0, 1, 2, 3, 5].map((i) => mkAddr(`owner:proto-${i}`));
// A private (invite-only) table: the beta default (CLIENT.md §4).
const PR_P = params({ maxSeats: 6, bigBlind: 50n, smallBlind: 25n, minBuyIn: 2000n, maxBuyIn: 10000n, bond: 500n, inviteSigner: mkAddr('invite-signer:12') });
const PR_ID = 31n;
const PR_STACKS = [4200n, 6150n, 2975n, 5000n, 3850n, 8800n];

function prTable(over: { seat3?: Partial<SeatSpec>; blinds?: boolean } = {}) {
  const owners = [PR[0]!, PR[1]!, PR[2]!, PR[3]!, ME, PR[4]!];
  const blinds = over.blinds ?? true;
  return table(
    PR_P,
    owners.map((owner, i) => ({
      owner,
      stack: PR_STACKS[i]! - (blinds && i === 2 ? 25n : blinds && i === 3 ? 50n : 0n),
      ...(i === 3 ? over.seat3 : {}),
    })),
    { handId: PR_ID, lastBBSeat: 2, lastSBSeat: 1, host: PR[0]! },
  );
}

const prPlayers = () => [0, 1, 2, 3, 4, 5].map((s) => (s === 2 ? player(2, { streetAmount: 25n }) : s === 3 ? player(3, { streetAmount: 50n }) : player(s)));
const prHand = (over: Partial<Parameters<typeof hand>[0]>) =>
  hand({ handId: PR_ID, buttonSeat: 1, sbSeat: 2, bbSeat: 3, currentBet: 50n, raiseIncrement: 50n, players: prPlayers(), ...over });
const prStart = (t: number): PokerEvent => ({ type: 'HandStarted', handId: PR_ID, time: t, roster: [0, 1, 2, 3, 4, 5], buttonSeat: 1, sbSeat: 2, bbSeat: 3 });
const prState = (state: HandState): PokerEvent => ({ type: 'StateChanged', handId: PR_ID, state, street: Street.Preflop, deadline: 0n });

const protocol: Scenario = {
  id: 'protocol',
  title: 'Protocol steps in progress (6 players)',
  tableId: 12n,
  frames: [
    {
      id: 'keys',
      title: 'KeyGen: 4/6',
      build: (t0) =>
        snap({
          tableId: 12n,
          table: prTable(),
          hand: prHand({ state: HandState.KeyGen, deadline: at(t0, 41) }),
          obligations: obls([0, 1, 2, 3, 4, 5], ObligationKind.Key, [1, 2, 4, 5]),
          mySeat: 4,
          events: [prStart(t0), prState(HandState.KeyGen)],
        }),
    },
    {
      id: 'shuffle-other',
      title: 'Shuffle 3/6: seat 3 proves (a player joined)',
      build: (t0) =>
        snap({
          tableId: 12n,
          table: prTable(),
          hand: prHand({ state: HandState.Shuffle, shuffleRound: 2, deadline: at(t0, 97) }),
          obligations: [obl(2, ObligationKind.ShuffleRound)],
          mySeat: 4,
          events: [prStart(t0), prState(HandState.KeyGen), prState(HandState.Shuffle)],
          // A player joined since the last hand: no prepared shuffle to adopt (CLIENT §5b).
          rosterChange: { joined: 1, left: 0, satOut: 0 },
        }),
    },
    {
      id: 'shuffle-mine',
      title: 'Shuffle 5/6: this device proves (47 %)',
      build: (t0) =>
        snap({
          tableId: 12n,
          table: prTable(),
          hand: prHand({ state: HandState.Shuffle, shuffleRound: 4, deadline: at(t0, 109) }),
          obligations: [obl(4, ObligationKind.ShuffleRound)],
          mySeat: 4,
          work: { kind: 'shuffle', progress: 0.47 },
          events: [prStart(t0), prState(HandState.KeyGen), prState(HandState.Shuffle)],
        }),
    },
    {
      id: 'deal',
      title: 'DealHole: dealing 4/6',
      build: (t0) =>
        snap({
          tableId: 12n,
          table: prTable(),
          hand: prHand({ state: HandState.DealHole, deadline: at(t0, 38) }),
          obligations: obls([0, 1, 2, 3, 4, 5], ObligationKind.HoleShares, [0, 1, 4, 5]),
          mySeat: 4,
          events: [prStart(t0), prState(HandState.KeyGen), prState(HandState.Shuffle), prState(HandState.DealHole)],
        }),
    },
    {
      id: 'cancelled',
      title: 'Cancelled: seat 4 missed DealHole (F5)',
      build: (t0) =>
        snap({
          tableId: 12n,
          table: prTable({
            blinds: false,
            seat3: { status: SeatStatus.SittingOut, bond: 400n, strikes: 1, established: false, sitOutSince: at(t0, -4) },
          }),
          hand: { ...prHand({}), state: HandState.Idle, n: 0, players: [], pot: 0n },
          mySeat: 4,
          result: {
            handId: PR_ID,
            outcome: HandOutcome.CancelledPreDeal,
            board: [],
            awards: [],
            shown: {},
            mucked: [],
            penalties: [{ seat: 3, penalty: 100n, folded: false }],
            shares: [2, 4, 5, 0, 1].map((seat) => ({ seat, amount: 20n })),
          },
          events: [
            prStart(t0),
            prState(HandState.KeyGen),
            prState(HandState.Shuffle),
            prState(HandState.DealHole),
            { type: 'OffenderPenalized', handId: PR_ID, seat: 3, penalty: 100n, strikes: 1, folded: false },
            { type: 'PenaltiesShared', handId: PR_ID, amount: 100n, seats: [2, 4, 5, 0, 1] },
            { type: 'HandEnded', handId: PR_ID, outcome: HandOutcome.CancelledPreDeal },
          ],
        }),
    },
  ],
};

// ------------------------------------------------------------------ new deck after a community failure, 9-max (#9)

const RS = { E: mkAddr('owner:r-e'), F: mkAddr('owner:r-f'), G: mkAddr('owner:r-g'), H: mkAddr('owner:r-h'), I: mkAddr('owner:r-i') };
// A strict table: the first community failure makes a new deck (§8.10 needs a resilient hand).
const RS_P = params({ mode: TableMode.Strict, maxSeats: 9, bigBlind: 50n, smallBlind: 25n, minBuyIn: 2000n, maxBuyIn: 10000n, bond: 500n });
const RS_ID = 204n;
const RS_BOARD = cards('Jd 7c 2h Qs 9h');
const RS_ROSTER = [0, 1, 3, 4, 6];
// PROTOCOL §9.1: seat 0 folded on the flop; seat 4 missed its share of the turn and folded.
// Every player that has not missed a step holds the new deck, seat 0 too: it prepares its cards,
// shuffles it in turn (PROTOCOL §9.2) and checks it.
const RS_HOLDERS = [0, 1, 3, 6];

function rsTable(t0: number, over: { F?: bigint; H?: bigint } = {}) {
  return table(
    RS_P,
    [
      { owner: RS.E, stack: 3150n },
      { owner: ME, stack: 5420n },
      null,
      { owner: RS.F, stack: over.F ?? 7700n },
      { owner: RS.G, stack: 2440n, bond: 250n, strikes: 1 },
      null,
      { owner: RS.H, stack: over.H ?? 9950n },
      { owner: RS.I, stack: 2210n, status: SeatStatus.SittingOut, established: false, sitOutSince: at(t0, -312) },
    ],
    { handId: RS_ID, lastBBSeat: 0, lastSBSeat: 6 },
  );
}

const rsOffender = { folded: true, holder: false, penalized: true };
// Seat 0 folded on the flop (its fold released the first deck's cards; a new deck makes it owe them again).
const rsFolded = { folded: true };
const rsPlayers = () => RS_ROSTER.map((s) => player(s, { contribution: 50n, acted: false, ...(s === 4 ? rsOffender : s === 0 ? rsFolded : {}) }));
const rsHand = (over: Partial<Parameters<typeof hand>[0]>) =>
  hand({ handId: RS_ID, buttonSeat: 6, sbSeat: 0, bbSeat: 1, currentBet: 0n, raiseIncrement: 50n, deckGen: 1, resilient: false, players: rsPlayers(), ...over });
const rsLog = (t: number) =>
  eventLog([
    [null, { type: 'HandStarted', handId: RS_ID, time: t, roster: RS_ROSTER, buttonSeat: 6, sbSeat: 0, bbSeat: 1 }],
    [null, { type: 'StateChanged', handId: RS_ID, state: HandState.Bet, street: Street.Flop, deadline: 0n }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 0, action: Action.Fold, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 1, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 3, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 4, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 6, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'StateChanged', handId: RS_ID, state: HandState.Reveal, street: Street.Turn, deadline: 0n }],
    [null, { type: 'OffenderPenalized', handId: RS_ID, seat: 4, penalty: 250n, strikes: 1, folded: true }],
    [null, { type: 'RedealStarted', handId: RS_ID, deckGen: 1, holders: RS_HOLDERS }],
    [null, { type: 'StateChanged', handId: RS_ID, state: HandState.Redeal, street: Street.Turn, deadline: 0n }],
    [null, { type: 'HolesReencrypted', handId: RS_ID, deckGen: 1, seat: 0 }],
    ['prepare', { type: 'HolesReencrypted', handId: RS_ID, deckGen: 1, seat: 3 }],
    [null, { type: 'HolesReencrypted', handId: RS_ID, deckGen: 1, seat: 1 }],
    [null, { type: 'HolesReencrypted', handId: RS_ID, deckGen: 1, seat: 6 }],
    ['shuffle', { type: 'RedealRound', handId: RS_ID, deckGen: 1, round: 0 }],
    [null, { type: 'RedealRound', handId: RS_ID, deckGen: 1, round: 1 }],
    [null, { type: 'RedealRound', handId: RS_ID, deckGen: 1, round: 2 }],
    [null, { type: 'RedealRound', handId: RS_ID, deckGen: 1, round: 3 }],
    [null, { type: 'Blinded', handId: RS_ID, seat: 0, candidates: [0, 1] }],
    ['check', { type: 'Blinded', handId: RS_ID, seat: 3, candidates: [0, 1] }],
    [null, { type: 'Blinded', handId: RS_ID, seat: 1, candidates: [0, 1] }],
    [null, { type: 'Blinded', handId: RS_ID, seat: 6, candidates: [0, 1] }],
    [null, { type: 'Opened', handId: RS_ID, seat: 0, candidates: [0, 1] }],
    [null, { type: 'Opened', handId: RS_ID, seat: 1, candidates: [0, 1] }],
    [null, { type: 'Opened', handId: RS_ID, seat: 3, candidates: [0, 1] }],
    [null, { type: 'Opened', handId: RS_ID, seat: 6, candidates: [0, 1] }],
    [null, { type: 'PassTested', handId: RS_ID, passStart: 0, passEnd: 2, cleanMask: 0b11 }],
    [null, { type: 'StateChanged', handId: RS_ID, state: HandState.Reveal, street: Street.Turn, deadline: 0n }],
    ['designated', { type: 'Designated', handId: RS_ID, seat: 6 }],
    ['continues', { type: 'StateChanged', handId: RS_ID, state: HandState.Bet, street: Street.Turn, deadline: 0n }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 1, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 3, action: Action.RaiseTo, streetTotal: 200n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 6, action: Action.Call, streetTotal: 200n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RS_ID, seat: 1, action: Action.Fold, streetTotal: 0n, timedOut: true }],
    ['river', { type: 'StateChanged', handId: RS_ID, state: HandState.Reveal, street: Street.River, deadline: 0n }],
  ]);

const redeal: Scenario = {
  id: 'redeal',
  title: 'New deck after a missed share (PROTOCOL §9)',
  tableId: 9n,
  frames: [
    {
      id: 'prepare',
      title: 'Seat 5 missed the turn: new deck, every player prepares its cards (seat 1 folded too), 2/4',
      build: (t0) =>
        snap({
          tableId: 9n,
          table: rsTable(t0),
          hand: rsHand({ state: HandState.Redeal, street: Street.Turn, deadline: at(t0, 54), board: boardOf(RS_BOARD, 3), redealStep: RedealStep.Reencrypt }),
          obligations: obls(RS_HOLDERS, ObligationKind.Reencrypt, [0, 3]),
          mySeat: 1,
          myHole: cards('Jh Ts'),
          work: { kind: 'redealPrepare', progress: 0.5 },
          events: rsLog(t0).until('prepare'),
        }),
    },
    {
      id: 'shuffle-mine',
      title: 'New deck: every player that has not missed a step shuffles it, this device 2/4',
      build: (t0) =>
        snap({
          tableId: 9n,
          table: rsTable(t0),
          hand: rsHand({ state: HandState.Redeal, street: Street.Turn, deadline: at(t0, 110), board: boardOf(RS_BOARD, 3), redealStep: RedealStep.Shuffle, redealRound: 1 }),
          obligations: [obl(RS_HOLDERS[1]!, ObligationKind.RedealShuffle)],
          mySeat: 1,
          myHole: cards('Jh Ts'),
          work: { kind: 'redeal', progress: 0.6 },
          events: rsLog(t0).until('shuffle'),
        }),
    },
    {
      id: 'check',
      title: 'New deck: checking 2 cards against the cards in play (2/4)',
      build: (t0) =>
        snap({
          tableId: 9n,
          table: rsTable(t0),
          hand: rsHand({
            state: HandState.Redeal,
            street: Street.Turn,
            deadline: at(t0, 52),
            board: boardOf(RS_BOARD, 3),
            redealStep: RedealStep.Blind,
            redealRound: RS_HOLDERS.length,
            passStart: 0,
            passEnd: 2,
          }),
          obligations: obls(RS_HOLDERS, ObligationKind.Blind, [0, 3]),
          mySeat: 1,
          myHole: cards('Jh Ts'),
          work: { kind: 'redealCheck', progress: 0.5 },
          events: rsLog(t0).until('check'),
        }),
    },
    {
      id: 'reveal-designated',
      title: 'Reveal turn from the new deck: seat 1 (folded) releases it, seat 7 drawn to reveal last',
      build: (t0) =>
        snap({
          tableId: 9n,
          table: rsTable(t0),
          hand: rsHand({
            state: HandState.Reveal,
            street: Street.Turn,
            deadline: at(t0, 58),
            board: boardOf(RS_BOARD, 3),
            sharePhase: 1,
            designating: true,
            designatedSeat: 6,
            phaseBlock: 1_204_960n,
            cleanMask: 0b11,
          }),
          // Phase A: the folded holder's release of the new deck's cards, the contenders but the designated one.
          obligations: [obl(0, ObligationKind.Release), ...obls([1, 3], ObligationKind.StreetShares, [3])],
          mySeat: 1,
          myHole: cards('Jh Ts'),
          work: { kind: 'streetShares', progress: 0.4 },
          events: rsLog(t0).until('designated'),
        }),
    },
    {
      id: 'continues',
      title: 'Turn betting continues with the new deck',
      advanceOnAct: true,
      build: (t0) =>
        snap({
          tableId: 9n,
          table: rsTable(t0),
          hand: rsHand({
            state: HandState.Bet,
            street: Street.Turn,
            toAct: 1,
            deadline: at(t0, 44),
            board: boardOf(RS_BOARD, 4),
            players: RS_ROSTER.map((s) =>
              player(s, {
                contribution: 50n,
                ...(s === 4 ? rsOffender : {}),
                ...(s === 0 ? { ...rsFolded, released: true } : {}),
                ...(s === 1 ? { raiseOpen: true } : {}),
              }),
            ),
          }),
          obligations: [obl(1, ObligationKind.Action)],
          mySeat: 1,
          myHole: cards('Jh Ts'),
          lastActions: {},
          events: rsLog(t0).until('continues'),
        }),
    },
    {
      id: 'river-release',
      title: 'Reveal river: you timed out and folded, and still owe your share',
      build: (t0) =>
        snap({
          tableId: 9n,
          table: rsTable(t0, { F: 7500n, H: 9750n }),
          hand: rsHand({
            state: HandState.Reveal,
            street: Street.River,
            deadline: at(t0, 86),
            board: boardOf(RS_BOARD, 4),
            sharePhase: 1,
            players: [
              player(0, { contribution: 50n, folded: true, released: true, acted: true }),
              player(1, { contribution: 50n, folded: true, acted: true }),
              player(3, { contribution: 250n, acted: true }),
              player(4, { contribution: 50n, ...rsOffender }),
              player(6, { contribution: 250n, acted: true }),
            ],
          }),
          obligations: [obl(1, ObligationKind.Release)],
          mySeat: 1,
          myHole: cards('Jh Ts'),
          work: { kind: 'streetShares', progress: 0.35 },
          events: rsLog(t0).until('river'),
        }),
    },
  ],
};

// ------------------------------------------------------------------ resilient table: a seat recovered, 6 seats (#25)

const RC = { A: mkAddr('owner:rc-a'), B: mkAddr('owner:rc-b'), C: mkAddr('owner:rc-c'), E: mkAddr('owner:rc-e') };
const RC_P = params({ maxSeats: 6, bigBlind: 50n, smallBlind: 25n, minBuyIn: 2000n, maxBuyIn: 10000n, bond: 500n });
const RC_ID = 251n;
const RC_BOARD = cards('Kc 8d 3s Ah 6c');
const RC_ROSTER = [0, 1, 2, 4, 5];
// PROTOCOL §8.10, §8.11: you (seat 4) folded preflop; seat 5 missed its share of the turn on the
// hand's first deck, its first failure: it is the recovered seat. Every other participant, you
// included, supplies its share of the turn and river from its escrow; seat 2, drawn to reveal last,
// does so in phase B. The hand stays on its deck.
const RC_TURN_MASK = (1n << 15n) | (1n << 17n); // deck indices of the turn and river at n = 5: 2n + 5, 2n + 7 (§6.3)

function rcTable() {
  return table(
    RC_P,
    [
      { owner: RC.A, stack: 4150n },
      { owner: RC.B, stack: 6020n },
      { owner: RC.C, stack: 3380n },
      null,
      { owner: ME, stack: 5000n },
      { owner: RC.E, stack: 2710n, bond: 250n, strikes: 1 },
    ],
    { handId: RC_ID, lastBBSeat: 2, lastSBSeat: 1 },
  );
}

const rcRecovered = { folded: true, penalized: true };
const rcPlayers = () =>
  RC_ROSTER.map((s) => player(s, s === 4 ? { folded: true, released: true, acted: true } : { contribution: 50n, ...(s === 5 ? rcRecovered : {}) }));
const rcHand = (over: Partial<Parameters<typeof hand>[0]>) =>
  hand({ handId: RC_ID, buttonSeat: 0, sbSeat: 1, bbSeat: 2, currentBet: 0n, raiseIncrement: 50n, resilient: true, recoveredSeat: 5, penaltyPool: 250n, players: rcPlayers(), ...over });
const rcLog = (t: number) =>
  eventLog([
    [null, { type: 'HandStarted', handId: RC_ID, time: t, roster: RC_ROSTER, buttonSeat: 0, sbSeat: 1, bbSeat: 2 }],
    [null, { type: 'StateChanged', handId: RC_ID, state: HandState.Bet, street: Street.Preflop, deadline: 0n }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 4, action: Action.Fold, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 5, action: Action.Call, streetTotal: 50n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 0, action: Action.Call, streetTotal: 50n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 1, action: Action.Call, streetTotal: 50n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 2, action: Action.Check, streetTotal: 50n, timedOut: false }],
    [null, { type: 'StateChanged', handId: RC_ID, state: HandState.Bet, street: Street.Flop, deadline: 0n }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 1, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 2, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 5, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'ActionTaken', handId: RC_ID, seat: 0, action: Action.Check, streetTotal: 0n, timedOut: false }],
    [null, { type: 'StateChanged', handId: RC_ID, state: HandState.Reveal, street: Street.Turn, deadline: 0n }],
    [null, { type: 'Designated', handId: RC_ID, seat: 2 }],
    [null, { type: 'OffenderPenalized', handId: RC_ID, seat: 5, penalty: 250n, strikes: 1, folded: true }],
    [null, { type: 'RecoveryStarted', handId: RC_ID, seat: 5, cardMask: RC_TURN_MASK }],
    ['helper', { type: 'RecoverySharesSubmitted', handId: RC_ID, seat: 0, recoveredSeat: 5 }],
    [null, { type: 'RecoverySharesSubmitted', handId: RC_ID, seat: 1, recoveredSeat: 5 }],
    ['phaseB', { type: 'RecoverySharesSubmitted', handId: RC_ID, seat: 4, recoveredSeat: 5 }],
    [null, { type: 'RecoverySharesSubmitted', handId: RC_ID, seat: 2, recoveredSeat: 5 }],
    ['continues', { type: 'StateChanged', handId: RC_ID, state: HandState.Bet, street: Street.Turn, deadline: 0n }],
  ]);

const recovery: Scenario = {
  id: 'recovery',
  title: 'Resilient table: the others open the board cards of a player who left (PROTOCOL §8.11)',
  tableId: 25n,
  frames: [
    {
      id: 'helper',
      title: 'Seat 6 missed the turn: you (folded) supply its shares from the escrow, phase A 3/5',
      build: (t0) =>
        snap({
          tableId: 25n,
          table: rcTable(),
          hand: rcHand({ state: HandState.Reveal, street: Street.Turn, deadline: at(t0, 52), board: boardOf(RC_BOARD, 3), sharePhase: 1, designating: true, designatedSeat: 2, phaseBlock: 1_204_990n }),
          // Phase A: the helpers but the designated one; seats 1 and 2's own turn shares were in before the timeout.
          obligations: [...obls([0, 1], ObligationKind.StreetShares, [0, 1]), ...obls([0, 1, 4], ObligationKind.Recovery, [0])],
          mySeat: 4,
          myHole: cards('Qd 4c'),
          work: { kind: 'recovery', progress: 0.4 },
          events: rcLog(t0).until('helper'),
        }),
    },
    {
      id: 'designated',
      title: 'Phase B: seat 3, drawn to reveal last, adds its shares and the recovered ones',
      build: (t0) =>
        snap({
          tableId: 25n,
          table: rcTable(),
          hand: rcHand({ state: HandState.Reveal, street: Street.Turn, deadline: at(t0, 57), board: boardOf(RC_BOARD, 3), sharePhase: 2, designating: true, designatedSeat: 2, phaseBlock: 1_204_990n }),
          obligations: [obl(2, ObligationKind.StreetShares), obl(2, ObligationKind.Recovery)],
          mySeat: 4,
          myHole: cards('Qd 4c'),
          events: rcLog(t0).until('phaseB'),
        }),
    },
    {
      id: 'continues',
      title: 'The turn opened from the same deck: betting goes on, four players',
      build: (t0) =>
        snap({
          tableId: 25n,
          table: rcTable(),
          hand: rcHand({ state: HandState.Bet, street: Street.Turn, toAct: 1, deadline: at(t0, 40), board: boardOf(RC_BOARD, 4) }),
          obligations: [obl(1, ObligationKind.Action)],
          mySeat: 4,
          myHole: cards('Qd 4c'),
          lastActions: {},
          events: rcLog(t0).until('continues'),
        }),
    },
  ],
};

// ------------------------------------------------------------------ seats: sitting out, leaving (#21)

const SO = { A: mkAddr('owner:so-a'), B: mkAddr('owner:so-b'), C: mkAddr('owner:so-c'), D: mkAddr('owner:so-d'), E: mkAddr('owner:so-e') };
const SO_P = params({ maxSeats: 6, bigBlind: 20n, smallBlind: 10n, minBuyIn: 800n, maxBuyIn: 4000n, bond: 200n });

/** Hand 88: up to its first bet, or to its end (you fold preflop, seats 6 and 2 are all-in). */
function soEvents(time: number, over = false): PokerEvent[] {
  const handId = 88n;
  const state = (s: HandState): PokerEvent => ({ type: 'StateChanged', handId, state: s, street: Street.Preflop, deadline: 0n });
  const acts = (seat: number, action: Action, streetTotal: bigint): PokerEvent => ({ type: 'ActionTaken', handId, seat, action, streetTotal, timedOut: false });
  const open = (deckIndex: number, cardId: number): PokerEvent => ({ type: 'CardRevealed', handId, deckIndex, cardId });
  const out: PokerEvent[] = [
    { type: 'HandStarted', handId, time, roster: [1, 2, 3, 5], buttonSeat: 1, sbSeat: 2, bbSeat: 3 },
    ...[HandState.KeyGen, HandState.Shuffle, HandState.DealHole, HandState.Bet].map(state),
  ];
  if (!over) return out;
  // §6.3 for n = 4: hole cards i and i + 4, the board at 9, 10, 11, 13 and 15.
  const [ac, kd, qh, qd] = cards('Ac Kd Qh Qd') as [number, number, number, number];
  return [
    ...out,
    acts(5, Action.RaiseTo, 60n),
    acts(1, Action.RaiseTo, 2210n),
    acts(2, Action.Fold, 10n),
    acts(3, Action.Fold, 20n),
    acts(5, Action.Call, 2210n),
    state(HandState.Runout),
    ...SO_BOARD.map((c, i) => open([9, 10, 11, 13, 15][i]!, c)),
    ...[open(0, ac), open(4, kd), open(3, qh), open(7, qd)],
    { type: 'PotAwarded', handId, level: 0, amount: 4450n, winners: [5] },
    { type: 'HandEnded', handId, outcome: HandOutcome.Settled },
  ];
}
const SO_BOARD = cards('9s 4c 2h 7d Th');

const sitOut: Scenario = {
  id: 'sitout',
  title: 'Seats: sitting out, waiting for BB, leaving',
  tableId: 21n,
  frames: [
    {
      id: 'in-hand',
      title: 'Hand running; others sit out, wait, leave',
      build: (t0) =>
        snap({
          tableId: 21n,
          table: table(
            SO_P,
            [
              { owner: SO.A, stack: 1450n, status: SeatStatus.SittingOut, established: false, sitOutSince: at(t0, -200) },
              { owner: SO.B, stack: 2210n },
              { owner: ME, stack: 1790n, sitOutNext: true },
              { owner: SO.C, stack: 960n, leaveRequested: true },
              { owner: SO.D, stack: 4000n, established: false },
              { owner: SO.E, stack: 3125n },
            ],
            { handId: 88n, lastBBSeat: 2, lastSBSeat: 1 },
          ),
          hand: hand({
            handId: 88n,
            state: HandState.Bet,
            buttonSeat: 1,
            sbSeat: 2,
            bbSeat: 3,
            toAct: 3,
            currentBet: 20n,
            raiseIncrement: 20n,
            deadline: at(t0, 27),
            players: [
              player(1),
              player(2, { streetAmount: 10n, contribution: 10n }),
              player(3, { streetAmount: 20n, contribution: 20n }),
              player(5, { raiseOpen: true }),
            ],
          }),
          obligations: [obl(5, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('7c 2d'),
          events: soEvents(t0 - 45),
        }),
    },
    {
      id: 'idle-sitting-out',
      title: 'Between hands: your folded cards, you sit out, a seat is evictable soon',
      build: (t0) =>
        snap({
          tableId: 21n,
          table: table(
            SO_P,
            [
              { owner: SO.A, stack: 1450n, status: SeatStatus.SittingOut, established: false, sitOutSince: at(t0, -760) },
              { owner: SO.B, stack: 0n, status: SeatStatus.SittingOut, established: false, sitOutSince: at(t0, -12) },
              { owner: ME, stack: 1780n, status: SeatStatus.SittingOut, established: false, sitOutSince: at(t0, -12) },
              null,
              { owner: SO.D, stack: 4000n, established: false },
              { owner: SO.E, stack: 5365n },
            ],
            { handId: 88n, lastBBSeat: 3, lastSBSeat: 2 },
          ),
          hand: { ...hand({ handId: 88n, players: [] }), state: HandState.Idle, n: 0, pot: 0n },
          mySeat: 2,
          myHole: cards('7c 2d'),
          events: soEvents(t0 - 57, true),
          result: {
            handId: 88n,
            outcome: HandOutcome.Settled,
            board: SO_BOARD,
            awards: [{ level: 0, amount: 4450n, winners: [5] }],
            shown: { 1: cards('Ac Kd'), 5: cards('Qh Qd') },
            mucked: [],
            penalties: [],
          },
        }),
    },
  ],
};

// ------------------------------------------------------------------ action clocks and timeouts (#15)

const TO = { J: mkAddr('owner:to-j'), K: mkAddr('owner:to-k') };
const TO_P = params({ maxSeats: 6, bigBlind: 10n, smallBlind: 5n, minBuyIn: 400n, maxBuyIn: 2000n, bond: 100n });
const toTable = (me: bigint, k: bigint, over: Partial<SeatSpec> = {}) =>
  table(TO_P, [{ owner: TO.J, stack: 1170n }, null, { owner: ME, stack: me }, null, { owner: TO.K, stack: k, ...over }], { handId: 140n, lastBBSeat: 2, lastSBSeat: 0 });
const toHand = (over: Partial<Parameters<typeof hand>[0]>) =>
  hand({ handId: 140n, buttonSeat: 0, sbSeat: 2, bbSeat: 4, currentBet: 30n, raiseIncrement: 20n, players: [], ...over });

function toEvents(t: number, upto: 'raise' | 'call' | 'timeout'): PokerEvent[] {
  const id = 140n;
  const out: PokerEvent[] = [
    { type: 'HandStarted', handId: id, time: t - 40, roster: [0, 2, 4], buttonSeat: 0, sbSeat: 2, bbSeat: 4 },
    { type: 'StateChanged', handId: id, state: HandState.KeyGen, street: Street.Preflop, deadline: 0n },
    { type: 'StateChanged', handId: id, state: HandState.Shuffle, street: Street.Preflop, deadline: 0n },
    { type: 'StateChanged', handId: id, state: HandState.DealHole, street: Street.Preflop, deadline: 0n },
    { type: 'StateChanged', handId: id, state: HandState.Bet, street: Street.Preflop, deadline: 0n },
    { type: 'ActionTaken', handId: id, seat: 0, action: Action.RaiseTo, streetTotal: 30n, timedOut: false },
  ];
  if (upto === 'raise') return out;
  out.push({ type: 'ActionTaken', handId: id, seat: 2, action: Action.Call, streetTotal: 30n, timedOut: false });
  if (upto === 'call') return out;
  out.push({ type: 'ActionTaken', handId: id, seat: 4, action: Action.Fold, streetTotal: 10n, timedOut: true });
  out.push({ type: 'StateChanged', handId: id, state: HandState.Reveal, street: Street.Flop, deadline: 0n });
  return out;
}

const timeouts: Scenario = {
  id: 'timeouts',
  title: 'Action clocks and timeout()',
  tableId: 15n,
  frames: [
    {
      id: 'my-clock',
      title: 'Your clock at 7 s (auto-fold at 0)',
      advanceOnAct: true,
      build: (t0) =>
        snap({
          tableId: 15n,
          table: toTable(895n, 990n),
          hand: toHand({
            state: HandState.Bet,
            toAct: 1,
            deadline: at(t0, 7),
            players: [
              player(0, { streetAmount: 30n, contribution: 30n, level: 30n, acted: true }),
              player(2, { streetAmount: 5n, contribution: 5n, raiseOpen: true }),
              player(4, { streetAmount: 10n, contribution: 10n }),
            ],
          }),
          obligations: [obl(2, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Js Jc'),
          lastActions: { 0: act(Action.RaiseTo, 30n) },
          events: toEvents(t0, 'raise'),
        }),
    },
    {
      id: 'opp-clock',
      title: 'Big blind clock at 4 s',
      build: (t0) =>
        snap({
          tableId: 15n,
          table: toTable(870n, 990n),
          hand: toHand({
            state: HandState.Bet,
            toAct: 2,
            deadline: at(t0, 4),
            players: [
              player(0, { streetAmount: 30n, contribution: 30n, level: 30n, acted: true }),
              player(2, { streetAmount: 30n, contribution: 30n, level: 30n, acted: true }),
              player(4, { streetAmount: 10n, contribution: 10n, raiseOpen: true }),
            ],
          }),
          obligations: [obl(4, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Js Jc'),
          lastActions: { 0: act(Action.RaiseTo, 30n), 2: act(Action.Call, 30n) },
          events: toEvents(t0, 'call'),
        }),
    },
    {
      id: 'deadline-passed',
      title: 'Deadline passed: this client calls timeout()',
      build: (t0) =>
        snap({
          tableId: 15n,
          table: toTable(870n, 990n),
          hand: toHand({
            state: HandState.Bet,
            toAct: 2,
            deadline: at(t0, -3),
            players: [
              player(0, { streetAmount: 30n, contribution: 30n, level: 30n, acted: true }),
              player(2, { streetAmount: 30n, contribution: 30n, level: 30n, acted: true }),
              player(4, { streetAmount: 10n, contribution: 10n, raiseOpen: true }),
            ],
          }),
          obligations: [obl(4, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Js Jc'),
          lastActions: { 0: act(Action.RaiseTo, 30n), 2: act(Action.Call, 30n) },
          pending: { label: 'timeout', since: t0 },
          events: toEvents(t0, 'call'),
        }),
    },
    {
      id: 'auto-folded',
      title: 'Timed out: auto-fold, sits out next hand (B9)',
      build: (t0) =>
        snap({
          tableId: 15n,
          table: toTable(870n, 990n, { sitOutNext: true }),
          hand: toHand({
            state: HandState.Reveal,
            street: Street.Flop,
            currentBet: 0n,
            deadline: at(t0, 58),
            players: [player(0, { contribution: 30n }), player(2, { contribution: 30n }), player(4, { contribution: 10n, folded: true })],
          }),
          obligations: [obl(0, ObligationKind.StreetShares), obl(2, ObligationKind.StreetShares, true), obl(4, ObligationKind.Release)],
          mySeat: 2,
          myHole: cards('Js Jc'),
          lastActions: { 4: act(Action.Fold, 10n, true) },
          events: toEvents(t0, 'timeout'),
        }),
    },
  ],
};

// ------------------------------------------------------------------ 9-max, watching, dead small blind (#31)

const NM = Array.from({ length: 9 }, (_, i) => mkAddr(`owner:9max-${i}`));
const NM_P = params({ maxSeats: 9, bigBlind: 50n, smallBlind: 25n, minBuyIn: 2000n, maxBuyIn: 10000n, bond: 500n });
const NM_STACKS = [6400n, 2875n, 10450n, 0n, 5000n, 0n, 7210n, 3990n, 4625n];

const nineMax: Scenario = {
  id: 'ninemax',
  title: '9-max: watching, dead small blind (P4)',
  tableId: 31n,
  frames: [
    {
      id: 'watching',
      title: 'Preflop, no small blind posted; you watch',
      build: (t0) =>
        snap({
          tableId: 31n,
          table: table(
            NM_P,
            NM.map((owner, i) => (i === 3 || i === 5 ? null : { owner, stack: NM_STACKS[i]! - (i === 6 ? 50n : i === 7 || i === 0 ? 150n : 0n) })),
            { handId: 412n, lastBBSeat: 5, lastSBSeat: 4 },
          ),
          hand: hand({
            handId: 412n,
            state: HandState.Bet,
            buttonSeat: 4,
            sbSeat: NONE,
            bbSeat: 6,
            toAct: 1,
            currentBet: 150n,
            raiseIncrement: 100n,
            deadline: at(t0, 36),
            players: [
              player(0, { streetAmount: 150n, contribution: 150n, level: 150n, acted: true }),
              player(1, { raiseOpen: true }),
              player(2),
              player(4),
              player(6, { streetAmount: 50n, contribution: 50n }),
              player(7, { streetAmount: 150n, contribution: 150n, level: 150n, acted: true }),
              player(8, { folded: true, acted: true }),
            ],
          }),
          obligations: [obl(1, ObligationKind.Action)],
          mySeat: null,
          lastActions: { 7: act(Action.RaiseTo, 150n), 8: act(Action.Fold, 0n), 0: act(Action.Call, 150n) },
          events: [
            { type: 'HandStarted', handId: 412n, time: t0 - 50, roster: [0, 1, 2, 4, 6, 7, 8], buttonSeat: 4, sbSeat: NONE, bbSeat: 6 },
            { type: 'StateChanged', handId: 412n, state: HandState.KeyGen, street: Street.Preflop, deadline: 0n },
            { type: 'StateChanged', handId: 412n, state: HandState.Shuffle, street: Street.Preflop, deadline: 0n },
            { type: 'StateChanged', handId: 412n, state: HandState.DealHole, street: Street.Preflop, deadline: 0n },
            { type: 'StateChanged', handId: 412n, state: HandState.Bet, street: Street.Preflop, deadline: 0n },
            { type: 'ActionTaken', handId: 412n, seat: 7, action: Action.RaiseTo, streetTotal: 150n, timedOut: false },
            { type: 'ActionTaken', handId: 412n, seat: 8, action: Action.Fold, streetTotal: 0n, timedOut: false },
            { type: 'ActionTaken', handId: 412n, seat: 0, action: Action.Call, streetTotal: 150n, timedOut: false },
          ],
        }),
    },
  ],
};

// ------------------------------------------------------------------ pre-actions (#18)

// Three-handed flop with the account on the button, last to act: it waits while the others bet and
// raise, so the pre-action boxes show (CLIENT §4); frame 2 is its turn after a raise.
const PRE = { J: mkAddr('owner:pre-j'), K: mkAddr('owner:pre-k') };
const PRE_P = params({ maxSeats: 6, bigBlind: 10n, smallBlind: 5n, minBuyIn: 400n, maxBuyIn: 2000n, bond: 100n });
const PRE_ID = 77n;
const PRE_BOARD = cards('Jh 8c 3d');
const preTable = (j: bigint, me: bigint, k: bigint) =>
  table(PRE_P, [{ owner: PRE.J, stack: j }, null, { owner: ME, stack: me }, null, { owner: PRE.K, stack: k }], { handId: PRE_ID, lastBBSeat: 0, lastSBSeat: 4 });
const preHand = (over: Partial<Parameters<typeof hand>[0]> & { players: HandPlayerView[] }) =>
  hand({ handId: PRE_ID, buttonSeat: 2, sbSeat: 4, bbSeat: 0, state: HandState.Bet, street: Street.Flop, currentBet: 0n, raiseIncrement: 10n, board: PRE_BOARD, ...over });

function preEvents(t: number, upto: 'flop' | 'bet' | 'raise' | 'call'): PokerEvent[] {
  const id = PRE_ID;
  const sc = (state: HandState, street: Street = Street.Preflop): PokerEvent => ({ type: 'StateChanged', handId: id, state, street, deadline: 0n });
  const a = (seat: number, action: Action, streetTotal: bigint): PokerEvent => ({ type: 'ActionTaken', handId: id, seat, action, streetTotal, timedOut: false });
  const out: PokerEvent[] = [
    { type: 'HandStarted', handId: id, time: t - 60, roster: [0, 2, 4], buttonSeat: 2, sbSeat: 4, bbSeat: 0 },
    sc(HandState.KeyGen),
    sc(HandState.Shuffle),
    sc(HandState.DealHole),
    sc(HandState.Bet),
    a(2, Action.RaiseTo, 30n),
    a(4, Action.Call, 30n),
    a(0, Action.Call, 30n),
    sc(HandState.Reveal, Street.Flop),
    { type: 'CardRevealed', handId: id, deckIndex: 6, cardId: PRE_BOARD[0]! },
    { type: 'CardRevealed', handId: id, deckIndex: 7, cardId: PRE_BOARD[1]! },
    { type: 'CardRevealed', handId: id, deckIndex: 8, cardId: PRE_BOARD[2]! },
    sc(HandState.Bet, Street.Flop),
  ];
  if (upto === 'flop') return out;
  out.push(a(4, Action.RaiseTo, 40n));
  if (upto === 'bet') return out;
  out.push(a(0, Action.RaiseTo, 120n));
  if (upto === 'raise') return out;
  out.push(a(2, Action.Call, 120n));
  return out;
}

const preActions: Scenario = {
  id: 'preact',
  title: 'Pre-actions while waiting',
  tableId: 18n,
  frames: [
    {
      id: 'flop-wait',
      title: 'Flop: small blind to act, checking is free for you',
      build: (t0) =>
        snap({
          tableId: 18n,
          table: preTable(970n, 970n, 970n),
          hand: preHand({
            toAct: 2,
            deadline: at(t0, 33),
            players: [player(0, { contribution: 30n }), player(2, { contribution: 30n }), player(4, { contribution: 30n, raiseOpen: true })],
          }),
          obligations: [obl(4, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Jc Td'),
          events: preEvents(t0, 'flop'),
        }),
    },
    {
      id: 'flop-bet-wait',
      title: 'Flop: small blind bet, big blind to act, you face the bet',
      build: (t0) =>
        snap({
          tableId: 18n,
          table: preTable(970n, 970n, 930n),
          hand: preHand({
            toAct: 0,
            currentBet: 40n,
            raiseIncrement: 40n,
            deadline: at(t0, 28),
            players: [
              player(0, { contribution: 30n, raiseOpen: true }),
              player(2, { contribution: 30n }),
              player(4, { contribution: 70n, streetAmount: 40n, level: 40n, acted: true }),
            ],
          }),
          obligations: [obl(0, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Jc Td'),
          lastActions: { 4: act(Action.RaiseTo, 40n) },
          events: preEvents(t0, 'bet'),
        }),
    },
    {
      id: 'flop-raise-me',
      title: 'Flop: big blind raised, your turn',
      advanceOnAct: true,
      build: (t0) =>
        snap({
          tableId: 18n,
          table: preTable(850n, 970n, 930n),
          hand: preHand({
            toAct: 1,
            currentBet: 120n,
            raiseIncrement: 80n,
            deadline: at(t0, 40),
            players: [
              player(0, { contribution: 150n, streetAmount: 120n, level: 120n, acted: true }),
              player(2, { contribution: 30n, raiseOpen: true }),
              player(4, { contribution: 70n, streetAmount: 40n, level: 40n, acted: true }),
            ],
          }),
          obligations: [obl(2, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Jc Td'),
          lastActions: { 4: act(Action.RaiseTo, 40n), 0: act(Action.RaiseTo, 120n) },
          events: preEvents(t0, 'raise'),
        }),
    },
    {
      id: 'flop-called',
      title: 'Flop: you called, small blind to act (no pre-actions: no turn due)',
      build: (t0) =>
        snap({
          tableId: 18n,
          table: preTable(850n, 850n, 930n),
          hand: preHand({
            toAct: 2,
            currentBet: 120n,
            raiseIncrement: 80n,
            deadline: at(t0, 40),
            players: [
              player(0, { contribution: 150n, streetAmount: 120n, level: 120n, acted: true }),
              player(2, { contribution: 150n, streetAmount: 120n, level: 120n, acted: true }),
              player(4, { contribution: 70n, streetAmount: 40n, level: 40n, acted: true, raiseOpen: true }),
            ],
          }),
          obligations: [obl(4, ObligationKind.Action)],
          mySeat: 2,
          myHole: cards('Jc Td'),
          lastActions: { 4: act(Action.RaiseTo, 40n), 0: act(Action.RaiseTo, 120n), 2: act(Action.Call, 120n) },
          events: preEvents(t0, 'call'),
        }),
    },
  ],
};

export const SCENARIOS: readonly Scenario[] = [heads, sidePots, allIn, protocol, redeal, recovery, timeouts, sitOut, nineMax, preActions];

export const scenarioForTable = (tableId: bigint): Scenario | undefined => SCENARIOS.find((s) => s.tableId === tableId);
