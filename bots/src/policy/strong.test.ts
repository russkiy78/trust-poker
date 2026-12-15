// SPDX-License-Identifier: MIT OR Apache-2.0
// The strong strategy's parts: hand replay (./history.ts), the opponent model (./model.ts), range
// narrowing and weighted equity (./ranges.ts), and the strategy's behaviour (./strong.ts):
// legal, adapts to a player who never folds (no bluffs) and to one who folds a lot (more bluffs).
import { describe, expect, it } from 'vitest';
import { Action, Street, parseCard } from '@trust-poker/core';
import { liveSeats, replay, type ActionRecord, type HandRecord } from './history';
import { OpponentBook, POPULATION } from './model';
import { COMBOS, boardStrength, comboPercentiles, equityVsWeights, fullRange, narrow, postflopLikelihood, preflopLikelihood, splitRange } from './ranges';
import { createStrong, readRanges } from './strong';
import { ANY, equity } from './equity';
import { isLegal } from './legal';
import { decide, type Situation } from './strategy';
import { readHand } from './hands';
import { seededRng } from './random';
import { playHand } from '../sim/holdem';
import { runMatch } from '../sim/match';

const cards = (s: string) => (s ? s.split(' ').map(parseCard) : []);
const idx = (s: string) => {
  const [a, b] = cards(s).sort((x, y) => x - y);
  return COMBOS.findIndex(([x, y]) => x === a && y === b);
};

/** Three players, button 0, blinds 5/10, stacks 1000. */
function record(actions: ActionRecord[], key = 'h1'): HandRecord {
  return {
    key,
    players: [0, 1, 2].map((seat) => ({ seat, id: `p${seat}`, startStack: 1000n })),
    buttonSeat: 0,
    sbSeat: 1,
    bbSeat: 2,
    smallBlind: 5n,
    bigBlind: 10n,
    actions,
  };
}
const A = (seat: number, street: number, action: number, total: bigint): ActionRecord => ({ seat, street, action: action as ActionRecord['action'], total });

describe('history', () => {
  it('replay: kinds, raises, pot and bet size before each action', () => {
    const r = record([
      A(0, 0, Action.RaiseTo, 30n), // open
      A(1, 0, Action.Fold, 5n),
      A(2, 0, Action.Call, 30n),
      A(2, 1, Action.Check, 0n),
      A(0, 1, Action.RaiseTo, 40n), // bet 40 into 65
      A(2, 1, Action.RaiseTo, 120n), // raise
    ]);
    const c = replay(r);
    expect(c.map((x) => x.kind)).toEqual(['raise', 'fold', 'call', 'check', 'bet', 'raise']);
    expect(c[0]!.raisesBefore).toBe(0);
    expect(c[2]!.raisesBefore).toBe(1);
    expect(c[2]!.added).toBe(20n);
    expect(c[4]!.potBefore).toBe(65n);
    expect(c[4]!.sizeFrac).toBeCloseTo(40 / 65, 6);
    expect(c[5]!.raisesBefore).toBe(1);
    expect(c[5]!.currentBet).toBe(40n);
    expect(liveSeats(r)).toEqual([0, 2]);
  });
});

describe('opponent model', () => {
  it('counts vpip, pfr, re-raises and folds to bets; shrinks small samples to the population', () => {
    const b = new OpponentBook();
    for (let i = 0; i < 40; i++) {
      b.observe(record([A(0, 0, Action.RaiseTo, 30n), A(1, 0, Action.Fold, 5n), A(2, 0, Action.Call, 30n), A(2, 1, Action.Check, 0n), A(0, 1, Action.RaiseTo, 40n), A(2, 1, Action.Fold, 0n)], `h${i}`));
    }
    b.observe(record([A(0, 0, Action.RaiseTo, 30n)], 'h0')); // same key: ignored
    const p0 = b.style('p0');
    const p2 = b.style('p2');
    expect(b.raw('p0')!.hands).toBe(40);
    expect(p0.pfr).toBeGreaterThan(0.8);
    expect(p0.aggression).toBeGreaterThan(0.7);
    expect(p2.vpip).toBeGreaterThan(0.8);
    expect(p2.pfr).toBeLessThan(0.1);
    expect(p2.foldToBet).toBeGreaterThan(0.8);
    expect(b.style('stranger')).toEqual(POPULATION);
    expect(OpponentBook.fromJSON(JSON.parse(JSON.stringify(b.toJSON()))).style('p2')).toEqual(p2);
  });
});

describe('ranges', () => {
  it('board strength: the nuts on top, board cards excluded, draws raised on the flop', () => {
    const s = boardStrength(cards('Ks Qs 2d'));
    expect(s[idx('As Ad')]!).toBeLessThan(s[idx('Kh Kd')]!); // set of kings beats aces
    expect(s[idx('Kh Kd')]!).toBeGreaterThan(0.99);
    expect(s[idx('Ks 3c')]!).toBe(-1);
    expect(s[idx('Js Ts')]!).toBeGreaterThanOrEqual(0.6); // flush and straight draw
    expect(s[idx('7c 3h')]!).toBeLessThan(0.3);
  });

  it('a tight early open narrows to strong hands; a passive player who bets has it', () => {
    const pct = comboPercentiles();
    const w = fullRange([]);
    const tightStyle = { ...POPULATION, pfr: 0.1 };
    const open = replay(record([A(0, 0, Action.RaiseTo, 30n)]))[0]!;
    narrow(w, (i) => preflopLikelihood(open, tightStyle, pct[i]!, 0.65));
    expect(w[idx('As Ad')]!).toBeGreaterThan(0.9);
    expect(w[idx('7c 2d')]!).toBeLessThan(0.05);
    const board = cards('Kh 8d 3c');
    const st = boardStrength(board);
    const bet = replay(record([A(0, 0, Action.RaiseTo, 30n), A(2, 0, Action.Call, 30n), A(2, 1, Action.RaiseTo, 40n)]))[2]!;
    const passive = { ...POPULATION, aggression: 0.15 };
    const v = fullRange(board);
    narrow(v, (i) => postflopLikelihood(bet, passive, st[i]!));
    expect(v[idx('Kc Qd')]! / v[idx('9c 6h')]!).toBeGreaterThan(5);
    const sp = splitRange(fullRange(board), st, 0.5);
    expect(sp.fold).toBeGreaterThan(0.4);
    expect(sp.fold).toBeLessThan(0.6);
  });

  it('a raise over a bet means two pair or better, not one pair (live hand t#10 h#19)', () => {
    // SB raised, BB called; flop bet and call; the turn completes the flush; the caller raises
    // all-in over a pot-size bet. The raiser's range: mostly flushes, sets and two pair.
    const h: HandRecord = {
      key: 'h19',
      players: [0, 1, 2, 3].map((seat) => ({ seat, id: `p${seat}`, startStack: 2000n })),
      buttonSeat: 1,
      sbSeat: 2,
      bbSeat: 3,
      smallBlind: 10n,
      bigBlind: 20n,
      actions: [
        A(0, 0, Action.Call, 20n), A(1, 0, Action.Fold, 0n), A(2, 0, Action.RaiseTo, 80n), A(3, 0, Action.Call, 80n), A(0, 0, Action.Call, 80n),
        A(2, 1, Action.RaiseTo, 160n), A(3, 1, Action.Call, 160n), A(0, 1, Action.Fold, 0n),
        A(2, 2, Action.RaiseTo, 560n), A(3, 2, Action.RaiseTo, 1640n),
      ],
    };
    const board = cards('5d Qh 2d Td');
    const s = { street: Street.Turn, hole: cards('Th Tc'), board, seat: 2, hand: { ...h, board } } as unknown as Situation;
    const w = readRanges(s, new OpponentBook()).get(3)!;
    let total = 0;
    let onePair = 0;
    for (let i = 0; i < w.length; i++) {
      if (w[i]! <= 0) continue;
      total += w[i]!;
      const [a, b] = COMBOS[i]!;
      if (/pair/.test(readHand([a, b], board).what) && !/two pair/.test(readHand([a, b], board).what)) onePair += w[i]!;
    }
    expect(onePair / total).toBeLessThan(0.3); // a bet's threshold would leave about 0.6
    // The set is not a big favourite against that range.
    expect(equityVsWeights(cards('Th Tc') as [number, number], board, [w], 4000, seededRng(1))).toBeLessThan(0.6);
  });

  it('weighted equity agrees with plain equity for an untouched range', () => {
    const hole = cards('Ah Kd') as [number, number];
    const a = equityVsWeights(hole, [], [fullRange(hole)], 20000, seededRng(1));
    const b = equity(hole, [], [ANY], 20000, seededRng(2));
    expect(Math.abs(a - b)).toBeLessThan(0.015);
  });
});

describe('strong strategy', () => {
  /** Heads-up river spot: the strong bot (seat 0, button) is checked to with nothing. */
  function riverAir(_book?: OpponentBook): Situation {
    const hand = record([]);
    const h: HandRecord = {
      ...hand,
      players: [
        { seat: 0, id: 'me', startStack: 1000n },
        { seat: 1, id: 'villain', startStack: 1000n },
      ],
      buttonSeat: 0,
      sbSeat: 0,
      bbSeat: 1,
      actions: [A(0, 0, Action.Call, 10n), A(1, 0, Action.Check, 10n), A(1, 1, Action.Check, 0n), A(0, 1, Action.Check, 0n), A(1, 2, Action.Check, 0n), A(0, 2, Action.Check, 0n), A(1, 3, Action.Check, 0n)],
    };
    return {
      street: Street.River,
      hole: cards('7c 2d') as [number, number],
      board: cards('Kh Qd 9s 4h 3c'),
      smallBlind: 5n,
      bigBlind: 10n,
      pot: 20n,
      state: { currentBet: 0n, raiseIncrement: 10n, me: { streetAmount: 0n, stack: 990n, level: 0n, acted: false } },
      opponents: 1,
      isBigBlind: false,
      position: { players: 2, behind: 0, afterPostflop: 0, isButton: true, isSB: true, isBB: false, label: 'BTN' },
      seat: 0,
      hand: h,
    };
  }

  /** A book where `villain` showed `hands` hands of one habit when facing bets. */
  function bookWith(foldsToBets: boolean): OpponentBook {
    const b = new OpponentBook();
    for (let i = 0; i < 60; i++) {
      b.observe({
        ...record([], `v${i}`),
        players: [
          { seat: 0, id: 'x', startStack: 1000n },
          { seat: 1, id: 'villain', startStack: 1000n },
        ],
        buttonSeat: 0,
        sbSeat: 0,
        bbSeat: 1,
        actions: [A(0, 0, Action.Call, 10n), A(1, 0, Action.Check, 10n), A(1, 1, Action.Check, 0n), A(0, 1, Action.RaiseTo, 15n), A(1, 1, foldsToBets ? Action.Fold : Action.Call, foldsToBets ? 0n : 15n)],
      });
    }
    return b;
  }

  it('bluffs the river against a player who folds to bets, not against one who never does', () => {
    const bluffs = (b: OpponentBook) => {
      const st = createStrong(b);
      let n = 0;
      for (let i = 0; i < 40; i++) if (decide(st, riverAir(b), seededRng(i)).decision.action === Action.RaiseTo) n++;
      return n;
    };
    expect(bluffs(bookWith(false))).toBe(0);
    expect(bluffs(bookWith(true))).toBeGreaterThan(20);
  });

  it('reads the hand: an early open narrows the opener’s range', () => {
    // Six-handed, button 5, blinds 0 and 1: seat 2 opens first to act, seat 3 decides.
    const base = riverAir(new OpponentBook());
    const s: Situation = {
      ...base,
      street: Street.Preflop,
      board: [],
      seat: 3,
      hand: { ...record([A(2, 0, Action.RaiseTo, 30n)]), players: [0, 1, 2, 3, 4, 5].map((seat) => ({ seat, id: `p${seat}`, startStack: 1000n })), buttonSeat: 5, sbSeat: 0, bbSeat: 1 },
    };
    const w = readRanges(s, new OpponentBook()).get(2)!;
    expect(w[idx('As Ad')]!).toBeGreaterThan(20 * w[idx('8c 3d')]!);
    // Players who have not acted keep their whole range.
    expect(readRanges(s, new OpponentBook()).get(4)![idx('8c 3d')]).toBe(1);
  });

  it('plays legal hands in simulated games of 2..9 players', () => {
    const st = createStrong();
    const r = seededRng(8);
    for (let i = 0; i < 120; i++) {
      const n = 2 + (i % 8);
      const deck = Array.from({ length: 52 }, (_, k) => k + 1).sort(() => r() - 0.5);
      // playHand throws on an illegal decision.
      const res = playHand({ seats: Array.from({ length: n }, (_, k) => ({ strategy: st, stack: 300n + BigInt(Math.floor(r() * 3000)), id: `p${k}` })), button: i % n, smallBlind: 10n, bigBlind: 20n, deck, rng: r });
      expect(res.delta.reduce((a, b) => a + b, 0n)).toBe(0n);
      st.observe(res.record);
    }
    expect(st.book.size).toBe(9);
  });

  it('beats a calling station and a random bot heads-up', () => {
    for (const weak of ['sim-station', 'sim-random'] as const) {
      const m = runMatch({ players: ['strong-exploit', weak], deals: 120, seed: 5 });
      expect(m.rows.find((x) => x.strategy === 'strong-exploit')!.bbPer100).toBeGreaterThan(0);
    }
  });

  it('every decision is legal in random spots without history (falls back to middle)', () => {
    const st = createStrong();
    const s = riverAir(new OpponentBook());
    const { hand: _h, ...noHistory } = s;
    void _h;
    expect(isLegal(decide(st, noHistory, seededRng(1)).decision, s.state)).toBe(true);
  });
});
