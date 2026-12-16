// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { huEvents } from '../mock/scenarios';
import { HandOutcome, HandState, NONE, ObligationKind, RedealStep, Street, TableMode } from './types';
import { buildHistory, clockwiseFrom, deckSlot, netResult, penaltyShares, type PokerEvent } from './events';
import { protocolStatus } from './status';
import { defaultForm, dynamicBondMin, toParams, validateForm } from './tableParams';
import { hand, obl, obls, player } from '../mock/build';
import { cards } from './cards';

describe('deck layout (PROTOCOL §6.3)', () => {
  it('heads-up: holes 0..3, burn 4, flop 5..7, burn 8, turn 9, burn 10, river 11', () => {
    expect(deckSlot(2, 0)).toEqual({ kind: 'hole', rosterIndex: 0 });
    expect(deckSlot(2, 3)).toEqual({ kind: 'hole', rosterIndex: 1 });
    expect(deckSlot(2, 4)).toEqual({ kind: 'burn' });
    expect([5, 6, 7, 9, 11].map((i) => deckSlot(2, i))).toEqual([0, 1, 2, 3, 4].map((position) => ({ kind: 'board', position })));
    expect(deckSlot(2, 8)).toEqual({ kind: 'burn' });
    expect(deckSlot(2, 12)).toEqual({ kind: 'burn' });
  });
  it('6 players: flop at 13..15, river at 19', () => {
    expect(deckSlot(6, 11)).toEqual({ kind: 'hole', rosterIndex: 5 });
    expect(deckSlot(6, 13)).toEqual({ kind: 'board', position: 0 });
    expect(deckSlot(6, 19)).toEqual({ kind: 'board', position: 4 });
  });
});

describe('hand history from events', () => {
  it('rebuilds the scripted heads-up hand', () => {
    const [rec] = buildHistory(7n, huEvents(1_800_000_000).all, { sb: 5n, bb: 10n });
    expect(rec).toBeDefined();
    expect(rec!.handId).toBe(12n);
    expect(rec!.board).toEqual(cards('Qh 9c 4s 2d Ad'));
    expect(rec!.shown).toEqual({ 0: cards('Ah Qc'), 1: cards('Kd 9d') });
    expect(rec!.streets.map((s) => s.length)).toEqual([2, 3, 2, 3]);
    expect(rec!.contributions).toEqual({ 0: 160n, 1: 160n });
    expect(netResult(rec!, 0)).toBe(160n);
    expect(netResult(rec!, 1)).toBe(-160n);
    expect(rec!.outcome).toBe(HandOutcome.Settled);
  });

  it('a cancelled hand returns the blinds; only the penalty and its share count (PROTOCOL §10.4)', () => {
    const ev: PokerEvent[] = [
      { type: 'HandStarted', handId: 3n, time: 0, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 },
      { type: 'OffenderPenalized', handId: 3n, seat: 1, penalty: 10n, strikes: 1, folded: false },
      { type: 'PenaltiesShared', handId: 3n, amount: 10n, seats: [0] },
      { type: 'HandEnded', handId: 3n, outcome: HandOutcome.CancelledPreDeal },
    ];
    const [rec] = buildHistory(1n, ev, { sb: 5n, bb: 10n });
    expect(rec!.shares).toEqual({ 0: 10n });
    expect(netResult(rec!, 0)).toBe(10n);
    expect(netResult(rec!, 1)).toBe(-10n);
  });

  it('C2: penalty shares are equal, odd chips one each to the first listed seats', () => {
    expect(penaltyShares(11n, [1, 0])).toEqual([
      { seat: 1, amount: 6n },
      { seat: 0, amount: 5n },
    ]);
    expect(penaltyShares(10n, [4, 5, 3])).toEqual([
      { seat: 4, amount: 4n },
      { seat: 5, amount: 3n },
      { seat: 3, amount: 3n },
    ]);
    expect(penaltyShares(30n, [])).toEqual([]);
  });

  it('C4: penalties nobody can receive go back to their payers: no share, net 0', () => {
    const ev: PokerEvent[] = [
      { type: 'HandStarted', handId: 4n, time: 0, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 },
      { type: 'OffenderPenalized', handId: 4n, seat: 0, penalty: 10n, strikes: 1, folded: false },
      { type: 'OffenderPenalized', handId: 4n, seat: 1, penalty: 10n, strikes: 1, folded: false },
      { type: 'PenaltiesReturned', handId: 4n, amount: 20n, seats: [0, 1] },
      { type: 'HandEnded', handId: 4n, outcome: HandOutcome.CancelledPreDeal },
    ];
    const [rec] = buildHistory(1n, ev, { sb: 5n, bb: 10n });
    expect(rec!.shares).toEqual({});
    expect(rec!.penaltiesReturned).toBe(20n);
    expect(netResult(rec!, 0)).toBe(0n);
    expect(netResult(rec!, 1)).toBe(0n);
    // The table history does not fetch PenaltiesReturned: the rule gives the same record.
    const [ruled] = buildHistory(1n, ev.filter((e) => e.type !== 'PenaltiesReturned'), { sb: 5n, bb: 10n });
    expect(ruled!.penaltiesReturned).toBe(20n);
    expect(netResult(ruled!, 1)).toBe(0n);
  });

  it('a poster posts the big blind live and the small blind dead (PROTOCOL §5 rule 5a)', () => {
    const started: PokerEvent = { type: 'HandStarted', handId: 2n, time: 0, roster: [1, 3, 4, 5], buttonSeat: 3, sbSeat: 5, bbSeat: 1, posters: [4] };
    const settled: PokerEvent[] = [
      started,
      { type: 'PotAwarded', handId: 2n, level: 0, amount: 35n, winners: [1] },
      { type: 'HandEnded', handId: 2n, outcome: HandOutcome.Settled },
    ];
    const [rec] = buildHistory(1n, settled, { sb: 5n, bb: 10n });
    expect(rec!.blinds).toEqual([
      { seat: 5, kind: 'sb', amount: 5n },
      { seat: 1, kind: 'bb', amount: 10n },
      { seat: 4, kind: 'post', amount: 10n, dead: 5n },
    ]);
    expect(netResult(rec!, 4)).toBe(-15n);
    expect(netResult(rec!, 1)).toBe(35n - 10n);
    // A cancelled hand returns both of the poster's blinds (§8.1).
    const [cancelled] = buildHistory(1n, [started, { type: 'HandEnded', handId: 2n, outcome: HandOutcome.CancelledPreDeal }], { sb: 5n, bb: 10n });
    expect(netResult(cancelled!, 4)).toBe(0n);
  });

  it('T2: odd chips go to winners clockwise after the button', () => {
    const ev: PokerEvent[] = [
      { type: 'HandStarted', handId: 1n, time: 0, roster: [1, 4, 7], buttonSeat: 4, sbSeat: 7, bbSeat: 1 },
      { type: 'PotAwarded', handId: 1n, level: 0, amount: 31n, winners: [1, 4] },
      { type: 'HandEnded', handId: 1n, outcome: HandOutcome.Settled },
    ];
    const [rec] = buildHistory(1n, ev, { sb: 5n, bb: 10n });
    // clockwise after button 4: 7, 1, 4 → seat 1 gets the odd chip
    expect(rec!.won).toEqual({ 1: 16n, 4: 15n });
    expect(clockwiseFrom([1, 4, 7], 4)).toEqual([7, 1, 4]);
  });
});

describe('protocol status (CLIENT §4 indicators)', () => {
  const players = [player(0), player(1)];
  it('shuffling k/n names the shuffler and flags this device', () => {
    const h = hand({ state: HandState.Shuffle, shuffleRound: 0, players });
    expect(protocolStatus({ hand: h, obligations: [obl(0, ObligationKind.ShuffleRound)], mySeat: 0, work: null })).toMatchObject({
      phase: 'shuffle',
      step: 1,
      of: 2,
      seat: 0,
      mine: true,
    });
    const h2 = { ...h, shuffleRound: 1 };
    expect(protocolStatus({ hand: h2, obligations: [], mySeat: 0, work: null })).toMatchObject({ step: 2, of: 2, seat: 1, mine: false });
  });
  it('dealing counts fulfilled hole-share obligations', () => {
    const h = hand({ state: HandState.DealHole, players });
    expect(protocolStatus({ hand: h, obligations: obls([0, 1], ObligationKind.HoleShares, [1]), mySeat: 0, work: null })).toMatchObject({
      phase: 'deal',
      step: 1,
      of: 2,
      mine: true,
    });
  });
  it('a new deck (PROTOCOL §9): every holder prepares its cards, shuffles in turn and checks', () => {
    // Seat 0 folded before the failure and holds the new deck; seat 3 failed.
    const ps = [player(0, { folded: true }), player(1), player(2), player(3, { folded: true, holder: false, penalized: true })];
    const pr = hand({ state: HandState.Redeal, street: Street.Turn, deckGen: 1, redealStep: RedealStep.Reencrypt, players: ps });
    const reenc = obls([0, 1, 2], ObligationKind.Reencrypt, [1]);
    expect(protocolStatus({ hand: pr, obligations: reenc, mySeat: 0, work: null })).toMatchObject({ phase: 'redealPrepare', step: 1, of: 3, mine: true });
    expect(protocolStatus({ hand: pr, obligations: reenc, mySeat: 1, work: null })).toMatchObject({ phase: 'redealPrepare', mine: false });
    // Three holders (0, 1, 2), the folded seat 0 too: round 2 is seat 2's.
    const sh = hand({ state: HandState.Redeal, street: Street.Turn, deckGen: 1, redealStep: RedealStep.Shuffle, redealRound: 2, players: ps });
    expect(protocolStatus({ hand: sh, obligations: [obl(2, ObligationKind.RedealShuffle)], mySeat: 2, work: null })).toMatchObject({ phase: 'redeal', step: 3, of: 3, seat: 2, mine: true });
    expect(protocolStatus({ hand: sh, obligations: [obl(2, ObligationKind.RedealShuffle)], mySeat: 0, work: null })).toMatchObject({ phase: 'redeal', seat: 2, mine: false });
    const ck = hand({ state: HandState.Redeal, street: Street.Turn, deckGen: 1, redealStep: RedealStep.Open, passStart: 0, passEnd: 2, players: ps });
    const owed = [obl(0, ObligationKind.Open), obl(1, ObligationKind.Open, true), obl(2, ObligationKind.Open)];
    expect(protocolStatus({ hand: ck, obligations: owed, mySeat: 0, work: null })).toMatchObject({ phase: 'redealCheck', step: 1, of: 3, mine: true });
    expect(protocolStatus({ hand: ck, obligations: owed, mySeat: 1, work: null }).mine).toBe(false);
  });
  it('the designated contender of a community card (§6.11), once drawn', () => {
    const h = hand({ state: HandState.Reveal, street: Street.Turn, sharePhase: 1, designating: true, designatedSeat: 2, players: [player(0), player(1), player(2)] });
    expect(protocolStatus({ hand: h, obligations: obls([0, 1], ObligationKind.StreetShares), mySeat: 0, work: null })).toMatchObject({ phase: 'reveal', designated: 2 });
    const before = hand({ state: HandState.Reveal, street: Street.Turn, sharePhase: 1, designating: true, players: [player(0), player(1), player(2)] });
    expect(protocolStatus({ hand: before, obligations: [], mySeat: 0, work: null }).designated).toBeNull();
    const two = hand({ state: HandState.Reveal, street: Street.Turn, sharePhase: 1, players: [player(0), player(1)] });
    expect(protocolStatus({ hand: two, obligations: [], mySeat: 0, work: null }).designated).toBeNull();
  });
  it('runout steps (§6.7) and betting', () => {
    const r = hand({ state: HandState.Runout, runoutStep: 2, players });
    expect(protocolStatus({ hand: r, obligations: [], mySeat: 0, work: null }).phase).toBe('runoutHands');
    const b = hand({ state: HandState.Bet, toAct: 1, players });
    expect(protocolStatus({ hand: b, obligations: [], mySeat: 0, work: null })).toMatchObject({ phase: 'betting', seat: 1, mine: false });
    const none = hand({ state: HandState.Bet, toAct: NONE, players });
    expect(protocolStatus({ hand: none, obligations: [], mySeat: 0, work: null }).seat).toBeNull();
  });
});

describe('table parameters (PROTOCOL §4.1, §4.4)', () => {
  it('defaults are valid and follow the protocol defaults', () => {
    const f = defaultForm(20n, 6);
    expect(validateForm(f)).toEqual({});
    const p = toParams(f);
    expect(p.bond).toBe(200n);
    expect(p.penalties).toEqual({ pre: 20n, deal: 40n, mid: 100n });
    expect(p.timeouts).toEqual({ keyGen: 60, shuffleRound: 120, dealHole: 60, action: 45, reveal: 60 });
    expect(p.maxSitOutTime).toBe(900);
  });
  it('rejects bad blinds, buy-in order, timeouts out of range and penalty order', () => {
    const f = defaultForm(20n, 6);
    expect(validateForm({ ...f, smallBlind: 30n })).toHaveProperty('blinds');
    expect(validateForm({ ...f, minBuyIn: 10n })).toHaveProperty('buyIn');
    expect(validateForm({ ...f, minBuyIn: 5000n })).toHaveProperty('buyIn');
    expect(validateForm({ ...f, maxBuyIn: 1n << 96n })).toHaveProperty('maxBuyIn');
    expect(validateForm({ ...f, timeouts: { ...f.timeouts, action: 10 } })).toHaveProperty(['timeout.action']);
    expect(validateForm({ ...f, timeouts: { ...f.timeouts, shuffleRound: 601 } })).toHaveProperty(['timeout.shuffleRound']);
    expect(validateForm({ ...f, penalties: { pre: 50n, deal: 40n, mid: 100n } })).toHaveProperty('penalties');
    expect(validateForm({ ...f, penalties: { pre: 0n, deal: 40n, mid: 100n } })).toHaveProperty('penalties');
    expect(validateForm({ ...f, maxSeats: 10 })).toHaveProperty('seats');
  });
  it('dynamic penalties: 0, 50, 75 or 100, resilient tables of three or more seats, a bond of a quarter of the maximum buy-in (§4.1)', () => {
    const f = defaultForm(20n, 6); // maxBuyIn 4000: the bond must be at least 1000
    expect(dynamicBondMin(f.maxBuyIn)).toBe(1000n);
    expect(dynamicBondMin(4001n)).toBe(1001n);
    expect(toParams(f).dynamicPenalty).toBe(0);
    for (const a of [50, 75, 100]) {
      expect(validateForm({ ...f, dynamicPenalty: a })).toEqual({ bond: 'dynamic' });
      expect(validateForm({ ...f, dynamicPenalty: a, bond: 1000n })).toEqual({});
      expect(toParams({ ...f, dynamicPenalty: a, bond: 1000n }).dynamicPenalty).toBe(a);
    }
    expect(validateForm({ ...f, dynamicPenalty: 25, bond: 1000n })).toHaveProperty('dynamicPenalty', 'value');
    expect(validateForm({ ...f, dynamicPenalty: 50, bond: 1000n, mode: TableMode.Strict })).toHaveProperty('dynamicPenalty', 'resilient');
    expect(validateForm({ ...f, dynamicPenalty: 50, bond: 1000n, maxSeats: 2 })).toHaveProperty('dynamicPenalty', 'resilient');
    expect(toParams({ ...f, dynamicPenalty: 50, bond: 1000n, maxSeats: 2 }).dynamicPenalty).toBe(0);
  });
});
