// SPDX-License-Identifier: UNLICENSED
import { describe, expect, it } from 'vitest';
import type { PokerEvent } from '../../model/events';
import type { HandResult, TableSnapshot } from '../../model/snapshot';
import { Action, HandOutcome, HandState, NONE, Street } from '../../model/types';
import { boardOf, hand, idleHand, params, player, snap, table } from '../../mock/build';
import { HURRY_AT, MAX_ACTION_CUES, TableSoundTracker } from './soundCues';

const P = params();
const T = table(P, [null, null]);
const BOARD = [5, 18, 31, 44, 7];
const ME = 0;
const OPP = 1;

function bet(over: { handId?: bigint; toAct?: number; street?: Street; board?: number[]; deadline?: bigint; currentBet?: bigint; allIn?: number[] } = {}) {
  return hand({
    handId: over.handId ?? 1n,
    state: HandState.Bet,
    street: over.street ?? Street.Preflop,
    toAct: over.toAct ?? NONE,
    deadline: over.deadline ?? 1000n,
    currentBet: over.currentBet ?? 10n,
    board: over.board ?? [0, 0, 0, 0, 0],
    players: [player(ME, { allIn: over.allIn?.includes(ME) }), player(OPP, { allIn: over.allIn?.includes(OPP) })],
  });
}

const act = (seat: number, action: Action, handId = 1n): PokerEvent => ({ type: 'ActionTaken', handId, seat, action, streetTotal: 10n, timedOut: false });

function at(h: TableSnapshot['hand'], over: Partial<TableSnapshot> = {}): TableSnapshot {
  return { ...snap({ tableId: 7n, table: T, hand: h, mySeat: ME }), ...over };
}

const result = (handId: bigint, winners: number[], mySeat?: number | null): HandResult => ({
  handId,
  outcome: HandOutcome.Settled,
  board: BOARD,
  awards: [{ level: 0, amount: 100n, winners }],
  shown: {},
  mucked: [],
  penalties: [],
  ...(mySeat !== undefined ? { mySeat } : {}),
});

/** Feeds the snapshots in order and returns the cues of the last one. */
function cues(...snaps: TableSnapshot[]) {
  const tr = new TableSoundTracker();
  let out: string[] = [];
  for (const s of snaps) out = tr.update(s);
  return out;
}

describe('table sounds', () => {
  it('the first snapshot of a table is only a baseline', () => {
    const s = at(bet({ toAct: 0 }), { events: [act(OPP, Action.Call)], result: result(0n, [ME]) });
    expect(cues(s)).toEqual([]);
    // another table on screen: a new baseline
    expect(cues(at(bet()), { ...s, tableId: 8n })).toEqual([]);
  });

  it('deal when hole cards go out, once per hand', () => {
    const shuffle = at(hand({ state: HandState.Shuffle, players: [player(ME), player(OPP)] }));
    const deal = at(hand({ state: HandState.DealHole, players: [player(ME), player(OPP)] }));
    expect(cues(shuffle, deal)).toEqual(['deal']);
    expect(cues(deal, at(bet()))).toEqual([]);
    // the deal state was missed between two polls
    expect(cues(shuffle, at(bet()))).toEqual(['deal']);
    // the previous hand stays on screen, then the next hand shows up already dealt
    expect(cues(at(idleHand(1n), { result: result(1n, [OPP]) }), at(bet({ handId: 2n })))).toEqual(['deal']);
  });

  it('each new betting action has its sound', () => {
    const base = at(bet());
    expect(cues(base, at(bet(), { events: [act(OPP, Action.Call)] }))).toEqual(['call']);
    expect(cues(base, at(bet(), { events: [act(OPP, Action.RaiseTo)] }))).toEqual(['raise']);
    expect(cues(base, at(bet(), { events: [act(OPP, Action.Check)] }))).toEqual(['check']);
    expect(cues(base, at(bet(), { events: [act(OPP, Action.Fold)] }))).toEqual(['fold']);
    expect(cues(base, at(bet({ allIn: [OPP] }), { events: [act(OPP, Action.RaiseTo)] }))).toEqual(['allIn']);
    expect(cues(base, at(bet({ allIn: [OPP] }), { events: [act(OPP, Action.Call)] }))).toEqual(['allIn']);
    // only actions not seen before, and only of the hand on screen
    const one = at(bet(), { events: [act(OPP, Action.Call)] });
    expect(cues(one, at(bet(), { events: [act(OPP, Action.Call), act(ME, Action.Check)] }))).toEqual(['check']);
    expect(cues(base, at(bet(), { events: [act(OPP, Action.Call, 0n)] }))).toEqual([]);
  });

  it('a burst of actions is capped to the latest ones', () => {
    const many = [act(OPP, Action.RaiseTo), act(ME, Action.RaiseTo), act(OPP, Action.RaiseTo), act(ME, Action.Call), act(OPP, Action.Fold)];
    const out = cues(at(bet()), at(bet(), { events: many }));
    expect(out).toHaveLength(MAX_ACTION_CUES);
    expect(out).toEqual(['raise', 'call', 'fold']);
  });

  it('one card sound per board card turned up', () => {
    expect(cues(at(bet()), at(bet({ street: Street.Flop, board: boardOf(BOARD, 3) })))).toEqual(['card', 'card', 'card']);
    expect(cues(at(bet({ board: boardOf(BOARD, 3) })), at(bet({ board: boardOf(BOARD, 4) })))).toEqual(['card']);
    // a new hand clears the board: no sound
    expect(cues(at(bet({ board: boardOf(BOARD, 5) })), at(bet({ handId: 2n })))).toEqual(['deal']);
  });

  it("the viewer's turn chimes once per decision", () => {
    expect(cues(at(bet({ toAct: OPP })), at(bet({ toAct: ME })))).toEqual(['turn']);
    expect(cues(at(bet({ toAct: ME })), at(bet({ toAct: ME })))).toEqual([]);
    // the opponent re-raised: a new decision
    expect(cues(at(bet({ toAct: ME, currentBet: 10n })), at(bet({ toAct: ME, currentBet: 40n })))).toEqual(['turn']);
    // a spectator never hears it
    expect(cues(at(bet({ toAct: OPP }), { mySeat: null }), at(bet({ toAct: ME }), { mySeat: null }))).toEqual([]);
  });

  it('sounds come in the order they happened', () => {
    const prev = at(bet({ toAct: OPP }));
    const cur = at(bet({ toAct: ME, street: Street.Flop, board: boardOf(BOARD, 3) }), { events: [act(OPP, Action.Call)] });
    expect(cues(prev, cur)).toEqual(['call', 'card', 'card', 'card', 'turn']);
  });

  it('the result: a win for the viewer, chips for anyone else, nothing twice', () => {
    const idle = at(idleHand(1n));
    expect(cues(idle, at(idleHand(1n), { result: result(1n, [ME]) }))).toEqual(['win']);
    expect(cues(idle, at(idleHand(1n), { result: result(1n, [OPP]) }))).toEqual(['pot']);
    expect(cues(idle, at(idleHand(1n), { result: result(1n, [ME, OPP]) }))).toEqual(['win']);
    // the seat in that hand decides, not the current one
    expect(cues(idle, at(idleHand(1n), { result: result(1n, [ME], null) }))).toEqual(['pot']);
    // an unwinnable pot goes to the treasury (no winners); a cancelled hand awards nothing
    expect(cues(idle, at(idleHand(1n), { result: result(1n, []) }))).toEqual([]);
    // hidden and shown again
    const tr = new TableSoundTracker();
    tr.update(idle);
    expect(tr.update(at(idleHand(1n), { result: result(1n, [ME]) }))).toEqual(['win']);
    expect(tr.update(at(idleHand(1n)))).toEqual([]);
    expect(tr.update(at(idleHand(1n), { result: result(1n, [ME]) }))).toEqual([]);
  });

  it('the deadline warning: once per decision, only for the viewer and not while acting', () => {
    const tr = new TableSoundTracker();
    tr.update(at(bet({ toAct: ME, deadline: 100n })));
    expect(tr.hurry(100 - HURRY_AT - 1)).toEqual([]);
    expect(tr.hurry(100 - HURRY_AT)).toEqual(['hurry']);
    expect(tr.hurry(95)).toEqual([]);
    expect(tr.hurry(101)).toEqual([]);
    // next decision
    tr.update(at(bet({ toAct: ME, deadline: 200n, currentBet: 40n })));
    expect(tr.hurry(150)).toEqual([]);
    expect(tr.hurry(195)).toEqual(['hurry']);
    // the viewer's action is on its way
    tr.update(at(bet({ toAct: ME, deadline: 300n, currentBet: 80n }), { pending: { label: 'act', since: 0 } }));
    expect(tr.hurry(295)).toEqual([]);
    // the opponent's turn
    tr.update(at(bet({ toAct: OPP, deadline: 400n })));
    expect(tr.hurry(395)).toEqual([]);
    // deadline already past: the timeout is someone else's business now
    tr.update(at(bet({ toAct: ME, deadline: 500n, currentBet: 160n })));
    expect(tr.hurry(501)).toEqual([]);
  });
});
