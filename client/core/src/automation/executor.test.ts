// SPDX-License-Identifier: MIT OR Apache-2.0
// Executor argument building with the in-thread prover (real Σ proofs and shuffle rounds): the call
// layouts of PROTOCOL §6, the deck-chain guard, the shuffle rounds prepared ahead, the local
// guards of THREAT_MODEL §4.5, and the steps of a new deck after a community failure (§9).
import { encodeAbiParameters, encodeEventTopics, type Log } from 'viem';
import { describe, expect, it } from 'vitest';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import type { CardSnapshot } from '../chain/source';
import { defaultParams, mockHand, mockTable } from '../chain/mock';
import { Action, BotKind, HandState, ObligationKind, RedealStep, Street, TableMode, ZERO_POINT, type ChainPoint, type HandView, type RedealView, type ShareBatch, type TableView } from '../chain/types';
import { D0, O, R, type Point } from '../protocol/constants';
import { crypto, fromChainPoint, toChainPoint } from '../protocol/crypto';
import { proofContext } from '../protocol/ctx';
import { communityIndices } from '../protocol/cards';
import { deckToChain, initialDeck } from '../protocol/deck';
import { escrowHash, lagrangeCoefficient, parseEscrow, rosterIndexToSlot, shareCommitment, sharingPoint, type ChainKeyEscrow } from '../protocol/escrow';
import { checkKeyProof, type ChainKeyProof } from '../protocol/keyproof';
import type { HandKeySet } from '../protocol/keys';
import { randomScalar } from '../protocol/random';
import { checkBlinds, checkOpenings, checkReencryption, exclusionDifferences, exclusionTargets, reencryptHoleCards, type ChainBlindProof, type ChainReencProof } from '../protocol/redeal';
import { checkShareBatch, type ChainDleqProof } from '../protocol/shares';
import { checkShuffle, deckHashOfChain, prepareShuffle, proveShuffle } from '../protocol/shuffle';
import { LocalProver } from '../prover/local';
import type { JobKind, Prover, ProverJob } from '../prover/types';
import { ShufflePrecomputer, prepareRounds, roundKeyFor } from './precompute';
import type { CriticalInputs } from '../chain/quorum';
import { BlockedActionError, buildCall, buildFoldCall, buildJoinCall, buildShuffleCall, isBenignRace, type ExecutorContext } from './executor';
import { handKeyCheck, keySubmittedEvents, previousDeck, receivedEscrowShares, redealRoundEvents, shuffleRoundEvents } from './local';

const c = crypto();
/** The keys of a strict hand: the hand key alone. */
const strictKeys = (sk: bigint): HandKeySet => ({ hand: { sk, pk: c.mulG(sk) }, board: null });
/** The keys of a resilient hand: hand key `sk`, board key `bk` (PROTOCOL §1). */
const resilientKeys = (sk: bigint, bk: bigint): HandKeySet => ({ hand: { sk, pk: c.mulG(sk) }, board: { sk: bk, pk: c.mulG(bk) } });
/** The `HandKeys` argument of submitKey and submitNextKey (§6.1). */
type KeysArg = { pk: ChainPoint; pkProof: ChainKeyProof; bpk: ChainPoint; bpkProof: ChainKeyProof; escrow: ChainKeyEscrow };
const TABLE = { chainId: 31337n, core: '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const, owner: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const };

/** The in-thread prover, recording the job kinds it ran. */
function recProver(fail?: (kind: JobKind) => boolean): Prover & { calls: JobKind[] } {
  const local = new LocalProver();
  const calls: JobKind[] = [];
  return {
    calls,
    run<J extends ProverJob>(job: J) {
      calls.push(job.kind);
      if (fail?.(job.kind)) return Promise.reject(new Error('worker crashed'));
      return local.run(job);
    },
  };
}

/** A table view whose seats 0..n-1 have distinct owners. */
function tableWith(n: number): TableView {
  const owners = Array.from({ length: n }, (_, i) => `0x${(0xa1 + i).toString(16).padStart(40, '0')}` as const);
  return mockTable(owners, {}, defaultParams({ maxSeats: Math.max(2, n) }));
}

function shuffleHand(n: number, over: Partial<HandView> = {}) {
  const J = c.mulG(randomScalar());
  const hand = mockHand(HandState.Shuffle, Array.from({ length: n }, (_, i) => i), { J: toChainPoint(J), deckChain: D0, shuffleRound: 0, ...over });
  const tableView = tableWith(n);
  return { J, hand, tableView };
}

const shuffleCtx = (tableView: TableView, tableId: bigint, handId: bigint, seat: number) =>
  proofContext({ domain: 'shuffle', chainId: TABLE.chainId, core: TABLE.core, tableId, handId, seat, owner: tableView.seats[seat]!.owner });

describe('shuffle calls (PROTOCOL §2.4, §6.2)', () => {
  it('round 0: submitShuffle(tableId, deckIn = deck_0, deckOut, proof) with a valid proof for the seat\'s context', async () => {
    const { J, hand, tableView } = shuffleHand(3);
    const prover = recProver();
    const call = await buildShuffleCall({ crypto: c, prover, hand, table: TABLE, tableView }, 5n, 0, false);
    expect(call.functionName).toBe('submitShuffle');
    const [tableId, deckIn, deckOut, proof] = call.args as [bigint, ChainPoint[], ChainPoint[], `0x${string}`];
    expect(tableId).toBe(5n);
    expect(deckHashOfChain(deckIn)).toBe(D0);
    expect(deckOut).toHaveLength(104);
    expect((proof.length - 2) / 2).toBe(6080);
    expect(checkShuffle(shuffleCtx(tableView, 5n, hand.handId, 0), J, deckIn, deckOut, proof)).toBe(true);
    expect(checkShuffle(shuffleCtx(tableView, 5n, hand.handId, 1), J, deckIn, deckOut, proof)).toBe(false);
    // Without a precomputer the round prepares its deck-independent part first.
    expect(prover.calls).toEqual(['shufflePrep', 'shuffle']);
  });

  it('last round: submitShuffleLast from the previous deck', async () => {
    const { J, hand: h0, tableView } = shuffleHand(2);
    const prev = proveShuffle(shuffleCtx(tableView, 5n, h0.handId, 0), deckToChain(initialDeck(c)), prepareShuffle(J)).deck;
    const hand = { ...h0, shuffleRound: 1, deckChain: deckHashOfChain(prev) };
    const call = await buildShuffleCall({ crypto: c, prover: recProver(), hand, table: TABLE, tableView, previousDeck: prev }, 5n, 1, true);
    expect(call.functionName).toBe('submitShuffleLast');
    expect(call.args[1]).toEqual(prev);
    expect(checkShuffle(shuffleCtx(tableView, 5n, hand.handId, 1), J, prev, call.args[2] as ChainPoint[], call.args[3] as `0x${string}`)).toBe(true);
    await expect(buildShuffleCall({ crypto: c, prover: recProver(), hand, table: TABLE, tableView, previousDeck: prev }, 5n, 1, false)).rejects.toThrow(/last/);
  });

  it('refuses an input deck that does not hash to the deck chain, without consuming a prepared round', async () => {
    const { hand, tableView } = shuffleHand(2, { deckChain: `0x${'12'.repeat(32)}` });
    const prover = recProver();
    await expect(buildShuffleCall({ crypto: c, prover, hand, table: TABLE, tableView }, 1n, 0, false)).rejects.toThrow(/deck chain/);
    expect(prover.calls).toHaveLength(0);
  });

  it('uses the round prepared ahead: only the deck-dependent part in the turn, each prepared round once', async () => {
    const { hand, tableView } = shuffleHand(3);
    const prover = recProver();
    const rounds = new ShufflePrecomputer(prover);
    const key = roundKeyFor(hand, 5n, hand.players[0]!.seat)!;
    rounds.prepare(roundKeyFor(hand, 5n, hand.players[2]!.seat)!); // another seat's round is not used for round 0
    rounds.prepare(key);
    rounds.prepare(key); // idempotent
    expect(rounds.has(key)).toBe(true);
    await buildShuffleCall({ crypto: c, prover, hand, table: TABLE, tableView, rounds }, 5n, 0, false);
    expect(prover.calls).toEqual(['shufflePrep', 'shufflePrep', 'shuffle']);
    expect(rounds.has(key)).toBe(false); // taken once
    // A retry of the round draws a new one.
    await buildShuffleCall({ crypto: c, prover, hand, table: TABLE, tableView, rounds }, 5n, 0, false);
    expect(prover.calls.slice(3)).toEqual(['shufflePrep', 'shuffle']);
  });

  it('a taken round is not prepared again while it runs; the next hand drops the tombstone', async () => {
    const { hand, tableView } = shuffleHand(3, { handId: 3n });
    const prover = recProver();
    const rounds = new ShufflePrecomputer(prover);
    const seats = hand.players.map((p) => p.seat);
    prepareRounds(rounds, hand, 5n, seats);
    const call = buildShuffleCall({ crypto: c, prover, hand, table: TABLE, tableView, rounds }, 5n, 0, false);
    prepareRounds(rounds, hand, 5n, seats); // the snapshot loop while round 0 runs
    prepareRounds(rounds, hand, 5n, seats);
    await call;
    expect(prover.calls).toEqual(['shufflePrep', 'shufflePrep', 'shufflePrep', 'shuffle']);
    const next = { ...hand, handId: 4n };
    prepareRounds(rounds, next, 5n, [seats[0]!]);
    expect(rounds.has(roundKeyFor(next, 5n, seats[0]!)!)).toBe(true);
    expect(rounds.has(roundKeyFor(hand, 5n, seats[1]!)!)).toBe(false);
  });

  it('a failed background preparation is replaced by a fresh one in the turn', async () => {
    const { hand, tableView } = shuffleHand(2);
    let failures = 1;
    const prover = recProver((k) => k === 'shufflePrep' && failures-- > 0);
    const rounds = new ShufflePrecomputer(prover);
    rounds.prepare(roundKeyFor(hand, 1n, hand.players[0]!.seat)!);
    const call = await buildShuffleCall({ crypto: c, prover, hand, table: TABLE, tableView, rounds }, 1n, 0, false);
    expect(call.functionName).toBe('submitShuffle');
    expect(rounds.stats.failed).toBe(1);
  });

  it('roundKeyFor: only in Shuffle, only for rounds not yet submitted; retain drops other hands', () => {
    const { hand: base } = shuffleHand(3, { handId: 7n, shuffleRound: 1 });
    const seats = base.players.map((p) => p.seat);
    expect(roundKeyFor(base, 1n, seats[0]!)).toBeNull();
    expect(roundKeyFor(base, 1n, seats[1]!)).not.toBeNull();
    expect(roundKeyFor(base, 1n, seats[2]!)?.handId).toBe(7n);
    expect(roundKeyFor(base, 1n, 8)).toBeNull();
    expect(roundKeyFor({ ...base, state: HandState.KeyGen }, 1n, seats[2]!)).toBeNull();
    const rounds = new ShufflePrecomputer(recProver());
    rounds.prepare(roundKeyFor(base, 1n, seats[2]!)!);
    rounds.retain([{ tableId: 1n, handId: 8n }]);
    expect(rounds.has(roundKeyFor(base, 1n, seats[2]!)!)).toBe(false);
  });
});

describe('previous deck from ShuffleRound events (§6.2)', () => {
  function shuffleLog(handId: bigint, round: number, deck: ChainPoint[]): Log {
    const topics = encodeEventTopics({ abi: iTrustPokerAbi, eventName: 'ShuffleRound', args: { tableId: 1n, handId, round } });
    const data = encodeAbiParameters(
      [{ type: 'tuple[104]', components: [{ name: 'xHi', type: 'uint256' }, { name: 'xLo', type: 'uint256' }, { name: 'yHi', type: 'uint256' }, { name: 'yLo', type: 'uint256' }] }],
      [deck as never],
    );
    return { topics, data } as unknown as Log;
  }

  it('valid when the event deck hashes to the deck chain; mismatch; unavailable', () => {
    const J = c.mulG(randomScalar());
    const d1 = proveShuffle(`0x${'00'.repeat(32)}`, deckToChain(initialDeck(c)), prepareShuffle(J)).deck;
    const events = shuffleRoundEvents([shuffleLog(4n, 0, d1)]);
    expect(events).toHaveLength(1);
    expect(events[0]!.deck).toEqual(d1);
    const hand = mockHand(HandState.Shuffle, [0, 1, 2], { handId: 4n, shuffleRound: 1, deckChain: deckHashOfChain(d1) });
    expect(previousDeck(hand, events)).toEqual({ status: 'valid', deck: d1 });
    expect(previousDeck({ ...hand, deckChain: D0 }, events).status).toBe('mismatch');
    expect(previousDeck({ ...hand, handId: 5n }, events).status).toBe('unavailable');
    expect(previousDeck({ ...hand, shuffleRound: 0 }, events).status).toBe('valid');
  });
});

describe('keys, shares and the local guards', () => {
  const base = { key: 'k', tableId: 2n, handId: 1n, reason: '' };
  const ctx0 = () => ({ crypto: c, prover: recProver(), hand: mockHand(HandState.KeyGen, [0, 1]) });

  it('startHand / settle; benign races', async () => {
    expect(await buildCall(ctx0(), { ...base, type: 'startHand' })).toEqual({ functionName: 'startHand', args: [2n] });
    expect(await buildCall(ctx0(), { ...base, type: 'settle' })).toEqual({ functionName: 'settle', args: [2n] });
    expect(isBenignRace({ ...base, type: 'settle' }, 'WrongState')).toBe(true);
    expect(isBenignRace({ ...base, type: 'settle' }, 'InvalidProof')).toBe(false);
    // PROTOCOL §6.11: a share sent in the block that opened the phases; the next one draws.
    expect(isBenignRace({ ...base, type: 'submitShares', seat: 0, kind: ObligationKind.StreetShares, cards: [5] }, 'DesignationPending')).toBe(true);
    expect(isBenignRace({ ...base, type: 'submitShares', seat: 0, kind: ObligationKind.StreetShares, cards: [5] }, 'InvalidProof')).toBe(false);
    expect(isBenignRace({ ...base, type: 'submitRecoveryShares', seat: 0, cards: [7] }, 'DesignationPending')).toBe(true);
    expect(isBenignRace({ ...base, type: 'complainEscrow', seat: 0, dealerSeat: 1, complaintHandId: 1n, prepared: false }, 'WrongState')).toBe(true);
    expect(isBenignRace({ ...base, type: 'complainEscrow', seat: 0, dealerSeat: 1, complaintHandId: 1n, prepared: false }, 'InvalidComplaint')).toBe(false);
  });

  it('without a hand key or an escrow share, key, share and recovery actions are blocked', async () => {
    await expect(buildCall({ ...ctx0(), table: TABLE }, { ...base, type: 'submitKey', seat: 0 })).rejects.toBeInstanceOf(BlockedActionError);
    await expect(buildCall(ctx0(), { ...base, type: 'submitShares', seat: 0, kind: 2, cards: [1] })).rejects.toBeInstanceOf(BlockedActionError);
    const rec = mockHand(HandState.Reveal, [0, 1, 2], { resilient: true, recoveredSeat: 1, players: mockHand(HandState.Reveal, [0, 1, 2]).players.map((p) => (p.seat === 1 ? { ...p, folded: true, penalized: true } : p)) });
    await expect(buildCall({ ...ctx0(), hand: rec }, { ...base, type: 'submitRecoveryShares', seat: 0, cards: [7] })).rejects.toThrow(/escrow share/);
  });

  it('submitKey(tableId, keys) of a strict hand: pk with a hand-domain proof of the owner, bpk = O, no escrow', async () => {
    const sk = randomScalar();
    const hand = mockHand(HandState.KeyGen, [0, 3], { handId: 6n });
    const prover = recProver();
    const call = await buildCall({ crypto: c, prover, hand, handKeys: strictKeys(sk), table: TABLE }, { ...base, type: 'submitKey', seat: 3 });
    expect(call.functionName).toBe('submitKey');
    expect(call.args).toHaveLength(2);
    expect(call.args[0]).toBe(2n);
    const keys = call.args[1] as KeysArg;
    expect(keys.pk).toEqual(toChainPoint(c.mulG(sk)));
    expect(keys.bpk).toEqual(ZERO_POINT);
    expect(keys.escrow).toEqual({ A: [], ct: [] });
    expect(prover.calls).toEqual([]);
    expect(checkKeyProof(proofContext({ domain: 'hand', ...TABLE, tableId: 2n, handId: 6n, seat: 3 }), c.mulG(sk), keys.pkProof)).toBe(true);
    expect(checkKeyProof(proofContext({ domain: 'hand', ...TABLE, tableId: 2n, handId: 6n, seat: 0 }), c.mulG(sk), keys.pkProof)).toBe(false);
  });

  it('submitShares: 16 hole cards of nine players in one batch, d = sk·c1, proof valid', async () => {
    const sk = randomScalar();
    const prover = recProver();
    const c1 = new Map(Array.from({ length: 26 }, (_, i) => [i, c.mulG(BigInt(i + 100))] as const));
    const others = Array.from({ length: 18 }, (_, i) => i).filter((i) => i !== 0 && i !== 9);
    const call = await buildCall(
      { crypto: c, prover, hand: mockHand(HandState.DealHole, [0, 1, 2, 3, 4, 5, 6, 7, 8]), handKeys: strictKeys(sk), readC1: async (i) => c1.get(i)! },
      { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: others },
    );
    const batches = call.args[1] as ShareBatch[];
    expect(batches.map((b) => b.cards.length)).toEqual([16]);
    expect(prover.calls).toEqual(['shares']);
    expect(batches[0]!.d[0]).toEqual(toChainPoint(c.mul(c1.get(1)!, sk)));
    expect(checkShareBatch(c.mulG(sk), others.map((i) => c1.get(i)!), batches[0]!)).toBe(true);
  });

  describe('THREAT_MODEL §4.5: no share of an own hole card outside the showdown', () => {
    const sk = 777n;
    const c1 = () => new Map<number, Point>(Array.from({ length: 14 }, (_, i) => [i, c.mulG(BigInt(i + 100))] as const));
    const ctx = (hand: HandView, read: Map<number, Point>, over: Partial<ExecutorContext> = {}): ExecutorContext => ({
      crypto: c,
      prover: recProver(),
      hand,
      handKeys: strictKeys(sk),
      readC1: async (i) => read.get(i)!,
      ...over,
    });

    it('refuses own hole indices in DealHole', async () => {
      await expect(
        buildCall(ctx(mockHand(HandState.DealHole, [0, 1]), c1()), { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [1, 2] }),
      ).rejects.toThrow(/refused/);
    });

    it('refuses an own hole card read under another index (forged card().c1)', async () => {
      const read = c1();
      read.set(1, read.get(0)!);
      await expect(
        buildCall(ctx(mockHand(HandState.DealHole, [0, 1]), read), { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [1, 3] }),
      ).rejects.toThrow(/own hole card/);
      const own = [read.get(0)!, read.get(2)!];
      const liar = c1();
      liar.set(0, c.mulG(999n));
      liar.set(1, own[0]!);
      await expect(
        buildCall(ctx(mockHand(HandState.DealHole, [0, 1]), liar, { ownHoleC1: own }), { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [1, 3] }),
      ).rejects.toThrow(/own hole card/);
    });

    it('refuses a forged showdown reveal mid-hand and an identity c1', async () => {
      await expect(
        buildCall(ctx(mockHand(HandState.Bet, [0, 1]), c1()), { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.ShowdownReveal, cards: [0, 2] }),
      ).rejects.toThrow(/refused/);
      const read = c1();
      read.set(5, c.O);
      await expect(
        buildCall(ctx(mockHand(HandState.Reveal, [0, 1]), read), { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.StreetShares, cards: [5, 6, 7] }),
      ).rejects.toThrow(/not a valid deck point/);
    });

    it('reveals own hole cards at the showdown, after the quorum confirmed them', async () => {
      const seen: unknown[] = [];
      const call = await buildCall(
        ctx(mockHand(HandState.Showdown, [0, 1]), c1(), { confirmInputs: async (x) => void seen.push(x) }),
        { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.ShowdownReveal, cards: [0, 2] },
      );
      expect(call.functionName).toBe('submitShares');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ obligation: { seat: 0, kind: ObligationKind.ShowdownReveal }, cards: [{ index: 0 }, { index: 2 }] });
    });

    it('a failed quorum check stops the computation before any share', async () => {
      const prover = recProver();
      await expect(
        buildCall(ctx(mockHand(HandState.Reveal, [0, 1]), c1(), { prover, confirmInputs: async () => Promise.reject(new Error('not confirmed')) }), {
          ...base,
          type: 'submitShares',
          seat: 0,
          kind: ObligationKind.StreetShares,
          cards: [5, 6, 7],
        }),
      ).rejects.toThrow(/not confirmed/);
      expect(prover.calls).toHaveLength(0);
    });

    it('a fold names its turn and releases exactly the unrevealed community cards', async () => {
      const hand = mockHand(HandState.Bet, [0, 1], { handId: 9n, street: Street.Flop, currentBet: 40n, toAct: 0, board: [17, 30, 44, 0, 0] });
      const call = await buildFoldCall(ctx(hand, c1()), 2n, 0);
      expect(call.args.slice(0, 6)).toEqual([2n, 9n, 1, 40n, Action.Fold, 0n]);
      expect((call.args[6] as ShareBatch[]).flatMap((b) => b.cards)).toEqual([9, 11]);
      await expect(buildFoldCall(ctx({ ...hand, toAct: 1 }, c1()), 2n, 0)).rejects.toThrow(/turn/);
    });

    it('a fold releases the current deck: after a new deck its cards (§6.5, §9)', async () => {
      // The community cards of the new deck replaced those of the first deck at the same indices.
      const hand = mockHand(HandState.Bet, [0, 1, 2], { handId: 9n, street: Street.Turn, toAct: 0, deckGen: 1, board: [17, 30, 44, 9, 0] });
      const fresh = c1();
      fresh.set(13, c.mulG(4242n));
      const call = await buildFoldCall(ctx(hand, fresh), 2n, 0);
      const [batch] = call.args[6] as ShareBatch[];
      expect(batch!.cards).toEqual([13]);
      expect(batch!.d[0]).toEqual(toChainPoint(c.mul(c.mulG(4242n), sk)));
      // A seat that holds no share of the current deck folds without a release.
      const noShare = { ...hand, players: hand.players.map((p) => (p.seat === 0 ? { ...p, holder: false } : p)) };
      expect((await buildFoldCall(ctx(noShare, fresh), 2n, 0)).args[6]).toEqual([]);
    });
  });

  it('hand-key check: the hand key, in a resilient hand the board key too', () => {
    const keys = strictKeys(5n);
    const hand = mockHand(HandState.DealHole, [0, 1]);
    const withPk = { ...hand, players: hand.players.map((p, i) => (i === 0 ? { ...p, pk: toChainPoint(c.mulG(5n)) } : p)) };
    expect(handKeyCheck(withPk, 0, keys)).toBe(true);
    expect(handKeyCheck(withPk, 0, strictKeys(6n))).toBe(false);
    expect(handKeyCheck(withPk, null, keys)).toBeNull();
    expect(handKeyCheck(withPk, 0, null)).toBeNull();
    expect(handKeyCheck(mockHand(HandState.KeyGen, [0, 1], { players: [] }), 0, keys)).toBeNull();
    const both = { ...withPk, resilient: true, players: withPk.players.map((p, i) => (i === 0 ? { ...p, bpk: toChainPoint(c.mulG(7n)) } : p)) };
    expect(handKeyCheck(both, 0, resilientKeys(5n, 7n))).toBe(true);
    expect(handKeyCheck(both, 0, resilientKeys(5n, 8n))).toBe(false);
    expect(handKeyCheck(both, 0, keys)).toBe(false); // no board key derived
    expect(handKeyCheck({ ...withPk, resilient: true }, 0, resilientKeys(5n, 7n))).toBe(false); // bpk = O on chain
  });
});

describe('join (direct mode)', () => {
  it('join(tableId, seat, buyIn, botKind, encPk, key proof, inviteSig, zero grant, empty grantSig)', async () => {
    const join = iTrustPokerAbi.find((x) => x.type === 'function' && x.name === 'join') as { inputs: readonly unknown[] };
    expect(join.inputs).toHaveLength(9);
    const sk = randomScalar();
    const call = await buildJoinCall({ crypto: c, prover: recProver() }, { tableId: 4n, seat: 2, buyIn: 100n, seatKey: { sk, pk: c.mulG(sk) }, table: TABLE, inviteSig: '0x' });
    expect(call.functionName).toBe('join');
    expect(call.args).toHaveLength(9);
    expect(call.args.slice(0, 5)).toEqual([4n, 2, 100n, BotKind.None, toChainPoint(c.mulG(sk))]);
    expect(call.args[6]).toBe('0x');
    expect(call.args[7]).toEqual({ owner: '0x0000000000000000000000000000000000000000', session: '0x0000000000000000000000000000000000000000', tableId: 0n, maxLock: 0n, expiry: 0n, salt: 0n });
    expect(call.args[8]).toBe('0x');
    // PROTOCOL §4.2: a seat-domain key proof (handId 0) of the seat's owner.
    expect(checkKeyProof(proofContext({ domain: 'seat', ...TABLE, tableId: 4n, handId: 0n, seat: 2 }), c.mulG(sk), call.args[5] as ChainKeyProof)).toBe(true);
    expect(checkKeyProof(proofContext({ domain: 'hand', ...TABLE, tableId: 4n, handId: 0n, seat: 2 }), c.mulG(sk), call.args[5] as ChainKeyProof)).toBe(false);
  });

  it('a bot declares its kind (PROTOCOL §4.2)', async () => {
    const sk = randomScalar();
    const call = await buildJoinCall({ crypto: c, prover: recProver() }, { tableId: 4n, seat: 1, buyIn: 100n, botKind: BotKind.Strong, seatKey: { sk, pk: c.mulG(sk) }, table: TABLE, inviteSig: '0x' });
    expect(call.args[3]).toBe(BotKind.Strong);
  });
});

describe('resilient hands (PROTOCOL §6.13, §8.11)', () => {
  const base = { key: 'k', tableId: 3n, handId: 4n, reason: '' };

  function setup() {
    const encSk = [randomScalar(), randomScalar(), randomScalar()];
    const owners = encSk.map((_, i) => `0x${(0xa1 + i).toString(16).padStart(40, '0')}` as const);
    const tv0 = mockTable(owners, {}, defaultParams({ maxSeats: 3, mode: TableMode.Resilient }));
    const tableView = { ...tv0, seats: tv0.seats.map((s, i) => (i < 3 ? { ...s, encPk: toChainPoint(c.mulG(encSk[i]!)) } : s)) };
    const hand = mockHand(HandState.KeyGen, [0, 1, 2], { handId: 4n, resilient: true });
    const escrowCtx = { chainId: TABLE.chainId, core: TABLE.core, tableId: 3n, table: tableView };
    return { encSk, tableView, hand, escrowCtx };
  }

  /** The table view with seat `seat` owned by the tab's owner (the escrow context of its key). */
  const ownedBy = (tv: TableView, seat: number) => ({ ...tv, seats: tv.seats.map((s, i) => (i === seat ? { ...s, owner: TABLE.owner } : s)) });
  /** Fresh keys of a resilient hand. */
  const freshKeys = () => resilientKeys(randomScalar(), randomScalar());
  const keyEvent = (seat: number, k: HandKeySet, escrow: ChainKeyEscrow) => ({ handId: 4n, seat, pk: toChainPoint(k.hand.pk), bpk: toChainPoint(k.board!.pk), escrow });
  /** The hand with seat `seat`'s keys on chain. */
  const withKey = (hand: HandView, seat: number, k: HandKeySet): HandView => ({
    ...hand,
    players: hand.players.map((p) => (p.seat === seat ? { ...p, pk: toChainPoint(k.hand.pk), bpk: toChainPoint(k.board!.pk) } : p)),
  });
  const keysOf = async (hand: HandView, tableView: TableView, seat: number, k: HandKeySet) =>
    (await buildCall({ crypto: c, prover: recProver(), hand, handKeys: k, table: TABLE, tableView }, { ...base, type: 'submitKey', seat })).args[1] as KeysArg;
  const escrowOf = async (hand: HandView, tableView: TableView, seat: number, k: HandKeySet) => (await keysOf(hand, tableView, seat, k)).escrow;

  it('submitKey: pk with a hand-domain proof, bpk with an escrow-domain proof and a fresh escrow to the confirmed recipients; the opened shares interpolate bk', async () => {
    const { encSk, tableView, hand, escrowCtx } = setup();
    const k = freshKeys();
    const prover = recProver();
    const seen: CriticalInputs[] = [];
    const call = await buildCall(
      { crypto: c, prover, hand, handKeys: k, table: TABLE, tableView, confirmInputs: async (x) => void seen.push(x) },
      { ...base, type: 'submitKey', seat: 1 },
    );
    expect(call.functionName).toBe('submitKey');
    expect(call.args).toHaveLength(2);
    expect(prover.calls).toEqual(['escrow']);
    const keys = call.args[1] as KeysArg;
    expect(keys.pk).toEqual(toChainPoint(k.hand.pk));
    expect(keys.bpk).toEqual(toChainPoint(k.board!.pk));
    const escrow = keys.escrow;
    expect([escrow.A.length, escrow.ct.length]).toEqual([1, 2]);
    expect(seen[0]).toMatchObject({ obligation: { seat: 1, kind: ObligationKind.Key } });
    expect(seen[0]!.recipients!.map((r) => r.seat)).toEqual([0, 2]);
    // The ctx uses the tab's owner (TABLE.owner), the seat owner of the hand it plays; each proof
    // holds in its own domain only.
    const hctx = proofContext({ domain: 'hand', ...TABLE, tableId: 3n, handId: 4n, seat: 1 });
    const ectx = proofContext({ domain: 'escrow', ...TABLE, tableId: 3n, handId: 4n, seat: 1 });
    expect(checkKeyProof(hctx, k.hand.pk, keys.pkProof)).toBe(true);
    expect(checkKeyProof(ectx, k.board!.pk, keys.bpkProof)).toBe(true);
    expect(checkKeyProof(ectx, k.hand.pk, keys.pkProof)).toBe(false);
    expect(checkKeyProof(hctx, k.board!.pk, keys.bpkProof)).toBe(false);
    const tv = ownedBy(tableView, 1);
    const onChain = withKey(hand, 1, k);
    let rec = 0n;
    for (const helper of [0, 2]) {
      const { shares, bad } = receivedEscrowShares(c, { hand: onChain, mySeat: helper, skEnc: encSk[helper]!, events: [keyEvent(1, k, escrow)], ctx: { ...escrowCtx, table: tv } });
      expect(bad).toEqual([]);
      const got = shares.get(1)!;
      expect(got.fromRosterIndex).toBe(1);
      expect(got.hash).toBe(escrowHash(keys.bpk, escrow));
      rec = (rec + lagrangeCoefficient(3, 1, helper) * got.share) % R;
    }
    // The escrow shares the board key, never the hand key (BOARD_KEY.md).
    expect(rec).toBe(k.board!.sk);
    // An event whose board key is not the one on chain is not this hand's escrow.
    const other = withKey(hand, 1, freshKeys());
    expect(receivedEscrowShares(c, { hand: other, mySeat: 0, skEnc: encSk[0]!, events: [keyEvent(1, k, escrow)], ctx: { ...escrowCtx, table: tv } }).shares.size).toBe(0);
    // A seat key that is the identity is never an escrow recipient.
    const zeroKey = { ...tableView, seats: tableView.seats.map((s, i) => (i === 2 ? { ...s, encPk: toChainPoint(c.O) } : s)) };
    await expect(escrowOf(hand, zeroKey, 1, k)).rejects.toBeInstanceOf(BlockedActionError);
    // A resilient hand needs the board key.
    await expect(keysOf(hand, tableView, 1, strictKeys(k.hand.sk))).rejects.toThrow(/board key not derived/);
  });

  it('DealHole shares: the other players\' hole cards with the full key, the community parts with the hand key alone', async () => {
    const { hand: kg } = setup();
    const k = freshKeys();
    const hand = { ...withKey(kg, 0, k), state: HandState.DealHole };
    const c1 = new Map(Array.from({ length: 14 }, (_, i) => [i, c.mulG(BigInt(i + 100))] as const));
    const holes = [1, 2, 4, 5];
    const parts = communityIndices(3);
    const prover = recProver();
    const call = await buildCall(
      { crypto: c, prover, hand, handKeys: k, readC1: async (i) => c1.get(i)! },
      { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [...holes, ...parts] },
    );
    const [full, part] = call.args[1] as ShareBatch[];
    expect([full!.cards, part!.cards]).toEqual([holes, parts]);
    const Q = c.add(k.hand.pk, k.board!.pk);
    expect(checkShareBatch(Q, holes.map((i) => c1.get(i)!), full!)).toBe(true);
    expect(checkShareBatch(k.hand.pk, parts.map((i) => c1.get(i)!), part!)).toBe(true);
    expect(part!.d[0]).toEqual(toChainPoint(c.mul(c1.get(parts[0]!)!, k.hand.sk)));
    // L1 (BOARD_KEY.md): sk·c1 of an own hole card is never computed, nor a burn card's.
    await expect(
      buildCall({ crypto: c, prover, hand, handKeys: k, readC1: async (i) => c1.get(i)! }, { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [1, 3] }),
    ).rejects.toThrow(/refused/);
    await expect(
      buildCall({ crypto: c, prover, hand, handKeys: k, readC1: async (i) => c1.get(i)! }, { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [1, 6] }),
    ).rejects.toThrow(/refused/);
    // The community cards of the first deck after DealHole: the board key.
    const flop = { ...hand, state: HandState.Reveal, street: Street.Flop, sharePhase: 1 };
    const fl = await buildCall({ crypto: c, prover, hand: flop, handKeys: k, readC1: async (i) => c1.get(i)! }, { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.StreetShares, cards: parts.slice(0, 3) });
    const [b] = fl.args[1] as ShareBatch[];
    expect(checkShareBatch(k.board!.pk, parts.slice(0, 3).map((i) => c1.get(i)!), b!)).toBe(true);
    // A new deck: the full key again.
    const nd = await buildCall({ crypto: c, prover, hand: { ...flop, deckGen: 1 }, handKeys: k, readC1: async (i) => c1.get(i)! }, { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.StreetShares, cards: parts.slice(0, 3) });
    expect(checkShareBatch(Q, parts.slice(0, 3).map((i) => c1.get(i)!), (nd.args[1] as ShareBatch[])[0]!)).toBe(true);
  });

  it('submitRecoveryShares(tableId, escrow, batches): λ·s·c1 proven for λ·P_ij of the board key, confirmed first; the helpers sum to bk·c1', async () => {
    const { encSk, tableView, hand: kg, escrowCtx } = setup();
    const kD = freshKeys();
    const e = await escrowOf(kg, tableView, 0, kD);
    const keyed = withKey(kg, 0, kD);
    const hand: HandView = {
      ...keyed,
      state: HandState.Reveal,
      street: Street.Flop,
      recoveredSeat: 0,
      players: keyed.players.map((p) => (p.seat === 0 ? { ...p, folded: true, penalized: true } : p)),
    };
    const bpkD = toChainPoint(kD.board!.pk);
    const c1 = new Map(Array.from({ length: 14 }, (_, i) => [i, c.mulG(BigInt(1000 + i))] as const));
    const cards = communityIndices(3); // flop, turn and river, past the burn cards
    const sum = new Map<number, Point>(cards.map((k) => [k, c.O]));
    for (const helper of [1, 2]) {
      const { shares } = receivedEscrowShares(c, { hand, mySeat: helper, skEnc: encSk[helper]!, events: [keyEvent(0, kD, e)], ctx: { ...escrowCtx, table: ownedBy(tableView, 0) } });
      const seen: CriticalInputs[] = [];
      const call = await buildCall(
        { crypto: c, prover: recProver(), hand, escrow: shares, readC1: async (i) => c1.get(i)!, confirmInputs: async (x) => void seen.push(x) },
        { ...base, type: 'submitRecoveryShares', seat: helper, cards },
      );
      expect(call.functionName).toBe('submitRecoveryShares');
      expect(call.args[1]).toEqual(e);
      expect(seen[0]).toMatchObject({ obligation: { seat: helper, kind: ObligationKind.Recovery }, escrow: { rosterIndex: 0, hash: escrowHash(bpkD, e) } });
      const [batch] = call.args[2] as ShareBatch[];
      // The statement the core computes: P = λ_j·P_0j from the escrow (PROTOCOL §8.11).
      const P = c.mul(shareCommitment(c, kD.board!.pk, parseEscrow(e, 3).A, sharingPoint(helper)), lagrangeCoefficient(3, 0, helper));
      expect(checkShareBatch(P, batch!.cards.map((k) => c1.get(k)!), batch!)).toBe(true);
      batch!.cards.forEach((idx, k) => sum.set(idx, c.add(sum.get(idx)!, fromChainPoint(batch!.d[k]!))));
    }
    for (const k of cards) expect(c.eq(sum.get(k)!, c.mul(c1.get(k)!, kD.board!.sk))).toBe(true);
  });

  it('recovery shares are refused for a hole card, a revealed card, a strict hand, a new deck or a seat that has not failed', async () => {
    const { encSk, tableView, hand: kg, escrowCtx } = setup();
    const kD = freshKeys();
    const e = await escrowOf(kg, tableView, 0, kD);
    const keyed = withKey(kg, 0, kD);
    const hand: HandView = { ...keyed, state: HandState.Reveal, street: Street.Flop, recoveredSeat: 0, players: keyed.players.map((p) => (p.seat === 0 ? { ...p, folded: true, penalized: true } : p)) };
    const { shares } = receivedEscrowShares(c, { hand, mySeat: 1, skEnc: encSk[1]!, events: [keyEvent(0, kD, e)], ctx: { ...escrowCtx, table: ownedBy(tableView, 0) } });
    const at = (h: HandView, cards: number[]) =>
      buildCall({ crypto: c, prover: recProver(), hand: h, escrow: shares, readC1: async (i) => c.mulG(BigInt(1000 + i)) }, { ...base, type: 'submitRecoveryShares', seat: 1, cards });
    const flop = communityIndices(3)[0]!;
    await expect(at(hand, [0])).rejects.toThrow(/recovery refused/); // the recovered seat's hole card
    await expect(at(hand, [3])).rejects.toThrow(/recovery refused/); // its other hole card
    await expect(at(hand, [flop - 1])).rejects.toThrow(/recovery refused/); // a burn card
    await expect(at({ ...hand, board: [7, 20, 33, 0, 0] }, [flop])).rejects.toThrow(/recovery refused/); // a revealed flop card
    await expect(at({ ...hand, resilient: false }, [flop])).rejects.toThrow(/strict/);
    await expect(at({ ...hand, deckGen: 1 }, [flop])).rejects.toThrow(/new deck/);
    await expect(at({ ...hand, players: hand.players.map((p) => (p.seat === 0 ? { ...p, penalized: false } : p)) }, [flop])).rejects.toThrow(/not failed/);
    await expect(at({ ...hand, state: HandState.Showdown }, [flop])).rejects.toThrow(/recovery refused/);
    // The escrow of another board key than the one on chain.
    await expect(at(withKey(hand, 0, freshKeys()), [flop])).rejects.toThrow(/board key/);
  });

  it('late shares (§8.11): the recovered seat sends bk·c1 of the unrevealed community cards, nothing else', async () => {
    const { hand: kg } = setup();
    const k = freshKeys();
    const keyed = withKey(kg, 0, k);
    const hand: HandView = {
      ...keyed,
      state: HandState.Reveal,
      street: Street.Turn,
      board: [7, 20, 33, 0, 0],
      recoveredSeat: 0,
      players: keyed.players.map((p) => (p.seat === 0 ? { ...p, folded: true, penalized: true } : p)),
    };
    const c1 = new Map(Array.from({ length: 14 }, (_, i) => [i, c.mulG(BigInt(500 + i))] as const));
    const rest = communityIndices(3).slice(3);
    const seen: CriticalInputs[] = [];
    const ctx = (h: HandView, over: Partial<ExecutorContext> = {}): ExecutorContext => ({
      crypto: c,
      prover: recProver(),
      hand: h,
      handKeys: k,
      readC1: async (i) => c1.get(i)!,
      confirmInputs: async (x) => void seen.push(x),
      ...over,
    });
    const call = await buildCall(ctx(hand), { ...base, type: 'submitLateShares', seat: 0, cards: rest });
    expect(call.functionName).toBe('submitShares');
    const [batch] = call.args[1] as ShareBatch[];
    expect(batch!.cards).toEqual(rest);
    expect(checkShareBatch(k.board!.pk, rest.map((i) => c1.get(i)!), batch!)).toBe(true);
    expect(seen[0]!.cards.map((x) => x.index)).toEqual(rest);
    const act = { ...base, type: 'submitLateShares' as const, seat: 0 };
    await expect(buildCall(ctx(hand), { ...act, cards: [0] })).rejects.toThrow(/late shares refused/); // own hole card
    await expect(buildCall(ctx(hand), { ...act, cards: [communityIndices(3)[0]!] })).rejects.toThrow(/late shares refused/); // revealed
    await expect(buildCall(ctx(hand), { ...act, cards: rest.slice(0, 1) })).rejects.toThrow(/late shares refused/); // not every unrevealed card
    await expect(buildCall(ctx(hand), { ...act, seat: 1, cards: rest })).rejects.toThrow(/late shares refused/); // not the recovered seat
    await expect(buildCall(ctx({ ...hand, deckGen: 1 }), { ...act, cards: rest })).rejects.toThrow(/late shares refused/);
    await expect(buildCall(ctx(hand, { handKeys: resilientKeys(k.hand.sk, 9n) }), { ...act, cards: rest })).rejects.toThrow(/not this board key/);
  });

  it('a wrong share becomes a complaint: the escrow is confirmed first, then K = sk_enc·bpk_dealer and the proof', async () => {
    const { encSk, tableView, hand, escrowCtx } = setup();
    const k = freshKeys();
    const e = await escrowOf(hand, tableView, 2, k);
    const bpk = toChainPoint(k.board!.pk);
    const slot = rosterIndexToSlot(0, 2);
    const wrong = { ...e, ct: e.ct.map((x, j) => (j === slot ? (x + 1n) % R : x)) };
    const shuffle = { ...withKey(hand, 2, k), state: HandState.Shuffle };
    const tv = ownedBy(tableView, 2);
    const { shares, bad } = receivedEscrowShares(c, { hand: shuffle, mySeat: 0, skEnc: encSk[0]!, events: [keyEvent(2, k, wrong)], ctx: { ...escrowCtx, table: tv } });
    expect(shares.size).toBe(0);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ handId: 4n, prepared: false, dealerSeat: 2, dealerRosterIndex: 2, bpk, hash: escrowHash(bpk, wrong) });
    // Seat 1's share in the same escrow is fine.
    expect(receivedEscrowShares(c, { hand: shuffle, mySeat: 1, skEnc: encSk[1]!, events: [keyEvent(2, k, wrong)], ctx: { ...escrowCtx, table: tv } }).bad).toEqual([]);
    const seen: CriticalInputs[] = [];
    const seatKey = { sk: encSk[0]!, pk: c.mulG(encSk[0]!) };
    const action = { ...base, type: 'complainEscrow' as const, seat: 0, dealerSeat: 2, complaintHandId: 4n, prepared: false };
    const call = await buildCall({ crypto: c, prover: recProver(), hand: shuffle, seatKey, badEscrows: bad, confirmInputs: async (x) => void seen.push(x) }, action);
    expect(call.functionName).toBe('complainEscrow');
    expect(call.args.slice(0, 4)).toEqual([3n, 4n, 2, wrong]);
    // K = sk_enc·bpk_dealer, a value the dealer can compute itself (bk·encPk).
    expect(c.eq(fromChainPoint(call.args[4] as ChainPoint), c.mul(c.mulG(encSk[0]!), k.board!.sk))).toBe(true);
    expect(seen[0]).toMatchObject({ rosterOnly: true, escrow: { rosterIndex: 2, hash: escrowHash(bpk, wrong) } });
    // Without the seat key, or for an escrow that did not fail, nothing is built.
    await expect(buildCall({ crypto: c, prover: recProver(), hand: shuffle, badEscrows: bad }, action)).rejects.toThrow(/seat key/);
    await expect(buildCall({ crypto: c, prover: recProver(), hand: shuffle, seatKey, badEscrows: bad }, { ...action, dealerSeat: 1 })).rejects.toThrow(/no failed escrow/);
    expect(keySubmittedEvents([])).toEqual([]);
  });

  it('a complaint about a prepared escrow is confirmed by its KeySubmitted event (block and hash)', async () => {
    const { encSk, tableView, escrowCtx } = setup();
    const bet = mockHand(HandState.Bet, [0, 1, 2], { handId: 4n, resilient: true });
    const k = freshKeys();
    const e = await escrowOf({ ...bet, state: HandState.KeyGen }, tableView, 2, k);
    const wrong = { ...e, ct: e.ct.map((x, j) => (j === rosterIndexToSlot(0, 2) ? (x + 1n) % R : x)) };
    const ev = { ...keyEvent(2, k, wrong), handId: 5n, block: 120n };
    const next = { handId: 5n, startBlock: 100n, n: 3, resilient: true, keyMask: 0b100, round: 0, ready: false, fingerprintMatches: true, roster: [0, 1, 2], J: toChainPoint(c.G), deckChain: D0 };
    const { bad } = receivedEscrowShares(c, { hand: bet, next, mySeat: 0, skEnc: encSk[0]!, events: [ev], ctx: { ...escrowCtx, table: ownedBy(tableView, 2) } });
    expect(bad).toMatchObject([{ handId: 5n, prepared: true, dealerSeat: 2, block: 120n }]);
    const seen: CriticalInputs[] = [];
    const call = await buildCall(
      { crypto: c, prover: recProver(), hand: bet, seatKey: { sk: encSk[0]!, pk: c.mulG(encSk[0]!) }, badEscrows: bad, confirmInputs: async (x) => void seen.push(x) },
      { ...base, type: 'complainEscrow', seat: 0, dealerSeat: 2, complaintHandId: 5n, prepared: true },
    );
    expect(call.args.slice(0, 4)).toEqual([3n, 5n, 2, wrong]);
    expect(seen[0]).toMatchObject({ rosterOnly: true, preparedEscrow: { handId: 5n, seat: 2, block: 120n, hash: escrowHash(ev.bpk, wrong) } });
    expect(seen[0]!.escrow).toBeUndefined();
  });

  // The DealHole shares close the complaint window, so the quorum must confirm every escrow the
  // seat judged, the wrong ones too, before they are computed.
  it('resilient DealHole shares confirm the hashes of the accepted and the wrong escrows', async () => {
    const { encSk, tableView, hand, escrowCtx } = setup();
    const tv = { ...tableView, seats: tableView.seats.map((s) => ({ ...s, owner: TABLE.owner })) };
    const k1 = freshKeys();
    const k2 = freshKeys();
    const e1 = await escrowOf(hand, tableView, 1, k1);
    const e2 = await escrowOf(hand, tableView, 2, k2);
    const wrong = { ...e2, ct: e2.ct.map((x, j) => (j === rosterIndexToSlot(0, 2) ? (x + 1n) % R : x)) };
    const k0 = freshKeys();
    const dealHole = { ...withKey(withKey(withKey(hand, 0, k0), 1, k1), 2, k2), state: HandState.DealHole };
    const { shares, bad, complete } = receivedEscrowShares(c, { hand: dealHole, mySeat: 0, skEnc: encSk[0]!, events: [keyEvent(1, k1, e1), keyEvent(2, k2, wrong)], ctx: { ...escrowCtx, table: tv } });
    expect([shares.size, bad.length, complete]).toEqual([1, 1, true]);
    expect(receivedEscrowShares(c, { hand: dealHole, mySeat: 0, skEnc: encSk[0]!, events: [keyEvent(1, k1, e1)], ctx: { ...escrowCtx, table: tv } }).complete).toBe(false);
    const seen: CriticalInputs[] = [];
    const c1 = new Map(Array.from({ length: 14 }, (_, i) => [i, c.mulG(BigInt(i + 100))] as const));
    await buildCall(
      { crypto: c, prover: recProver(), hand: dealHole, handKeys: k0, escrow: shares, badEscrows: bad, readC1: async (i) => c1.get(i)!, confirmInputs: async (x) => void seen.push(x) },
      { ...base, type: 'submitShares', seat: 0, kind: ObligationKind.HoleShares, cards: [1, 2, 4, 5, ...communityIndices(3)] },
    );
    expect(seen[0]!.escrows).toEqual([
      { rosterIndex: 1, hash: escrowHash(toChainPoint(k1.board!.pk), e1) },
      { rosterIndex: 2, hash: escrowHash(toChainPoint(k2.board!.pk), wrong) },
    ]);
  });

  // After a complaint discards a preparation, its old KeySubmitted events stay in the block range;
  // they must not lead to the same complaint again.
  it('a prepared escrow counts only from the preparation\'s first block and while its dealer has a key', () => {
    const { encSk, tableView, escrowCtx } = setup();
    const tv = ownedBy(tableView, 2);
    const bet = mockHand(HandState.Bet, [0, 1, 2], { handId: 4n, resilient: true });
    const bad = { A: [toChainPoint(c.mulG(5n))], ct: [1n, 2n] };
    const ev = { ...keyEvent(2, freshKeys(), bad), handId: 5n, block: 100n };
    const next = { handId: 5n, startBlock: 100n, n: 3, resilient: true, keyMask: 0b111, round: 0, ready: false, fingerprintMatches: true, roster: [0, 1, 2], J: toChainPoint(c.G), deckChain: D0 };
    const open = (nx: typeof next, e = ev) => receivedEscrowShares(c, { hand: bet, next: nx, mySeat: 0, skEnc: encSk[0]!, events: [e], ctx: { ...escrowCtx, table: tv } }).bad;
    expect(open(next)).toMatchObject([{ handId: 5n, prepared: true, dealerSeat: 2 }]);
    expect(open({ ...next, startBlock: 101n })).toEqual([]); // an older preparation's event
    expect(open({ ...next, keyMask: 0b011 })).toEqual([]); // the dealer has no prepared key (yet again)
    expect(open({ ...next, handId: 0n })).toEqual([]); // discarded: no preparation open
    expect(open({ ...next, resilient: false })).toEqual([]); // a strict preparation has no escrows
    expect(open(next, { ...ev, bpk: ZERO_POINT })).toEqual([]); // no board key, no escrow
  });
});

describe('new deck after a community failure (PROTOCOL §9)', () => {
  const base = { key: 'k', tableId: 3n, handId: 4n, reason: '' };
  const n = 4;
  // A resilient hand: hand keys sk, board keys bk; the full keys q = sk + bk, Q = pk + bpk (§1).
  const sk = Array.from({ length: n }, () => randomScalar());
  const bk = Array.from({ length: n }, () => randomScalar());
  const pk = sk.map((k) => c.mulG(k));
  const bpk = bk.map((k) => c.mulG(k));
  const q = sk.map((k, i) => (k + bk[i]!) % R);
  const Q = q.map((k) => c.mulG(k));
  const keysOf = (i: number): HandKeySet => resilientKeys(sk[i]!, bk[i]!);
  const J0 = Q.reduce((a, b) => c.add(a, b), c.O);
  // Seat 3 folded before the failure, seat 1 failed: seats 0, 2 and 3 hold the new deck (the folded
  // seat too, §9.1) and shuffle it in roster order.
  const J = c.add(c.add(Q[0]!, Q[2]!), Q[3]!);
  const tableView = tableWith(n);
  const board = [17, 30, 44, 0, 0];
  // First-deck hole cards (deck index → card id): roster i holds indices i and i + n.
  const holeIds = new Map([[0, 12], [4, 40], [1, 2], [5, 3], [2, 7], [6, 51], [3, 20], [7, 21]]);
  const cards = new Map<number, CardSnapshot>();
  for (const [index, id] of holeIds) {
    const owner = index % n;
    const rho = randomScalar();
    const c1 = c.mulG(rho);
    const acc = [0, 1, 2, 3].filter((j) => j !== owner).reduce((a, j) => c.add(a, c.mul(c1, q[j]!)), c.O);
    cards.set(index, {
      c1: toChainPoint(c1),
      c2: toChainPoint(c.add(c.mulG(BigInt(id)), c.mul(J0, rho))),
      acc: toChainPoint(acc),
      mask: 0b1111 & ~(1 << owner),
      cardId: 0,
    });
  }
  const hole = (index: number) => {
    const x = cards.get(index)!;
    return { c1: fromChainPoint(x.c1), c2: fromChainPoint(x.c2), acc: fromChainPoint(x.acc) };
  };
  const handFor = (over: Partial<HandView> = {}): HandView => {
    const h = mockHand(HandState.Redeal, [0, 1, 2, 3], { handId: 4n, resilient: true, street: Street.Turn, board, deckGen: 1, redealStep: RedealStep.Reencrypt, J: toChainPoint(J), deckChain: D0, ...over });
    return {
      ...h,
      players: h.players.map((p, i) => ({
        ...p,
        pk: toChainPoint(pk[i]!),
        bpk: toChainPoint(bpk[i]!),
        ...(i === 1 ? { folded: true, holder: false, penalized: true } : i === 3 ? { folded: true } : {}),
      })),
    };
  };
  const ctxFor = (seat: number, hand: HandView, over: Partial<ExecutorContext> = {}): ExecutorContext => ({
    crypto: c,
    prover: recProver(),
    hand,
    handKeys: keysOf(seat),
    table: { ...TABLE, owner: tableView.seats[seat]!.owner },
    tableView,
    readCard: async (i) => cards.get(i)!,
    readC1: async (i) => fromChainPoint(cards.get(i)!.c1),
    ...over,
  });
  const decryptUnderJ = (H1: ChainPoint, H2: ChainPoint) => c.sub(fromChainPoint(H2), c.mul(fromChainPoint(H1), q[0]! + q[2]! + q[3]!));
  const P = [{ name: 'xHi', type: 'uint256' }, { name: 'xLo', type: 'uint256' }, { name: 'yHi', type: 'uint256' }, { name: 'yLo', type: 'uint256' }] as const;

  it('re-encryption: every holder, the folded one too, re-encrypts its own hole cards under the new key with its full key', async () => {
    for (const [seat, ids] of [[0, [12, 40]], [3, [20, 21]]] as const) {
      const seen: unknown[] = [];
      const prover = recProver();
      const ctx = ctxFor(seat, handFor(), { prover, confirmInputs: async (x) => void seen.push(x) });
      const call = await buildCall(ctx, { ...base, type: 'submitReencrypt', seat, deckGen: 1 });
      expect(call.functionName).toBe('submitReencrypt');
      expect(call.args).toHaveLength(4);
      const [tableId, holeH1, holeH2, holeProof] = call.args as [bigint, ChainPoint[], ChainPoint[], ChainReencProof];
      expect(tableId).toBe(3n);
      expect(checkReencryption(Q[seat]!, J, [hole(seat), hole(seat + n)], holeH1, holeH2, holeProof)).toBe(true);
      // The holders of the new deck open them together: the seat's own cards.
      expect(c.eq(decryptUnderJ(holeH1[0]!, holeH2[0]!), c.mulG(BigInt(ids[0])))).toBe(true);
      expect(c.eq(decryptUnderJ(holeH1[1]!, holeH2[1]!), c.mulG(BigInt(ids[1])))).toBe(true);
      expect(seen[0]).toMatchObject({ obligation: { seat, kind: ObligationKind.Reencrypt }, cards: [{ index: seat }, { index: seat + n }] });
      // No shuffle in this step: the re-encryption alone.
      expect(prover.calls).toEqual(['reencrypt']);
    }
  });

  it('round 0: a shuffle round from deck_0 under the new key, without the hole cards', async () => {
    const prover = recProver();
    const call = await buildCall(ctxFor(0, handFor({ redealStep: RedealStep.Shuffle }), { prover }), { ...base, type: 'submitRedeal', seat: 0, deckGen: 1, round: 0 });
    expect(call.functionName).toBe('submitRedeal');
    expect(call.args).toHaveLength(4);
    const [tableId, deckIn, deckOut, proof] = call.args as [bigint, ChainPoint[], ChainPoint[], `0x${string}`];
    expect(tableId).toBe(3n);
    expect(deckHashOfChain(deckIn)).toBe(D0);
    expect(checkShuffle(shuffleCtx(tableView, 3n, 4n, 0), J, deckIn, deckOut, proof)).toBe(true);
    expect(prover.calls).not.toContain('reencrypt');
  });

  it('round 1 is the second holder\'s (the failed seat holds none) and continues from the RedealRound deck of round 0', async () => {
    const first = await buildCall(ctxFor(0, handFor({ redealStep: RedealStep.Shuffle })), { ...base, type: 'submitRedeal', seat: 0, deckGen: 1, round: 0 });
    const deck0 = first.args[2] as ChainPoint[];
    const log = {
      topics: encodeEventTopics({ abi: iTrustPokerAbi, eventName: 'RedealRound', args: { tableId: 3n, handId: 4n, round: 0 } }),
      data: encodeAbiParameters([{ type: 'uint8' }, { type: 'tuple[104]', components: P }], [1, deck0 as never]),
    } as unknown as Log;
    const events = redealRoundEvents([log]);
    expect(events).toMatchObject([{ handId: 4n, deckGen: 1, round: 0 }]);
    const hand = handFor({ redealStep: RedealStep.Shuffle, redealRound: 1, deckChain: deckHashOfChain(deck0) });
    const prev = previousDeck(hand, [], events);
    expect(prev.status).toBe('valid');
    // Another generation's round 0 is not this deck's.
    expect(previousDeck({ ...hand, deckGen: 2 }, [], events).status).toBe('unavailable');
    const call = await buildCall(ctxFor(2, hand, { previousDeck: prev.deck! }), { ...base, type: 'submitRedeal', seat: 2, deckGen: 1, round: 1 });
    expect(call.args[1]).toEqual(deck0);
    expect(checkShuffle(shuffleCtx(tableView, 3n, 4n, 2), J, deck0, call.args[2] as ChainPoint[], call.args[3] as `0x${string}`)).toBe(true);
  });

  it('refuses a key that is not the holders\' sum, a forged hole card, a step that is not current and a seat that holds no share', async () => {
    const act = { ...base, type: 'submitReencrypt' as const, seat: 0, deckGen: 1 };
    // THREAT_MODEL §4.5: a J someone else knows would show the re-encrypted cards; the folded
    // holder's key belongs to the sum, and so do the board keys.
    await expect(buildCall(ctxFor(0, handFor({ J: toChainPoint(c.add(Q[0]!, Q[2]!)) })), act)).rejects.toThrow(/sum of the holders/);
    await expect(buildCall(ctxFor(0, handFor({ J: toChainPoint(c.add(J, Q[1]!)) })), act)).rejects.toThrow(/sum of the holders/);
    await expect(buildCall(ctxFor(0, handFor({ J: toChainPoint(c.add(c.add(pk[0]!, pk[2]!), pk[3]!)) })), act)).rejects.toThrow(/sum of the holders/);
    await expect(buildCall(ctxFor(0, handFor({ J: toChainPoint(c.mulG(5n)) })), act)).rejects.toThrow(/sum of the holders/);
    const lacking = new Map(cards);
    lacking.set(0, { ...cards.get(0)!, mask: 0b0010 });
    await expect(buildCall(ctxFor(0, handFor(), { readCard: async (i) => lacking.get(i)! }), act)).rejects.toThrow(/lacks shares/);
    await expect(buildCall(ctxFor(0, handFor(), { ownHoleC1: [c.mulG(9n), hole(4).c1] }), act)).rejects.toThrow(/differs from the dealt/);
    await expect(buildCall(ctxFor(0, handFor({ redealStep: RedealStep.Shuffle })), act)).rejects.toThrow(/outside the Redeal re-encryption/);
    await expect(buildCall(ctxFor(0, handFor({ deckGen: 2 })), act)).rejects.toThrow(/not due/);
    // The offender holds no share of the new deck.
    await expect(buildCall(ctxFor(1, handFor()), { ...act, seat: 1 })).rejects.toThrow(/holds no share/);
    // The tab's keys must be the seat's keys on chain.
    await expect(buildCall(ctxFor(0, handFor(), { handKeys: keysOf(2) }), act)).rejects.toThrow(/not this hand key/);
    await expect(buildCall(ctxFor(0, handFor(), { handKeys: resilientKeys(sk[0]!, bk[2]!) }), act)).rejects.toThrow(/not this board key/);
    await expect(buildCall(ctxFor(0, handFor(), { handKeys: strictKeys(sk[0]!) }), act)).rejects.toThrow(/not this board key/);
  });

  it('shuffle rounds: every holder, the folded one too, each in its turn (§9.2)', async () => {
    const shuffle = handFor({ redealStep: RedealStep.Shuffle });
    const act = { ...base, type: 'submitRedeal' as const, deckGen: 1, round: 0 };
    await expect(buildCall(ctxFor(0, { ...shuffle, redealRound: 1 }), { ...act, seat: 0, round: 1 })).rejects.toThrow(/another holder/);
    await expect(buildCall(ctxFor(3, shuffle), { ...act, seat: 3 })).rejects.toThrow(/another holder/);
    // The folded holder's round is the last one (holders 0, 2, 3 in roster order).
    const last = await buildCall(ctxFor(3, { ...shuffle, redealRound: 2 }, { previousDeck: deckToChain(initialDeck(c)) }), { ...act, seat: 3, round: 2 });
    expect(last.functionName).toBe('submitRedeal');
    await expect(buildCall(ctxFor(1, shuffle), { ...act, seat: 1 })).rejects.toThrow(/holds no share/);
    await expect(buildCall(ctxFor(0, handFor()), { ...act, seat: 0 })).rejects.toThrow(/outside the Redeal shuffle/);
    await expect(buildCall(ctxFor(0, shuffle), { ...act, seat: 0, round: 1 })).rejects.toThrow(/not due/);
  });

  it('roundKeyFor prepares the holders\' rounds under the new key from the re-encryption step on', () => {
    const reenc = handFor();
    expect(roundKeyFor(reenc, 3n, 0)).toMatchObject({ handId: 4n, seat: 0, J: toChainPoint(J) });
    expect(roundKeyFor(reenc, 3n, 2)).toMatchObject({ handId: 4n, seat: 2, J: toChainPoint(J) });
    expect(roundKeyFor(reenc, 3n, 3)).toMatchObject({ handId: 4n, seat: 3, J: toChainPoint(J) }); // the folded holder shuffles too
    expect(roundKeyFor(reenc, 3n, 1)).toBeNull(); // not a holder
    const hand = handFor({ redealStep: RedealStep.Shuffle, redealRound: 1 });
    expect(roundKeyFor(hand, 3n, 0)).toBeNull(); // done
    expect(roundKeyFor(hand, 3n, 2)).toMatchObject({ handId: 4n, seat: 2, J: toChainPoint(J) });
    expect(roundKeyFor(hand, 3n, 3)).toMatchObject({ handId: 4n, seat: 3 });
    expect(roundKeyFor({ ...hand, redealRound: 3 }, 3n, 3)).toBeNull(); // done
    expect(roundKeyFor({ ...hand, redealStep: RedealStep.Blind }, 3n, 2)).toBeNull();
  });

  it('a folded holder releases the new deck\'s community cards after the exclusion (§9.1)', async () => {
    // The new deck's cards sit at the community indices 9, 10, 11 (flop), 13, 15 (n = 4); seat 3
    // folded and is unreleased for them.
    const fresh = new Map<number, Point>([[9, c.mulG(301n)], [10, c.mulG(302n)], [11, c.mulG(303n)], [13, c.mulG(304n)], [15, c.mulG(305n)]]);
    const h = handFor({ state: HandState.Reveal, redealStep: RedealStep.None, street: Street.Flop, board: [0, 0, 0, 0, 0], sharePhase: 1 });
    const hand = { ...h, players: h.players.map((p, i) => (i === 3 ? { ...p, released: false } : p)) };
    const seen: CriticalInputs[] = [];
    const call = await buildCall(
      ctxFor(3, hand, { readC1: async (i) => fresh.get(i) ?? fromChainPoint(cards.get(i)!.c1), confirmInputs: async (x) => void seen.push(x) }),
      { ...base, type: 'submitShares', seat: 3, kind: ObligationKind.Release, cards: [9, 10, 11, 13, 15] },
    );
    const batches = call.args[1] as ShareBatch[];
    expect(batches.flatMap((b) => b.cards)).toEqual([9, 10, 11, 13, 15]);
    // A new deck's cards: the full key (§9.1).
    expect(batches[0]!.d[0]).toEqual(toChainPoint(c.mul(c.mulG(301n), q[3]!)));
    expect(seen[0]).toMatchObject({ obligation: { seat: 3, kind: ObligationKind.Release } });
    // Released already: nothing more is owed.
    const released = { ...hand, players: hand.players.map((p, i) => (i === 3 ? { ...p, released: true } : p)) };
    await expect(buildCall(ctxFor(3, released), { ...base, type: 'submitShares', seat: 3, kind: ObligationKind.Release, cards: [9, 10, 11] })).rejects.toThrow(/already released/);
  });

  it('exclusion: blinds and openings of two candidates by every holder, the folded one too; a candidate equal to a target opens to O there only', async () => {
    // The holders' re-encrypted hole cards: the first targets (holder roster order, the folded
    // holder's included), then the board.
    const r0 = reencryptHoleCards(c, q[0]!, [hole(0), hole(4)], J);
    const r2 = reencryptHoleCards(c, q[2]!, [hole(2), hole(6)], J);
    const r3 = reencryptHoleCards(c, q[3]!, [hole(3), hole(7)], J);
    const holeH1 = [...r0.holeH1, ...r2.holeH1, ...r3.holeH1];
    const holeH2 = [...r0.holeH2, ...r2.holeH2, ...r3.holeH2];
    const enc = (id: number) => {
      const rho = randomScalar();
      return { c1: c.mulG(rho), c2: c.add(c.mulG(BigInt(id)), c.mul(J, rho)) };
    };
    // Candidate 0 is the folded seat 3's second hole card (target 5), candidate 1 the board's 30 (target 7).
    const cand = [21, 30, 1, 4, 5, 6, 8, 10, 11, 13, 14].map(enc);
    const view = (step: RedealStep, pairS1: ChainPoint[] = []): RedealView => ({
      deckGen: 1,
      step,
      holders: 0b1101,
      targets: 9,
      passStart: 0,
      passEnd: 2,
      cleanMask: 0,
      candC1: cand.map((x) => toChainPoint(x.c1)),
      candC2: cand.map((x) => toChainPoint(x.c2)),
      holeH1,
      holeH2,
      pairS1,
      pairZ: [],
    });
    const blindHand = handFor({ redealStep: RedealStep.Blind, passStart: 0, passEnd: 2 });
    const targets = exclusionTargets(c, holeH1.map(fromChainPoint), holeH2.map(fromChainPoint), board);
    const delta = exclusionDifferences(cand.slice(0, 2), targets);
    const S1 = Array.from({ length: 18 }, () => c.O);
    const S2 = Array.from({ length: 18 }, () => c.O);
    for (const seat of [0, 2, 3]) {
      const call = await buildCall(ctxFor(seat, blindHand, { redeal: view(RedealStep.Blind) }), { ...base, type: 'submitBlinds', seat, deckGen: 1, candidates: [0, 1] });
      expect(call.functionName).toBe('submitBlinds');
      const [, candidates, b1, b2, proof] = call.args as [bigint, number[], ChainPoint[], ChainPoint[], ChainBlindProof];
      expect(candidates).toEqual([0, 1]);
      expect(b1).toHaveLength(18);
      expect(checkBlinds(delta, b1, b2, proof)).toBe(true);
      b1.forEach((x, k) => (S1[k] = c.add(S1[k]!, fromChainPoint(x))));
      b2.forEach((x, k) => (S2[k] = c.add(S2[k]!, fromChainPoint(x))));
    }
    const openHand = { ...blindHand, redealStep: RedealStep.Open };
    const openView = view(RedealStep.Open, S1.map(toChainPoint));
    const Z = [...S2];
    for (const seat of [0, 2, 3]) {
      const seen: CriticalInputs[] = [];
      const call = await buildCall(ctxFor(seat, openHand, { redeal: openView, confirmInputs: async (x) => void seen.push(x) }), {
        ...base,
        type: 'submitOpenings',
        seat,
        deckGen: 1,
        candidates: [0, 1],
      });
      expect(call.functionName).toBe('submitOpenings');
      const [, candidates, e, proof] = call.args as [bigint, number[], ChainPoint[], ChainDleqProof];
      expect(candidates).toEqual([0, 1]);
      expect(checkOpenings(Q[seat]!, S1, e, proof)).toBe(true);
      expect(seen[0]).toMatchObject({ obligation: { seat, kind: ObligationKind.Open, candidates: [0, 1] }, cards: [] });
      expect(seen[0]!.pairs).toHaveLength(18);
      e.forEach((x, k) => (Z[k] = c.sub(Z[k]!, fromChainPoint(x))));
    }
    const zeros = Z.map((z, k) => (c.isZero(z) ? k : -1)).filter((k) => k >= 0);
    expect(zeros).toEqual([5, 9 + 7]);
  });

  it('openings refuse an S1 that is a card\'s c1 or the identity, and a stale view', async () => {
    const S1 = Array.from({ length: 18 }, (_, k) => toChainPoint(c.mulG(BigInt(1000 + k))));
    const v = (pairS1: ChainPoint[], over: Partial<RedealView> = {}): RedealView => ({
      deckGen: 1,
      step: RedealStep.Open,
      holders: 0b1101,
      targets: 9,
      passStart: 0,
      passEnd: 2,
      cleanMask: 0,
      candC1: [toChainPoint(c.mulG(77n))],
      candC2: [toChainPoint(c.mulG(78n))],
      holeH1: [toChainPoint(c.mulG(88n))],
      holeH2: [toChainPoint(c.mulG(89n))],
      pairS1,
      pairZ: [],
      ...over,
    });
    const hand = handFor({ redealStep: RedealStep.Open, passStart: 0, passEnd: 2 });
    const act = { ...base, type: 'submitOpenings' as const, seat: 0, deckGen: 1, candidates: [0, 1] };
    const prover = recProver();
    const withS1 = (k: number, p: ChainPoint) => S1.map((x, i) => (i === k ? p : x));
    // THREAT_MODEL §4.5: sk·S1 for an own hole card's c1 would be a decryption share of it.
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(withS1(4, cards.get(4)!.c1)) }), act)).rejects.toThrow(/c1 of a card/);
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(withS1(4, toChainPoint(c.mulG(88n)))) }), act)).rejects.toThrow(/c1 of a card/);
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(withS1(4, toChainPoint(c.mulG(77n)))) }), act)).rejects.toThrow(/c1 of a card/);
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(withS1(4, toChainPoint(O))) }), act)).rejects.toThrow(/identity/);
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(S1.slice(0, 10)) }), act)).rejects.toThrow(/missing/);
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(S1, { step: RedealStep.Blind }) }), act)).rejects.toThrow(/not current/);
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(S1, { passEnd: 3 }) }), act)).rejects.toThrow(/differ/);
    await expect(buildCall(ctxFor(0, hand, { prover }), act)).rejects.toThrow(/exclusion view unavailable/);
    expect(prover.calls).toHaveLength(0);
    // The quorum confirms the S1 before anything is computed.
    await expect(buildCall(ctxFor(0, hand, { prover, redeal: v(S1), confirmInputs: async () => Promise.reject(new Error('not confirmed')) }), act)).rejects.toThrow(/not confirmed/);
    expect(prover.calls).toHaveLength(0);
  });
});
