// SPDX-License-Identifier: UNLICENSED
// Planner tests on synthetic snapshots: every hand state, every switch, pending /
// paused bookkeeping, key mismatch, the designated contender and a new deck (PROTOCOL §6.11, §9),
// "Do it now".
import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { holeIndices, indicesToMask, streetIndices } from '../protocol/cards';
import { idleHand, mockHand, mockScenario, mockTable, ob, defaultParams } from '../chain/mock';
import { HandState, NONE, ObligationKind, RedealStep, SeatStatus, Street, TableMode, type HandView, type Obligation, type TableView } from '../chain/types';
import { exclusionTargetCount, holderIndices, shufflerIndices } from './guards';
import {
  DEFAULT_SWITCHES,
  MAX_BLIND_PAIRS_PER_TX,
  actionKey,
  blindChunk,
  designationPending,
  openChunk,
  plan,
  planForObligation,
  phaseGate,
  isTrigger,
  readySeatCount,
  recoveryPhaseGate,
  stayOnlineRequired,
  triggerDelayMs,
  type LocalSecrets,
  type PlannerInput,
  type Switches,
} from './planner';

const A: Address = '0x00000000000000000000000000000000000000a1';
const B: Address = '0x00000000000000000000000000000000000000b2';
const C: Address = '0x00000000000000000000000000000000000000c3';
const D: Address = '0x00000000000000000000000000000000000000d4';
const STRANGER: Address = '0x00000000000000000000000000000000000000ee';

const LOCAL: LocalSecrets = {
  masterReady: true,
  handKeyMatchesChain: true,
  previousDeck: 'valid',
  pending: new Set(),
  paused: new Set(),
};

function input(
  hand: HandView,
  obligations: Obligation[],
  over: { table?: TableView; owner?: Address; switches?: Partial<Switches>; local?: Partial<LocalSecrets> } = {},
): PlannerInput {
  return {
    tableId: 7n,
    hand,
    table: over.table ?? mockTable([A, B]),
    obligations,
    identity: { owner: over.owner ?? A },
    switches: { ...DEFAULT_SWITCHES, ...over.switches },
    local: { ...LOCAL, ...over.local },
  };
}

const heads = (state: HandState, over: Partial<HandView> = {}) => mockHand(state, [0, 1], { handId: 3n, ...over });

describe('Offline and identity', () => {
  it('Offline sends nothing in any state, including Settle and Idle with auto start', () => {
    for (const state of [HandState.Idle, HandState.KeyGen, HandState.Settle]) {
      const r = plan(
        input(state === HandState.Idle ? idleHand(3n) : heads(state), [ob(0, ObligationKind.Key)], {
          switches: { offline: true, autoStart: true },
        }),
      );
      expect(r.action).toBeNull();
      expect(r.waiting).toEqual(['Offline: this tab sends nothing']);
    }
    expect(planForObligation(input(heads(HandState.KeyGen), [], { switches: { offline: true } }), ob(0, ObligationKind.Key)).action).toBeNull();
  });

  it('a tab without a seat never fulfils obligations of others', () => {
    const r = plan(input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key), ob(1, ObligationKind.Key)], { owner: STRANGER }));
    expect(r.action).toBeNull();
  });

  it('seat matching uses the owner and is case-insensitive', () => {
    const r = plan(input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key)], { owner: A.toUpperCase().replace('0X', '0x') as Address }));
    expect(r.action?.type).toBe('submitKey');
  });

  it('only own, unfulfilled obligations are considered', () => {
    const obs = [ob(0, ObligationKind.Key, { fulfilled: true }), ob(1, ObligationKind.Key)];
    expect(plan(input(heads(HandState.KeyGen), obs)).action).toBeNull();
    expect(plan(input(heads(HandState.KeyGen), obs, { owner: B })).action).toMatchObject({ type: 'submitKey', seat: 1 });
  });
});

describe('Idle', () => {
  it('Auto start off: nothing', () => {
    expect(plan(input(idleHand(3n), [])).action).toBeNull();
  });

  it('Auto start on with two ready seats: startHand keyed by the table handId', () => {
    const table = mockTable([A, B], { handId: 3n });
    const r = plan(input(idleHand(3n), [], { table, switches: { autoStart: true } }));
    expect(r.action).toMatchObject({ type: 'startHand', key: actionKey(7n, 3n, 'startHand') });
  });

  it('Auto start on but fewer than two ready seats (sitting out, short bond, busted, empty)', () => {
    const params = defaultParams();
    const t = mockTable([A, B, C], {}, { ...params, maxSeats: 3 });
    const seats = [...t.seats];
    seats[0] = { ...seats[0]!, status: SeatStatus.SittingOut };
    seats[1] = { ...seats[1]!, bond: params.bond - 1n };
    seats[2] = { ...seats[2]!, stack: 0n };
    const table = { ...t, seats };
    expect(readySeatCount(table)).toBe(0);
    // The own seat (A) ready, the other two not: one ready seat.
    const own = { ...t, seats: [t.seats[0]!, ...seats.slice(1)] };
    const r = plan(input(idleHand(), [], { table: own, switches: { autoStart: true } }));
    expect(r.action).toBeNull();
    expect(r.waiting.join()).toMatch(/1 ready seat/);
  });

  it('Auto start: a seat sitting out does not start a hand for the other ready seats', () => {
    // Live regression (core v9, tables 2 and 3): a person's client sitting out kept starting hands
    // that dealt in only the bots.
    const t = mockTable([A, B, C], { handId: 3n }, { ...defaultParams(), maxSeats: 3 });
    const seats = [...t.seats];
    seats[0] = { ...seats[0]!, status: SeatStatus.SittingOut };
    const table = { ...t, seats };
    expect(readySeatCount(table)).toBe(2);
    const own = plan(input(idleHand(3n), [], { table, switches: { autoStart: true } }));
    expect(own.action).toBeNull();
    expect(own.waiting.join()).toMatch(/own seat is not ready/);
    // A ready seat of the same table starts it.
    expect(plan(input(idleHand(3n), [], { table, owner: B, switches: { autoStart: true } })).action).toMatchObject({ type: 'startHand' });
  });

  it('Auto start: a client without a seat does not start a hand', () => {
    const r = plan(input(idleHand(3n), [], { table: mockTable([A, B], { handId: 3n }), owner: C, switches: { autoStart: true } }));
    expect(r.action).toBeNull();
    expect(r.waiting.join()).toMatch(/not seated/);
  });

  it('a pending startHand is not repeated', () => {
    const table = mockTable([A, B], { handId: 3n });
    const local = { pending: new Set([actionKey(7n, 3n, 'startHand')]) };
    expect(plan(input(idleHand(3n), [], { table, switches: { autoStart: true }, local })).action).toBeNull();
  });
});

describe('KeyGen', () => {
  it('submits the key', () => {
    expect(plan(input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key)])).action).toMatchObject({
      type: 'submitKey',
      seat: 0,
      key: 't7/h3/key/0',
    });
  });

  it('waits for the master secret', () => {
    const r = plan(input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key)], { local: { masterReady: false } }));
    expect(r.action).toBeNull();
    expect(r.waiting).toContain('master secret not derived yet');
  });

  it('Auto protocol off: nothing, with a hint', () => {
    const r = plan(input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key)], { switches: { autoProtocol: false } }));
    expect(r.action).toBeNull();
    expect(r.waiting.join()).toMatch(/Do it now/);
  });

  it('pending and paused', () => {
    const key = 't7/h3/key/0';
    expect(plan(input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key)], { local: { pending: new Set([key]) } })).action).toBeNull();
    const paused = input(heads(HandState.KeyGen), [ob(0, ObligationKind.Key)], { local: { paused: new Set([key]) } });
    expect(plan(paused).action).toBeNull();
    expect(plan(paused).waiting.join()).toMatch(/paused/);
    // "Do it now" overrides the pause but not a pending transaction.
    expect(planForObligation(paused, ob(0, ObligationKind.Key)).action?.key).toBe(key);
    const pending = input(heads(HandState.KeyGen), [], { local: { pending: new Set([key]) } });
    expect(planForObligation(pending, ob(0, ObligationKind.Key)).action).toBeNull();
  });
});

describe('Shuffle', () => {
  it('round 0 of 2 uses shuffle_apply_mid without a deck check', () => {
    const r = plan(input(heads(HandState.Shuffle, { shuffleRound: 0 }), [ob(0, ObligationKind.ShuffleRound)], { local: { previousDeck: 'loading' } }));
    expect(r.action).toMatchObject({ type: 'submitShuffle', round: 0, last: false });
  });

  it('last round uses shuffle_apply_last after a valid previous deck', () => {
    const r = plan(input(heads(HandState.Shuffle, { shuffleRound: 1 }), [ob(1, ObligationKind.ShuffleRound)], { owner: B }));
    expect(r.action).toMatchObject({ type: 'submitShuffle', round: 1, last: true, key: 't7/h3/shuffle/1' });
  });

  it('waits while the previous deck loads or is missing', () => {
    for (const previousDeck of ['loading', 'unavailable'] as const) {
      const r = plan(input(heads(HandState.Shuffle, { shuffleRound: 1 }), [ob(1, ObligationKind.ShuffleRound)], { owner: B, local: { previousDeck } }));
      expect(r.action).toBeNull();
      expect(r.waiting[0]).toMatch(/round 0/);
    }
  });

  it('waits when no emitted deck hashes to the deck chain', () => {
    const hand = mockHand(HandState.Shuffle, [0, 1, 2], { handId: 3n, shuffleRound: 2 });
    const table = mockTable([A, B, C], {}, defaultParams({ maxSeats: 3 }));
    const r = plan(input(hand, [ob(2, ObligationKind.ShuffleRound)], { table, owner: C, local: { previousDeck: 'mismatch' } }));
    expect(r.action).toBeNull();
    expect(r.waiting.join(' ')).toMatch(/deck chain/);
  });
});

describe('escrow complaints (PROTOCOL §6.13)', () => {
  const table = mockTable([A, B, C], {}, defaultParams({ maxSeats: 3, mode: TableMode.Resilient }));
  const res = (state: HandState) => mockHand(state, [0, 1, 2], { handId: 3n, resilient: true });
  const bad = { badEscrows: [{ handId: 3n, dealerSeat: 2, prepared: false }] };

  it('complains first, in KeyGen, Shuffle and DealHole while the own DealHole shares are owed', () => {
    for (const [state, obs] of [
      [HandState.KeyGen, [ob(0, ObligationKind.Key)]],
      [HandState.Shuffle, [ob(0, ObligationKind.ShuffleRound)]],
      [HandState.DealHole, [ob(0, ObligationKind.HoleShares, { cardMask: 0b110110n }), ob(1, ObligationKind.HoleShares)]],
    ] as const) {
      const r = plan(input(res(state), [...obs], { table, owner: A, local: bad }));
      expect(r.action).toMatchObject({ type: 'complainEscrow', seat: 0, dealerSeat: 2, complaintHandId: 3n, prepared: false, key: 't7/h3/complain/2' });
    }
  });

  it('not after the own DealHole shares, nor once every other participant delivered, not in Bet, not about another hand, not in a strict hand', () => {
    const done = plan(input(res(HandState.DealHole), [ob(0, ObligationKind.HoleShares, { fulfilled: true }), ob(1, ObligationKind.HoleShares)], { table, owner: A, local: bad }));
    expect(done.action?.type).not.toBe('complainEscrow');
    // Once every other participant delivered, the seat could open its hole cards, so the contract
    // refuses the complaint; the shares go out instead.
    const last = plan(
      input(res(HandState.DealHole), [ob(0, ObligationKind.HoleShares, { cardMask: 0b110110n }), ob(1, ObligationKind.HoleShares, { fulfilled: true }), ob(2, ObligationKind.HoleShares, { fulfilled: true })], {
        table,
        owner: A,
        local: { ...bad, escrowsChecked: true },
      }),
    );
    expect(last.action).toMatchObject({ type: 'submitShares', kind: ObligationKind.HoleShares });
    expect(plan(input(res(HandState.Bet), [], { table, owner: A, local: bad })).action).toBeNull();
    expect(plan(input(res(HandState.Shuffle), [], { table, owner: A, local: { badEscrows: [{ handId: 2n, dealerSeat: 2, prepared: false }] } })).action).toBeNull();
    expect(plan(input(mockHand(HandState.Shuffle, [0, 1, 2], { handId: 3n }), [], { table, owner: A, local: bad })).action).toBeNull();
    // A complaint about the preparation is planNext's (next.test.ts), never plan's.
    expect(plan(input(res(HandState.Shuffle), [], { table, owner: A, local: { badEscrows: [{ handId: 3n, dealerSeat: 2, prepared: true }] } })).action).toBeNull();
  });

  // DealHole shares end the complaint window, so they wait until every escrow addressed to the
  // seat has been read and checked.
  it('DealHole shares wait until every escrow to the seat is checked', () => {
    const obs = [ob(0, ObligationKind.HoleShares, { cardMask: 0b110110n })];
    const waiting = plan(input(res(HandState.DealHole), obs, { table, owner: A, local: { escrowsChecked: false } }));
    expect(waiting.action).toBeNull();
    expect(waiting.waiting.join(' ')).toMatch(/checking the escrow shares/);
    expect(plan(input(res(HandState.DealHole), obs, { table, owner: A, local: { escrowsChecked: true } })).action).toMatchObject({ type: 'submitShares', kind: ObligationKind.HoleShares });
    // Strict hands have no escrow.
    const strict = plan(input(mockHand(HandState.DealHole, [0, 1, 2], { handId: 3n }), obs, { table, owner: A, local: { escrowsChecked: false } }));
    expect(strict.action).toMatchObject({ type: 'submitShares' });
  });

  it('a pending complaint holds everything back; a paused one lets the obligations go on', () => {
    const obs = [ob(0, ObligationKind.HoleShares, { cardMask: 0b110110n }), ob(1, ObligationKind.HoleShares)];
    const pending = plan(input(res(HandState.DealHole), obs, { table, owner: A, local: { ...bad, pending: new Set(['t7/h3/complain/2']) } }));
    expect(pending.action).toBeNull();
    expect(pending.waiting[0]).toMatch(/pending/);
    const paused = plan(input(res(HandState.DealHole), obs, { table, owner: A, local: { ...bad, paused: new Set(['t7/h3/complain/2']) } }));
    expect(paused.action).toMatchObject({ type: 'submitShares' });
  });
});

describe('recovery (PROTOCOL §8.11)', () => {
  const table = mockTable([A, B, C, D], {}, defaultParams({ maxSeats: 4, mode: TableMode.Resilient }));
  const flop = indicesToMask(streetIndices(4, Street.Flop));
  /** Seat 3 failed on the flop and is recovered; `folded` seats folded before. */
  const recovering = (over: Partial<HandView> = {}, folded: number[] = []) => {
    const h = mockHand(HandState.Reveal, [0, 1, 2, 3], { handId: 3n, resilient: true, recoveredSeat: 3, sharePhase: 1, ...over });
    return { ...h, players: h.players.map((p) => (p.seat === 3 ? { ...p, folded: true, penalized: true } : folded.includes(p.seat) ? { ...p, folded: true } : p)) };
  };
  const rec = (seat: number) => ob(seat, ObligationKind.Recovery, { cardMask: flop });
  const shares = { escrowSharesFor: new Set([3]) };
  const owner = [A, B, C];

  it('a helper sends its recovery shares for the recovered seat with a verified escrow share', () => {
    const hand = recovering({ sharePhase: 2 });
    const r = plan(input(hand, [rec(0)], { table, local: shares }));
    expect(r.action).toMatchObject({ type: 'submitRecoveryShares', seat: 0, cards: streetIndices(4, Street.Flop), key: `t7/h3/recovery/3/${flop.toString(16)}` });
    expect(plan(input(hand, [rec(0)], { table })).waiting[0]).toMatch(/no verified escrow share of recovered seat 3/);
    expect(plan(input({ ...hand, recoveredSeat: NONE }, [rec(0)], { table, local: shares })).waiting[0]).toMatch(/without a recovered seat/);
    // Not a community card the hand can still owe: refused as inconsistent chain data.
    const hole = ob(0, ObligationKind.Recovery, { cardMask: indicesToMask(holeIndices(4, 3)) });
    expect(plan(input(hand, [hole], { table, local: shares })).waiting[0]).toMatch(/Recovery refused/);
  });

  it('without a designated contender: folded helpers in phase A, contenders in phase B', () => {
    const hand = recovering({}, [1]);
    expect(recoveryPhaseGate(hand, 1)).toBeNull();
    expect(recoveryPhaseGate(hand, 0)).toMatch(/phase A/);
    expect(recoveryPhaseGate({ ...hand, sharePhase: 2 }, 0)).toBeNull();
    expect(recoveryPhaseGate({ ...hand, sharePhase: 2 }, 1)).toMatch(/phase B/);
    expect(plan(input(hand, [rec(1)], { table, owner: owner[1], local: shares })).action?.type).toBe('submitRecoveryShares');
    expect(plan(input(hand, [rec(0)], { table, local: shares })).action).toBeNull();
  });

  it('with a designated contender: every other helper in phase A, the designated one in phase B; contenders wait for its draw', () => {
    const hand = recovering({ designating: true, designatedSeat: 0, phaseBlock: 40n }, [1]);
    expect(recoveryPhaseGate(hand, 2)).toBeNull(); // a contender that is not designated
    expect(recoveryPhaseGate(hand, 1)).toBeNull(); // folded
    expect(recoveryPhaseGate(hand, 0)).toMatch(/designated contender/);
    expect(recoveryPhaseGate({ ...hand, sharePhase: 2 }, 0)).toBeNull();
    expect(recoveryPhaseGate({ ...hand, sharePhase: 2 }, 2)).toMatch(/phase B/);
    const pending = { ...hand, designatedSeat: NONE };
    expect(recoveryPhaseGate(pending, 2)).toMatch(/not drawn yet/);
    expect(recoveryPhaseGate(pending, 1)).toBeNull(); // a folded helper's shares do not need the draw
    expect(plan(input(pending, [rec(2)], { table, owner: owner[2], local: shares })).action).toBeNull();
  });

  it('own shares first, then recovery shares; both in the same phase', () => {
    const hand = recovering({ sharePhase: 2 });
    const own = ob(0, ObligationKind.StreetShares, { cardMask: flop });
    const first = plan(input(hand, [own, rec(0)], { table, local: shares })).action!;
    expect(first.type).toBe('submitShares');
    const second = plan(input(hand, [own, rec(0)], { table, local: { ...shares, pending: new Set([first.key]) } })).action!;
    expect(second.type).toBe('submitRecoveryShares');
  });

  it('a folded helper stays online until the hand ends', () => {
    expect(stayOnlineRequired(recovering({}, [1]), table, B)).toBe(true);
  });
});

describe('DealHole', () => {
  const mask = indicesToMask(holeIndices(2, 1));
  it('submits shares for the other player\'s hole cards', () => {
    const r = plan(input(heads(HandState.DealHole), [ob(0, ObligationKind.HoleShares, { cardMask: mask })]));
    expect(r.action).toMatchObject({ type: 'submitShares', kind: ObligationKind.HoleShares, cards: [1, 3] });
  });

  it('never sends shares with an unchecked or mismatching hand key', () => {
    for (const handKeyMatchesChain of [null, false]) {
      const r = plan(input(heads(HandState.DealHole), [ob(0, ObligationKind.HoleShares, { cardMask: mask })], { local: { handKeyMatchesChain } }));
      expect(r.action).toBeNull();
      expect(r.waiting[0]).toMatch(/hand key/);
    }
  });

  it('a different card mask is a different action key (not paused by an earlier failure)', () => {
    const k1 = plan(input(heads(HandState.DealHole), [ob(0, ObligationKind.HoleShares, { cardMask: mask })])).action!.key;
    const r = plan(input(heads(HandState.DealHole), [ob(0, ObligationKind.HoleShares, { cardMask: indicesToMask([1]) })], { local: { paused: new Set([k1]) } }));
    expect(r.action?.key).not.toBe(k1);
  });
});

describe('Bet', () => {
  it('betting is never automated', () => {
    const r = plan(input(heads(HandState.Bet, { toAct: 0 }), [ob(0, ObligationKind.Action)]));
    expect(r.action).toBeNull();
    expect(r.waiting).toContain('your turn to bet (betting is always manual)');
    expect(planForObligation(input(heads(HandState.Bet), []), ob(0, ObligationKind.Action)).action).toBeNull();
  });

  it('Auto protocol off still reports the betting turn', () => {
    const r = plan(input(heads(HandState.Bet, { toAct: 0 }), [ob(0, ObligationKind.Action)], { switches: { autoProtocol: false } }));
    expect(r.waiting).toContain('your turn to bet (betting is always manual)');
  });
});

describe('Reveal, Runout', () => {
  it('street shares, release and runout shares', () => {
    const flop = indicesToMask(streetIndices(2, 1));
    expect(plan(input(heads(HandState.Reveal), [ob(0, ObligationKind.StreetShares, { cardMask: flop })])).action).toMatchObject({
      type: 'submitShares',
      kind: ObligationKind.StreetShares,
      cards: [5, 6, 7],
    });
    const rel = indicesToMask([5, 6, 7, 9, 11]);
    const foldedHand = heads(HandState.Reveal);
    const folded = { ...foldedHand, players: foldedHand.players.map((p) => (p.seat === 0 ? { ...p, folded: true } : p)) };
    expect(plan(input(folded, [ob(0, ObligationKind.Release, { cardMask: rel })])).action).toMatchObject({
      kind: ObligationKind.Release,
      cards: [5, 6, 7, 9, 11],
    });
    const run = indicesToMask([9, 11]);
    expect(plan(input(heads(HandState.Runout), [ob(0, ObligationKind.RunoutShares, { cardMask: run })])).action).toMatchObject({
      kind: ObligationKind.RunoutShares,
      cards: [9, 11],
    });
  });

  it('Runout step 1 never sends own hole shares (§6.7); step 2 does', () => {
    const mask = indicesToMask([0, 2, 9, 11]); // own hole 0, 2 + turn 9 + river 11
    const o = ob(0, ObligationKind.RunoutShares, { cardMask: mask });
    expect(plan(input(heads(HandState.Runout, { runoutStep: 1 }), [o])).action).toMatchObject({ cards: [9, 11] });
    const holeOnly = ob(0, ObligationKind.RunoutShares, { cardMask: indicesToMask([0, 2]) });
    const r = plan(input(heads(HandState.Runout, { runoutStep: 1 }), [holeOnly]));
    expect(r.action).toBeNull();
    expect(r.waiting[0]).toMatch(/step 2/);
    const board = [17, 30, 44, 9, 52];
    expect(plan(input(heads(HandState.Runout, { runoutStep: 2, board }), [holeOnly])).action).toMatchObject({ cards: [0, 2] });
    // THREAT_MODEL §4.5: own hole cards only once the board is complete, and never with another card.
    expect(plan(input(heads(HandState.Runout, { runoutStep: 2 }), [holeOnly])).waiting[0]).toMatch(/refused.*board/);
    expect(plan(input(heads(HandState.Runout, { runoutStep: 2, board }), [o])).waiting[0]).toMatch(/refused/);
    // A Runout without a step is not a state of the protocol.
    expect(plan(input(heads(HandState.Runout, { runoutStep: 0 }), [o])).waiting[0]).toMatch(/unknown Runout step/);
  });

  it('forged obligations never extract a share of an own hole card (THREAT_MODEL §4.5)', () => {
    const own = indicesToMask(holeIndices(2, 0));
    for (const [state, kind] of [
      [HandState.Bet, ObligationKind.ShowdownReveal],
      [HandState.Reveal, ObligationKind.ShowdownReveal],
      [HandState.DealHole, ObligationKind.HoleShares],
      [HandState.Reveal, ObligationKind.StreetShares],
      [HandState.Reveal, ObligationKind.Release],
      [HandState.Runout, ObligationKind.RunoutShares],
    ] as const) {
      const r = plan(input(heads(state), [ob(0, kind, { cardMask: own })]));
      expect(r.action, `${state}/${kind}`).toBeNull();
    }
  });

  it('two-phase share states with two contenders: A = releases, B = the contenders\' shares', () => {
    const flop = indicesToMask([5, 6, 7]);
    const street = ob(0, ObligationKind.StreetShares, { cardMask: flop });
    const release = ob(0, ObligationKind.Release, { cardMask: indicesToMask([5, 6, 7, 9, 11]) });
    const folded = (over: Partial<HandView>) => {
      const h = heads(HandState.Reveal, over);
      return { ...h, players: h.players.map((p) => (p.seat === 0 ? { ...p, folded: true } : p)) };
    };
    expect(plan(input(heads(HandState.Reveal, { sharePhase: 1 }), [street])).action).toBeNull();
    expect(plan(input(folded({ sharePhase: 1 }), [release])).action?.type).toBe('submitShares');
    expect(plan(input(heads(HandState.Reveal, { sharePhase: 2 }), [street])).action?.type).toBe('submitShares');
    expect(plan(input(folded({ sharePhase: 2 }), [release])).waiting[0]).toMatch(/phase A/);
    expect(plan(input(heads(HandState.Reveal), [street])).action?.type).toBe('submitShares'); // phase 0
    expect(phaseGate(heads(HandState.Showdown, { sharePhase: 1 }), ObligationKind.ShowdownReveal)).toMatch(/phase A/);
  });

  it('all-in contenders owe street shares like active ones (§6.6)', () => {
    const hand = heads(HandState.Reveal, { sharePhase: 2 });
    const allIn = { ...hand, players: hand.players.map((p) => (p.seat === 0 ? { ...p, allIn: true } : p)) };
    const r = plan(input(allIn, [ob(0, ObligationKind.StreetShares, { cardMask: indicesToMask([5, 6, 7]) })]));
    expect(r.action).toMatchObject({ type: 'submitShares', kind: ObligationKind.StreetShares, cards: [5, 6, 7] });
  });

  it('releases only from a folded, unreleased holder of the current deck (§6.6)', () => {
    const release = ob(0, ObligationKind.Release, { cardMask: indicesToMask([5, 6, 7, 9, 11]) });
    const withMe = (p: Partial<HandView['players'][number]>) => {
      const h = heads(HandState.Reveal, { sharePhase: 1 });
      return { ...h, players: h.players.map((x) => (x.seat === 0 ? { ...x, ...p } : x)) };
    };
    expect(plan(input(withMe({ folded: true }), [release])).action?.type).toBe('submitShares');
    expect(plan(input(withMe({}), [release])).waiting[0]).toMatch(/refused.*not folded/);
    expect(plan(input(withMe({ folded: true, holder: false }), [release])).waiting[0]).toMatch(/refused.*holds no share/);
    expect(plan(input(withMe({ folded: true, released: true }), [release])).waiting[0]).toMatch(/refused.*already released/);
  });

  it('community shares only from a holder of the current deck', () => {
    const h = heads(HandState.Reveal);
    const hand = { ...h, players: h.players.map((p) => (p.seat === 0 ? { ...p, holder: false } : p)) };
    const r = plan(input(hand, [ob(0, ObligationKind.StreetShares, { cardMask: indicesToMask([5, 6, 7]) })]));
    expect(r.waiting[0]).toMatch(/refused.*holds no share/);
  });

  it('a new deck owes the same cards again under another action key', () => {
    const o = ob(0, ObligationKind.StreetShares, { cardMask: indicesToMask([5, 6, 7]) });
    const first = plan(input(heads(HandState.Reveal), [o])).action!;
    const again = plan(input(heads(HandState.Reveal, { deckGen: 1 }), [o], { local: { paused: new Set([first.key]) } })).action!;
    expect(first.key).toBe('t7/h3/StreetShares/0/e0');
    expect(again.key).toBe('t7/h3/StreetShares/0/e0/g1');
  });

  it('stay online while seated in a running hand', () => {
    const t = mockTable([A, B]);
    expect(stayOnlineRequired(heads(HandState.Reveal), t, A)).toBe(true);
    expect(stayOnlineRequired(idleHand(3n), t, A)).toBe(false);
    expect(stayOnlineRequired(heads(HandState.Reveal), t, STRANGER)).toBe(false);
  });

  it('empty mask is reported, not sent', () => {
    const r = plan(input(heads(HandState.Reveal), [ob(0, ObligationKind.StreetShares)]));
    expect(r.action).toBeNull();
    expect(r.waiting[0]).toMatch(/empty card mask/);
  });

});

describe('designated contender (PROTOCOL §6.11)', () => {
  const table = mockTable([A, B, C], {}, defaultParams({ maxSeats: 3 }));
  const three = (state: HandState, over: Partial<HandView> = {}) =>
    mockHand(state, [0, 1, 2], { handId: 3n, street: Street.Flop, sharePhase: 1, designating: true, phaseBlock: 50n, ...over });
  const flop = (seat: number) => ob(seat, ObligationKind.StreetShares, { cardMask: indicesToMask([7, 8, 9]) });

  it('no contender shares before the draw (DesignationPending in block phaseBlock)', () => {
    const hand = three(HandState.Reveal);
    expect(designationPending(hand)).toBe(true);
    for (const owner of [A, B, C]) {
      const seat = [A, B, C].indexOf(owner);
      const r = plan(input(hand, [flop(seat)], { table, owner }));
      expect(r.action).toBeNull();
      expect(r.waiting[0]).toMatch(/not drawn yet.*after 50/);
    }
  });

  it('a folded holder releases while the draw is pending', () => {
    const h = three(HandState.Reveal);
    const hand = { ...h, players: h.players.map((p) => (p.seat === 0 ? { ...p, folded: true } : p)) };
    const r = plan(input(hand, [ob(0, ObligationKind.Release, { cardMask: indicesToMask([7, 8, 9, 11, 13]) })], { table }));
    expect(r.action).toMatchObject({ type: 'submitShares', kind: ObligationKind.Release });
  });

  it('after the draw: the others share in phase A, the designated contender in phase B', () => {
    const drawn = three(HandState.Reveal, { designatedSeat: 1 });
    expect(designationPending(drawn)).toBe(false);
    expect(plan(input(drawn, [flop(0)], { table, owner: A })).action).toMatchObject({ type: 'submitShares', seat: 0 });
    // A stale list that still holds the designated seat's obligation in phase A.
    expect(plan(input(drawn, [flop(1)], { table, owner: B })).waiting[0]).toMatch(/wait for phase B/);
    const phaseB = three(HandState.Reveal, { designatedSeat: 1, sharePhase: 2 });
    expect(plan(input(phaseB, [flop(1)], { table, owner: B })).action).toMatchObject({ type: 'submitShares', seat: 1 });
    expect(plan(input(phaseB, [flop(0)], { table, owner: A })).waiting[0]).toMatch(/designated contender/);
  });

  it('Runout step 1 alike; the hole cards of step 2 and the showdown have no designation', () => {
    const board = indicesToMask([11, 13]);
    const step1 = three(HandState.Runout, { runoutStep: 1, board: [17, 30, 44, 0, 0] });
    expect(plan(input(step1, [ob(0, ObligationKind.RunoutShares, { cardMask: board })], { table })).waiting[0]).toMatch(/not drawn yet/);
    const drawn = { ...step1, designatedSeat: 2 };
    expect(plan(input(drawn, [ob(0, ObligationKind.RunoutShares, { cardMask: board })], { table })).action).toMatchObject({ cards: [11, 13] });
    expect(phaseGate({ ...drawn, runoutStep: 2, sharePhase: 2, designating: false, designatedSeat: NONE }, ObligationKind.RunoutShares, 0)).toBeNull();
  });
});

describe('new deck after a community failure (PROTOCOL §9)', () => {
  const table = mockTable([A, B, C, D], {}, defaultParams({ maxSeats: 4 }));
  // Seat 3 (D) folded before the failure, seat 1 (B) failed: A, C and D hold the new deck of
  // generation 1; A and C, the players left in the pot, shuffle it.
  const redeal = (over: Partial<HandView> = {}) => {
    const h = mockHand(HandState.Redeal, [0, 1, 2, 3], { handId: 3n, street: Street.Flop, deckGen: 1, redealStep: RedealStep.Shuffle, ...over });
    return {
      ...h,
      players: h.players.map((p) => (p.seat === 1 ? { ...p, folded: true, holder: false, penalized: true } : p.seat === 3 ? { ...p, folded: true } : p)),
    };
  };
  const reencrypt = (over: Partial<HandView> = {}) => redeal({ redealStep: RedealStep.Reencrypt, ...over });

  it('re-encryption: every holder at once, the folded one too; it needs the hand key', () => {
    const obs = [ob(0, ObligationKind.Reencrypt), ob(2, ObligationKind.Reencrypt), ob(3, ObligationKind.Reencrypt)];
    expect(plan(input(reencrypt(), obs, { table })).action).toMatchObject({ type: 'submitReencrypt', seat: 0, deckGen: 1, key: 't7/h3/reencrypt/1/0' });
    expect(plan(input(reencrypt(), obs, { table, owner: C })).action).toMatchObject({ type: 'submitReencrypt', seat: 2, key: 't7/h3/reencrypt/1/2' });
    const folded = plan(input(reencrypt(), obs, { table, owner: D }));
    expect(folded.action).toMatchObject({ type: 'submitReencrypt', seat: 3, deckGen: 1, key: 't7/h3/reencrypt/1/3' });
    // A later generation is another action.
    expect(plan(input(reencrypt({ deckGen: 2 }), obs, { table, owner: D })).action?.key).toBe('t7/h3/reencrypt/2/3');
    for (const handKeyMatchesChain of [null, false]) {
      const r = plan(input(reencrypt(), obs, { table, owner: D, local: { handKeyMatchesChain } }));
      expect(r.action).toBeNull();
      expect(r.waiting[0]).toMatch(/hand key/);
    }
    // Fulfilled: nothing more.
    expect(plan(input(reencrypt(), [ob(3, ObligationKind.Reencrypt, { fulfilled: true })], { table, owner: D })).action).toBeNull();
  });

  it('re-encryption refused for the offender and outside its step', () => {
    expect(plan(input(reencrypt(), [ob(1, ObligationKind.Reencrypt)], { table, owner: B })).waiting[0]).toMatch(/refused.*holds no share/);
    expect(plan(input(redeal(), [ob(0, ObligationKind.Reencrypt)], { table })).waiting[0]).toMatch(/refused.*re-encryption step/);
    // Fewer than two players left in the pot: no new deck.
    const one = reencrypt();
    const lone = { ...one, players: one.players.map((p) => (p.seat === 2 ? { ...p, folded: true } : p)) };
    expect(plan(input(lone, [ob(0, ObligationKind.Reencrypt)], { table })).waiting[0]).toMatch(/refused.*two or more/);
  });

  it('round r is the r-th shuffler\'s (the folded holder is skipped); round 0 starts from deck_0; no secret', () => {
    const r0 = plan(input(redeal(), [ob(0, ObligationKind.RedealShuffle)], { table, local: { previousDeck: 'loading', handKeyMatchesChain: null } }));
    expect(r0.action).toMatchObject({ type: 'submitRedeal', seat: 0, deckGen: 1, round: 0, key: 't7/h3/redeal/1/0' });
    const r1 = plan(input(redeal({ redealRound: 1 }), [ob(2, ObligationKind.RedealShuffle)], { table, owner: C }));
    expect(r1.action).toMatchObject({ type: 'submitRedeal', seat: 2, round: 1, key: 't7/h3/redeal/1/1' });
  });

  it('waits for the deck of the previous round', () => {
    for (const previousDeck of ['loading', 'unavailable', 'mismatch'] as const) {
      const r = plan(input(redeal({ redealRound: 1 }), [ob(2, ObligationKind.RedealShuffle)], { table, owner: C, local: { previousDeck } }));
      expect(r.action).toBeNull();
      expect(r.waiting[0]).toMatch(/round 0 of the new deck/);
    }
  });

  it('refuses a round that is not the seat\'s, a folded holder\'s round, or a seat that holds no share of the new deck', () => {
    expect(plan(input(redeal({ redealRound: 1 }), [ob(0, ObligationKind.RedealShuffle)], { table })).waiting[0]).toMatch(/refused.*another shuffler/);
    expect(plan(input(redeal({ redealRound: 2 }), [ob(3, ObligationKind.RedealShuffle)], { table, owner: D })).waiting[0]).toMatch(/refused.*does not shuffle/);
    expect(plan(input(redeal(), [ob(1, ObligationKind.RedealShuffle)], { table, owner: B })).waiting[0]).toMatch(/refused.*holds no share/);
    expect(plan(input(redeal({ redealStep: RedealStep.Blind }), [ob(0, ObligationKind.RedealShuffle)], { table })).waiting[0]).toMatch(/refused/);
    expect(plan(input(reencrypt(), [ob(0, ObligationKind.RedealShuffle)], { table })).waiting[0]).toMatch(/refused/);
  });

  it('a folded holder blinds and opens like every holder', () => {
    const blind = plan(input(redeal({ redealStep: RedealStep.Blind, passStart: 0, passEnd: 2 }), [ob(3, ObligationKind.Blind, { cardMask: 0b11n })], { table, owner: D }));
    expect(blind.action).toMatchObject({ type: 'submitBlinds', seat: 3, deckGen: 1, candidates: [0, 1] });
    const open = plan(input(redeal({ redealStep: RedealStep.Open, passStart: 0, passEnd: 2 }), [ob(3, ObligationKind.Open, { cardMask: 0b11n })], { table, owner: D }));
    expect(open.action).toMatchObject({ type: 'submitOpenings', seat: 3, deckGen: 1, candidates: [0, 1] });
  });

  // Nine seats, seat 4 failed in the flop's Reveal: 8 holders, 16 targets, 5 cards needed.
  const nine = (over: Partial<HandView> = {}) => {
    const h = mockHand(HandState.Redeal, [0, 1, 2, 3, 4, 5, 6, 7, 8], { handId: 3n, street: Street.Flop, deckGen: 1, passStart: 0, passEnd: 5, ...over });
    return { ...h, players: h.players.map((p) => (p.seat === 4 ? { ...p, folded: true, holder: false } : p)) };
  };
  const owners = Array.from({ length: 9 }, (_, i) => (i === 0 ? A : (`0x${(0xb0 + i).toString(16).padStart(40, '0')}` as Address)));
  const table9 = mockTable(owners, {}, defaultParams({ maxSeats: 9 }));

  it(`blinds: at most ${MAX_BLIND_PAIRS_PER_TX} pairs per transaction (2 candidates at 16 targets), then the rest`, () => {
    const hand = nine({ redealStep: RedealStep.Blind });
    const all = ob(0, ObligationKind.Blind, { cardMask: 0b11111n });
    const first = plan(input(hand, [all], { table: table9 })).action!;
    expect(first).toMatchObject({ type: 'submitBlinds', seat: 0, deckGen: 1, candidates: [0, 1], key: 't7/h3/blind/1/0/0+1' });
    // Pending: not sent twice; once mined the obligation shrinks to the rest.
    expect(plan(input(hand, [all], { table: table9, local: { pending: new Set([first.key]) } })).action).toBeNull();
    expect(plan(input(hand, [ob(0, ObligationKind.Blind, { cardMask: 0b11100n })], { table: table9 })).action).toMatchObject({ candidates: [2, 3] });
    expect(plan(input(hand, [ob(0, ObligationKind.Blind, { cardMask: 0b10000n })], { table: table9 })).action).toMatchObject({ candidates: [4] });
    // Blinds use no secret: no hand-key check.
    expect(plan(input(hand, [all], { table: table9, local: { handKeyMatchesChain: null } })).action?.type).toBe('submitBlinds');
    // Three seats, two holders and an empty board: 4 targets, the whole pass at once.
    const small = redeal({ redealStep: RedealStep.Blind, passStart: 0, passEnd: 3 });
    expect(plan(input(small, [ob(0, ObligationKind.Blind, { cardMask: 0b111n })], { table })).action).toMatchObject({ candidates: [0, 1, 2] });
  });

  it('openings cover the whole pass in one transaction and need the hand key; a later pass has other keys', () => {
    const hand = nine({ redealStep: RedealStep.Open });
    expect(plan(input(hand, [ob(0, ObligationKind.Open, { cardMask: 0b11111n })], { table: table9 })).action).toMatchObject({
      type: 'submitOpenings',
      candidates: [0, 1, 2, 3, 4],
    });
    const later = redeal({ redealStep: RedealStep.Open, passStart: 3, passEnd: 5 });
    const o = ob(2, ObligationKind.Open, { cardMask: 0b11000n });
    expect(plan(input(later, [o], { table, owner: C })).action).toMatchObject({ type: 'submitOpenings', seat: 2, candidates: [3, 4], key: 't7/h3/open/1/3/3+4' });
    expect(plan(input(later, [o], { table, owner: C, local: { handKeyMatchesChain: false } })).waiting[0]).toMatch(/hand key/);
  });

  it('a stale step or a candidate outside the pass is refused', () => {
    const blind = redeal({ redealStep: RedealStep.Open, passStart: 0, passEnd: 2 });
    expect(plan(input(blind, [ob(0, ObligationKind.Blind, { cardMask: 0b11n })], { table })).waiting[0]).toMatch(/not the current step/);
    const outside = redeal({ redealStep: RedealStep.Blind, passStart: 0, passEnd: 2 });
    expect(plan(input(outside, [ob(0, ObligationKind.Blind, { cardMask: 0b100n })], { table })).waiting[0]).toMatch(/refused.*outside the current pass/);
    expect(plan(input(outside, [ob(1, ObligationKind.Blind, { cardMask: 0b1n })], { table, owner: B })).waiting[0]).toMatch(/refused.*holds no share/);
  });

  it('the exclusion counts the folded holders\' hole cards as targets', () => {
    // A, C and D hold the deck, three cards on the board: 2 · 3 + 3 = 9 targets, so 3 candidates per blinds transaction.
    const hand = redeal({ redealStep: RedealStep.Blind, passStart: 0, passEnd: 2, board: [17, 30, 44, 0, 0] });
    expect(exclusionTargetCount(hand)).toBe(9);
    expect(shufflerIndices(hand)).toEqual([0, 2]);
    expect(holderIndices(hand)).toEqual([0, 2, 3]);
  });

  it('chunks: blinds within 32 pairs, openings within one proof\'s 127 pairs, at least one candidate', () => {
    expect([blindChunk(16), blindChunk(6), blindChunk(4), blindChunk(21), blindChunk(40)]).toEqual([2, 5, 8, 1, 1]);
    // A pass has at most 5 candidates: at 16 targets (80 pairs) it is always one transaction.
    expect([openChunk(16), openChunk(21), openChunk(200)]).toEqual([7, 6, 1]);
  });

  it('a folded holder that timed out owes the release of the new deck\'s cards', () => {
    const h = mockHand(HandState.Reveal, [0, 1, 2], { handId: 3n, deckGen: 1, sharePhase: 1, street: Street.Turn, board: [17, 30, 44, 0, 0] });
    const hand = { ...h, players: h.players.map((p) => (p.seat === 1 ? { ...p, holder: false, folded: true } : p.seat === 0 ? { ...p, folded: true } : p)) };
    const r = plan(input(hand, [ob(0, ObligationKind.Release, { cardMask: indicesToMask([11, 13]) })], { table }));
    expect(r.action).toMatchObject({ type: 'submitShares', kind: ObligationKind.Release, cards: [11, 13], key: 't7/h3/Release/0/2800/g1' });
  });

  it('a holder that folded before the failure releases the new deck\'s cards in phase A after the exclusion (§9.1)', () => {
    // n = 4: the new flop at community indices 9, 10, 11, the turn and river at 13, 15. D (seat 3)
    // released the first deck's cards when it folded; the new deck made it unreleased again.
    const h = mockHand(HandState.Reveal, [0, 1, 2, 3], { handId: 3n, deckGen: 1, sharePhase: 1, street: Street.Flop, board: [0, 0, 0, 0, 0] });
    const hand = {
      ...h,
      players: h.players.map((p) => (p.seat === 1 ? { ...p, holder: false, folded: true } : p.seat === 3 ? { ...p, folded: true, released: false } : p)),
    };
    const release = ob(3, ObligationKind.Release, { cardMask: indicesToMask([9, 10, 11, 13, 15]) });
    const r = plan(input(hand, [release], { table, owner: D }));
    expect(r.action).toMatchObject({ type: 'submitShares', seat: 3, kind: ObligationKind.Release, cards: [9, 10, 11, 13, 15], key: 't7/h3/Release/3/ae00/g1' });
    // Not in phase B.
    expect(plan(input({ ...hand, sharePhase: 2 }, [release], { table, owner: D })).waiting[0]).toMatch(/phase B/);
  });
});

describe('Showdown', () => {
  const hole = indicesToMask(holeIndices(2, 0));
  it('Auto reveal on: reveal own hole cards', () => {
    const r = plan(input(heads(HandState.Showdown), [ob(0, ObligationKind.ShowdownReveal, { cardMask: hole })]));
    expect(r.action).toMatchObject({ type: 'submitShares', kind: ObligationKind.ShowdownReveal, cards: [0, 2] });
  });

  it('Auto reveal off: the player chooses; "Do it now" reveals', () => {
    const inp = input(heads(HandState.Showdown), [ob(0, ObligationKind.ShowdownReveal, { cardMask: hole })], { switches: { autoReveal: false } });
    expect(plan(inp).action).toBeNull();
    expect(plan(inp).waiting[0]).toMatch(/Reveal or Muck/);
    expect(planForObligation(inp, inp.obligations[0]!).action).toMatchObject({ cards: [0, 2] });
  });

  it('a zero mask falls back to the roster hole indices', () => {
    const r = plan(input(heads(HandState.Showdown), [ob(1, ObligationKind.ShowdownReveal)], { owner: B }));
    expect(r.action).toMatchObject({ cards: [1, 3] });
  });
});

describe('Settle', () => {
  it('Auto settle on / off', () => {
    expect(plan(input(heads(HandState.Settle), [])).action).toMatchObject({ type: 'settle', key: 't7/h3/settle' });
    expect(plan(input(heads(HandState.Settle), [], { switches: { autoSettle: false } })).action).toBeNull();
  });

  it('any tab may settle, seated or not', () => {
    expect(plan(input(heads(HandState.Settle), [], { owner: STRANGER })).action?.type).toBe('settle');
  });

  it('Auto protocol off does not disable Auto settle', () => {
    expect(plan(input(heads(HandState.Settle), [], { switches: { autoProtocol: false } })).action?.type).toBe('settle');
  });
});

describe('permissionless triggers (CLIENT §4)', () => {
  const at = (now: bigint, over: { switches?: Partial<Switches>; obligations?: Obligation[]; owner?: Address; table?: TableView } = {}) => ({
    ...input(heads(HandState.Reveal, { deadline: 1_000n }), over.obligations ?? [ob(1, ObligationKind.StreetShares, { cardMask: 1n << 5n })], {
      switches: { autoTimeout: true, ...over.switches },
      owner: over.owner,
      table: over.table,
    }),
    now,
  });

  it('timeout only after the deadline, never on the own seat\'s obligation', () => {
    expect(plan(at(999n)).action).toBeNull();
    expect(plan(at(1_001n)).action).toMatchObject({ type: 'timeout', key: 't7/h3/timeout/1000' });
    const mine = plan(at(1_001n, { owner: B }));
    expect(mine.action?.type).not.toBe('timeout');
    expect(plan(at(1_001n, { owner: B, switches: { autoProtocol: false } })).waiting.join()).toMatch(/never time out yourself/);
    expect(plan(at(1_001n, { switches: { autoTimeout: false } })).action).toBeNull();
    expect(plan(at(1_001n, { owner: STRANGER })).action).toBeNull(); // only seated players trigger
  });

  it('evict seats sitting out longer than maxSitOutTime (not the own seat)', () => {
    const t = mockTable([A, B]);
    const seats = [...t.seats];
    seats[1] = { ...seats[1]!, status: SeatStatus.SittingOut, sitOutSince: 100n };
    const table = { ...t, seats };
    const base = { ...input(idleHand(3n), [], { table, switches: { autoEvict: true } }) };
    expect(plan({ ...base, now: 100n + 900n }).action).toBeNull();
    expect(plan({ ...base, now: 100n + 901n }).action).toMatchObject({ type: 'evict', seat: 1 });
    expect(plan({ ...base, identity: { owner: B }, now: 2_000n }).action).toBeNull();
  });

  it('trigger helpers', () => {
    expect(isTrigger({ type: 'timeout', key: 'k', tableId: 1n, handId: 1n, reason: '' })).toBe(true);
    for (let i = 0; i < 50; i++) {
      const ms = triggerDelayMs();
      expect(ms >= 0 && ms <= 3000).toBe(true);
    }
  });
});

describe('the test UI mock scenarios', () => {
  it('every mock scenario state yields a decision without throwing', () => {
    const expected: Record<number, string | null> = {
      [HandState.Idle]: null,
      [HandState.KeyGen]: null, // seat 0 already fulfilled its key
      [HandState.Shuffle]: 'submitShuffle',
      [HandState.DealHole]: null, // seat 0 already fulfilled
      [HandState.Bet]: null,
      [HandState.Reveal]: 'submitShares',
      [HandState.Runout]: 'submitShares',
      [HandState.Showdown]: 'submitShares',
      [HandState.Settle]: 'settle',
    };
    for (const [state, type] of Object.entries(expected)) {
      const s = mockScenario(Number(state) as HandState, [A, B], 0n);
      const r = plan({ tableId: s.tableId, hand: s.hand, table: s.table, obligations: s.obligations, identity: { owner: A }, switches: DEFAULT_SWITCHES, local: LOCAL });
      expect(r.action?.type ?? null, `state ${state}`).toBe(type);
    }
  });
});
