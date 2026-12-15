// SPDX-License-Identifier: MIT OR Apache-2.0
// Quorum check (THREAT_MODEL §4.5): endpoints that agree with the inputs count, a lying or lagging
// endpoint does not, and fewer confirmations than the quorum stop the computation.
import { describe, expect, it } from 'vitest';
import { mockHand, mockTable, ob } from './mock';
import { quorumConfirm, QuorumError, type CriticalInputs } from './quorum';
import { HandState, ObligationKind, RedealStep, ZERO_POINT, type ChainPoint, type HandView, type Obligation, type RedealView, type TableView } from './types';
import { crypto, toChainPoint } from '../protocol/crypto';

const g = crypto();
const P = (k: bigint) => g.mulG(k);

const CORE = '0x00000000000000000000000000000000000000cc' as const;
const A = '0x00000000000000000000000000000000000000a1' as const;
const B = '0x00000000000000000000000000000000000000b2' as const;

interface View {
  hand: HandView;
  obligations: Obligation[];
  table: TableView;
  c1: Record<number, ChainPoint>;
  redeal?: Partial<RedealView>;
  fail?: boolean;
}

function fakeClient(v: View) {
  return {
    async getBlockNumber() {
      if (v.fail) throw new Error('HTTP 429');
      return 100n;
    },
    async readContract({ functionName, args }: { functionName: string; args: readonly unknown[] }) {
      switch (functionName) {
        case 'handView':
          return v.hand;
        case 'obligations':
          return v.obligations;
        case 'tableView':
          return v.table;
        case 'redealView':
          return { deckGen: 0, step: 0, holders: 0, targets: 0, passStart: 0, passEnd: 0, cleanMask: 0, candC1: [], candC2: [], holeH1: [], holeH2: [], pairS1: [], pairZ: [], ...v.redeal };
        case 'card':
          return [v.c1[Number(args[1])], ZERO_POINT, ZERO_POINT, 0, 0];
        default:
          throw new Error(functionName);
      }
    },
  } as never;
}

const hand = mockHand(HandState.Reveal, [0, 1], { handId: 5n });
const honest: View = {
  hand,
  obligations: [ob(0, ObligationKind.StreetShares, { cardMask: (1n << 5n) | (1n << 6n) | (1n << 7n) })],
  table: mockTable([A, B]),
  c1: { 5: toChainPoint(P(11n)), 6: toChainPoint(P(13n)), 7: toChainPoint(P(15n)) },
};
const inputs: CriticalInputs = {
  tableId: 1n,
  hand,
  obligation: { seat: 0, kind: ObligationKind.StreetShares },
  cards: [
    { index: 5, c1: P(11n) },
    { index: 6, c1: P(13n) },
    { index: 7, c1: P(15n) },
  ],
};

describe('quorumConfirm', () => {
  it('two agreeing endpoints confirm', async () => {
    await expect(quorumConfirm({ clients: [fakeClient(honest), fakeClient(honest)], core: CORE })(inputs)).resolves.toBeUndefined();
  });

  it('a lying endpoint does not count; another honest one completes the quorum', async () => {
    const liar = fakeClient({ ...honest, c1: { ...honest.c1, 6: toChainPoint(P(99n)) } });
    const seen: string[] = [];
    const q = quorumConfirm({ clients: [liar, fakeClient(honest), fakeClient(honest)], core: CORE, onDisagree: (_, r) => seen.push(r) });
    await expect(q(inputs)).resolves.toBeUndefined();
    expect(seen).toEqual(['c1 of card 6 differs']);
  });

  it('inputs from a liar are never confirmed by honest endpoints', async () => {
    const forged: CriticalInputs = { ...inputs, obligation: { seat: 0, kind: ObligationKind.ShowdownReveal } };
    const q = quorumConfirm({ clients: [fakeClient(honest), fakeClient(honest)], core: CORE });
    await expect(q(forged)).rejects.toBeInstanceOf(QuorumError);
    const wrongState: CriticalInputs = { ...inputs, hand: { ...hand, state: HandState.Showdown } };
    await expect(q(wrongState)).rejects.toThrow(/state/);
  });

  it('a single endpoint is not a quorum unless allowed (local node)', async () => {
    await expect(quorumConfirm({ clients: [fakeClient(honest)], core: CORE })(inputs)).rejects.toThrow(/1 of 2/);
    await expect(quorumConfirm({ clients: [fakeClient(honest)], core: CORE, allowFewer: true })(inputs)).resolves.toBeUndefined();
  });

  it('failing endpoints are skipped; too few confirmations throw', async () => {
    const down = fakeClient({ ...honest, fail: true });
    await expect(quorumConfirm({ clients: [down, fakeClient(honest), fakeClient(honest)], core: CORE })(inputs)).resolves.toBeUndefined();
    await expect(quorumConfirm({ clients: [down, fakeClient(honest)], core: CORE })(inputs)).rejects.toThrow(/429/);
  });

  it('the deck key, the holders and the designated contender of the hand are compared', async () => {
    const q = quorumConfirm({ clients: [fakeClient(honest), fakeClient(honest)], core: CORE });
    await expect(q({ ...inputs, hand: { ...hand, J: toChainPoint(P(3n)) } })).rejects.toThrow(/deck key J/);
    await expect(q({ ...inputs, hand: { ...hand, deckGen: 1 } })).rejects.toThrow(/deck generation/);
    await expect(q({ ...inputs, hand: { ...hand, designating: true, designatedSeat: 1 } })).rejects.toThrow(/designated contender/);
    const notHolder = { ...hand, players: hand.players.map((p, i) => (i === 1 ? { ...p, holder: false } : p)) };
    await expect(q({ ...inputs, hand: notHolder })).rejects.toThrow(/status of seat 1/);
  });

  it('exclusion openings: the candidates of the obligation and every S1 are compared (§9.3)', async () => {
    const redealHand = mockHand(HandState.Redeal, [0, 1], { handId: 5n, redealStep: RedealStep.Open, passStart: 0, passEnd: 2 });
    const pairS1 = [P(21n), P(22n), P(23n), P(24n)].map(toChainPoint);
    const view: View = {
      ...honest,
      hand: redealHand,
      obligations: [ob(0, ObligationKind.Open, { cardMask: 0b11n })],
      redeal: { step: RedealStep.Open, targets: 2, passStart: 0, passEnd: 2, pairS1 },
    };
    const open: CriticalInputs = {
      tableId: 1n,
      hand: redealHand,
      obligation: { seat: 0, kind: ObligationKind.Open, candidates: [0, 1] },
      cards: [],
      pairs: [21n, 22n, 23n, 24n].map((k, entry) => ({ entry, S1: P(k) })),
    };
    const q = quorumConfirm({ clients: [fakeClient(view), fakeClient(view)], core: CORE });
    await expect(q(open)).resolves.toBeUndefined();
    await expect(q({ ...open, pairs: [{ entry: 2, S1: P(99n) }] })).rejects.toThrow(/S1 of pair 2/);
    await expect(q({ ...open, pairs: [{ entry: 7, S1: P(21n) }] })).rejects.toThrow(/S1 of pair 7/);
    // A candidate the seat no longer owes (already opened) is not confirmed.
    await expect(q({ ...open, obligation: { seat: 0, kind: ObligationKind.Open, candidates: [2] } })).rejects.toThrow(/obligation/);
    await expect(q({ ...open, obligation: { seat: 0, kind: ObligationKind.Blind, candidates: [0] } })).rejects.toThrow(/obligation/);
  });

  it('hole re-encryption of a folded holder: an obligation without a card mask, the own hole cards\' c1 compared (§9.2)', async () => {
    // Seat 1 folded before the failure and still holds the new deck: it re-encrypts its hole cards 1 and 3.
    const base = mockHand(HandState.Redeal, [0, 1], { handId: 5n, deckGen: 1, redealStep: RedealStep.Reencrypt });
    const redealHand = { ...base, players: base.players.map((p, i) => (i === 1 ? { ...p, folded: true } : p)) };
    const view: View = {
      ...honest,
      hand: redealHand,
      // The core lists the re-encryption with cardMask 0 (it owes no shares).
      obligations: [ob(0, ObligationKind.Reencrypt, { fulfilled: true }), ob(1, ObligationKind.Reencrypt)],
      c1: { 1: toChainPoint(P(31n)), 3: toChainPoint(P(33n)) },
    };
    const reenc: CriticalInputs = {
      tableId: 1n,
      hand: redealHand,
      obligation: { seat: 1, kind: ObligationKind.Reencrypt },
      cards: [
        { index: 1, c1: P(31n) },
        { index: 3, c1: P(33n) },
      ],
    };
    const q = quorumConfirm({ clients: [fakeClient(view), fakeClient(view)], core: CORE });
    await expect(q(reenc)).resolves.toBeUndefined();
    await expect(q({ ...reenc, cards: [{ index: 1, c1: P(99n) }] })).rejects.toThrow(/c1 of card 1/);
    // Fulfilled already (seat 0), or another step.
    await expect(q({ ...reenc, obligation: { seat: 0, kind: ObligationKind.Reencrypt } })).rejects.toThrow(/obligation/);
    await expect(q({ ...reenc, hand: { ...redealHand, redealStep: RedealStep.Shuffle } })).rejects.toThrow(/redeal step/);
  });
});
