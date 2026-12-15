// SPDX-License-Identifier: MIT OR Apache-2.0
// Turns a PlannedAction into a core transaction (function name + args), computing shares and proofs
// where needed (PROTOCOL §2, §6, §9):
//   startHand, settle, timeout, evict   no cryptography
//   join                                the seat key with a seat-domain key proof (§4.2)
//   submitKey (strict)                  the hand key with a hand-domain key proof (§2.2)
//   submitKey (resilient)               also the board key with an escrow-domain key proof and its
//                                       escrow (§6.1, §6.13: fresh polynomial)
//   submitShuffle / submitShuffleLast   Bayer–Groth round (§2.4); the deck-independent part prepared
//                                       ahead by ShufflePrecomputer, shuffle-domain ctx
//   submitShares                        batches of ≤ 26 cards, one Chaum–Pedersen proof each (§2.3),
//                                       one key per batch: the full key q for hole cards and new-deck
//                                       cards; for a resilient hand's first-deck community cards the
//                                       hand key in DealHole (the parts, §6.4), the board key after it
//   submitShares (late)                 the recovered seat's own board-key shares (§8.11)
//   submitRecoveryShares                d = λ_j·s_ij·c1 for P = λ_j·P_ij (§8.11); re-supplies the escrow
//   complainEscrow                      K = sk_enc·bpk_dealer with a complaint proof (§2.9, §6.13)
//   submitReencrypt                     the seat's hole cards re-encrypted under a new deck's key
//                                       (§9.2 step 1, §2.5; every holder, folded or not)
//   submitRedeal                        a shuffle round of a new deck under its key from D0 (§9.2
//                                       step 2; every holder, folded or not)
//   submitBlinds                        blinded differences of exclusion pairs (§2.8, §9.3 step 1)
//   submitOpenings                      e = q·S1 of exclusion pairs with a share proof (§2.3, §9.3 step 2)
//   designate                           fixes a pending draw of the designated contender (§6.11)
//   submitNextKey                       as submitKey for hand handId + 1 and the current roster (§6.10)
//   submitNextShuffle / …Last           as submitShuffle with the preparation's J_next and deck chain
// Preparation jobs ask the prover for low priority: they never delay an obligation's job.
import type { ProveOptions, Prover } from '../prover/types';

export type { Prover } from '../prover/types';
import type { Point } from '../protocol/constants';
import { fromChainPoint, toChainPoint, type Crypto } from '../protocol/crypto';
import { proofContext } from '../protocol/ctx';
import { fullKey, type HandKeySet, type KeyPair } from '../protocol/keys';
import { keyProof } from '../protocol/keyproof';
import { NO_ESCROW, complaintEvidence, escrowRecipients, parseEscrow, recoveryStatement } from '../protocol/escrow';
import { exclusionTargets, pairIndex } from '../protocol/redeal';
import { splitIntoBatches } from '../protocol/shares';
import { deckToChain, initialDeck } from '../protocol/deck';
import { deckHashOfChain } from '../protocol/shuffle';
import { ShufflePrecomputer, type PreparedRound } from './precompute';
import { holeIndices } from '../protocol/cards';
import {
  Action,
  BotKind,
  HandState,
  ObligationKind,
  NO_GRANT,
  RedealStep,
  type Address,
  type ChainPoint,
  type HandView,
  type Hex,
  type NextHandView,
  type RedealView,
  type SessionGrant,
  type ShareBatch,
  type TableView,
  ZERO_POINT,
  isZeroPoint,
  samePoint,
} from '../chain/types';
import type { CardSnapshot } from '../chain/source';
import type { ConfirmInputs, CriticalInputs } from '../chain/quorum';
import { shareKeyClass } from './shareKeys';
import {
  exclusionGuard,
  foldReleaseGuard,
  holderIndices,
  keyGuard,
  lateSharesGuard,
  recoveryGuard,
  redealGuard,
  reencryptGuard,
  shareGuard,
  unrevealedCommunity,
} from './guards';
import type { BadEscrow, ReceivedEscrowShare } from './local';
import { preparationWindow, type PlannedAction } from './planner';

export interface TxCall {
  functionName: string;
  args: readonly unknown[];
  /** Proving time etc. for the log. */
  note?: string;
}

export class BlockedActionError extends Error {}

export interface ExecutorContext {
  crypto: Crypto;
  prover: Prover;
  hand: HandView;
  /** Input deck of the current shuffle round r ≥ 1 (`Point[104]`, the ShuffleRound event of r − 1). */
  previousDeck?: readonly ChainPoint[];
  /** Keys of this tab's seat for the current hand (§6.1, §11): hand key, board key in a resilient hand. */
  handKeys?: HandKeySet;
  /** Seat key of this tab's seat (§4.2, §11): opens escrow shares, proves complaints (§2.9). */
  seatKey?: KeyPair;
  /** ctx fields besides domain/handId/seat (§1, ARCHITECTURE §5.2). */
  table?: { chainId: bigint; core: Address; owner: Address };
  /** c1 of a used card (`card(tableId, idx).c1`), checked (§2.7). */
  readC1?: (deckIndex: number) => Promise<Point>;
  /**
   * A used card as `card(tableId, idx)` returns it: a new deck's re-encryption step re-encrypts the
   * seat's hole cards from their ciphertexts and accumulators (PROTOCOL §9.2 step 1).
   */
  readCard?: (deckIndex: number) => Promise<CardSnapshot>;
  /** PROTOCOL §9.3: the exclusion of the hand's new deck (snapshot `redeal`, in `Redeal`). */
  redeal?: RedealView;
  /** Table view of the snapshot: the seats' owners for contexts, the recipients' seat keys. */
  tableView?: TableView;
  /** Escrow shares this seat received in the current hand, by escrowing seat (recovery, §8.11). */
  escrow?: ReadonlyMap<number, ReceivedEscrowShare>;
  /** Escrows addressed to this seat that failed the recipient check (complaints, §6.13). */
  badEscrows?: readonly BadEscrow[];
  /**
   * THREAT_MODEL §4.5: confirms the chain data of a secret-dependent computation against
   * independent endpoints (chain/quorum.ts) before anything is computed or simulated. Clients
   * talking to public RPC endpoints must set it; without it the data of one endpoint is trusted.
   */
  confirmInputs?: ConfirmInputs;
  /**
   * c1 of this seat's own hole cards in the current hand, recorded when the final deck was first
   * read. Regular shares for these points are refused outside the showdown, whatever deck index
   * they are requested under (a forged `card().c1`).
   */
  ownHoleC1?: readonly Point[];
  /**
   * Shuffle rounds prepared ahead of the seat's turn (CLIENT §5a). Without it the round prepares
   * its deck-independent part in the turn (slower).
   */
  rounds?: ShufflePrecomputer;
  /** PROTOCOL §6.10: the preparation of the next hand (snapshot `next`). */
  next?: NextHandView;
  /** Input deck of the next prepared round r ≥ 1 (the preparation's ShuffleRound event of r − 1). */
  nextDeck?: readonly ChainPoint[];
  /** Keys of this tab's seat for the next hand (handId + 1), with the fingerprint they were made for. */
  nextHandKeys?: HandKeySet & { fingerprint: Hex };
}

type CardC1 = { index: number; c1: Point };

/** Reads the c1 of `cards` (the card reader of the context). */
async function readCards(ctx: ExecutorContext, cards: readonly number[]): Promise<CardC1[]> {
  const { readC1 } = ctx;
  if (!readC1) throw new BlockedActionError('card reader unavailable');
  return Promise.all(cards.map(async (index) => ({ index, c1: await readC1(index) })));
}

/**
 * THREAT_MODEL §4.5: a regular share (sk·c1) is never computed for an own hole card outside the
 * showdown (`allowOwn`), compared by point, not by index; with `allowOwn` the cards must be exactly
 * the own hole cards. Every c1 must be a non-identity point of G1 (the reader checks membership).
 */
async function ownHoleCheck(ctx: ExecutorContext, seat: number, cards: readonly CardC1[], allowOwn: boolean): Promise<void> {
  const c = ctx.crypto;
  for (const k of cards) {
    if (c.isZero(k.c1)) throw new BlockedActionError(`c1 of card ${k.index} is not a valid deck point`);
  }
  const me = ctx.hand.players.findIndex((p) => p.seat === seat);
  if (me < 0) throw new BlockedActionError(`seat ${seat} is not in the hand`);
  const ownIdx = holeIndices(ctx.hand.n, me);
  const own = ctx.ownHoleC1 ?? (await readCards(ctx, ownIdx)).map((x) => x.c1);
  const isOwn = (p: Point) => own.some((o) => c.eq(o, p));
  for (const k of cards) {
    const ownPoint = isOwn(k.c1);
    if (!allowOwn && (ownPoint || ownIdx.includes(k.index))) {
      throw new BlockedActionError(`refused: card ${k.index} is an own hole card outside the showdown`);
    }
    if (allowOwn && (!ownIdx.includes(k.index) || (ctx.ownHoleC1 && !ownPoint))) {
      throw new BlockedActionError(`refused: card ${k.index} is not an own hole card`);
    }
  }
}

async function confirm(ctx: ExecutorContext, inputs: CriticalInputs): Promise<void> {
  if (ctx.confirmInputs) await ctx.confirmInputs(inputs);
}

/** Own hole cards may be shared only in `Showdown` and `Runout` step 2 (PROTOCOL §6.7, §6.8). */
function ownHolesAllowed(hand: HandView, kind: ObligationKind): boolean {
  return (
    (kind === ObligationKind.ShowdownReveal && hand.state === HandState.Showdown) ||
    (kind === ObligationKind.RunoutShares && hand.state === HandState.Runout && hand.runoutStep === 2)
  );
}

function requireTable(ctx: Pick<ExecutorContext, 'table'>): { chainId: bigint; core: Address; owner: Address } {
  if (!ctx.table) throw new BlockedActionError('deployment missing');
  return ctx.table;
}

const secs = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

// ------------------------------------------------------------------ shuffle (§2.4, §6.2)

/** The round a shuffle call is built for: the hand's own round or a prepared one (§6.10). */
interface ShuffleTarget {
  tableId: bigint;
  handId: bigint;
  J: ChainPoint;
  deckChain: Hex;
  /** Seat that shuffles round `round`. */
  seat: number;
  round: number;
  inDeck: readonly ChainPoint[] | undefined;
  priority?: ProveOptions['priority'];
}

async function shuffleRound(ctx: ExecutorContext, t: ShuffleTarget) {
  const table = requireTable(ctx);
  const owner = ctx.tableView?.seats[t.seat]?.owner ?? (t.seat === undefined ? undefined : table.owner);
  if (!owner) throw new BlockedActionError(`owner of seat ${t.seat} unknown`);
  const deckIn = t.round === 0 ? deckToChain(initialDeck(ctx.crypto)) : t.inDeck;
  if (!deckIn) throw new BlockedActionError(`input deck of round ${t.round} not loaded`);
  if (deckHashOfChain(deckIn).toLowerCase() !== t.deckChain.toLowerCase()) {
    throw new Error(`input deck does not hash to the deck chain ${t.deckChain}`);
  }
  // The deck-independent part of this round: prepared in the background since J was known, or now.
  // A prepared round is taken once: a failed send draws a new one on the retry (never reused).
  const key = { tableId: t.tableId, handId: t.handId, seat: t.seat, J: t.J, ...(t.priority ? { priority: t.priority } : {}) };
  const prepared: PreparedRound = await (ctx.rounds ?? new ShufflePrecomputer(ctx.prover)).take(key);
  const pctx = proofContext({ domain: 'shuffle', chainId: table.chainId, core: table.core, tableId: t.tableId, handId: t.handId, seat: t.seat, owner });
  const { result, timings } = await ctx.prover.run({ kind: 'shuffle', ctx: pctx, deckIn, prep: prepared.prep }, t.priority ? { priority: t.priority } : undefined);
  const note = `shuffle round ${t.round} proved in ${secs(timings.totalMs)} (prepared ahead in ${secs(prepared.ms)})`;
  return { deckIn, deckOut: result.deck, proof: result.proof, note };
}

export async function buildShuffleCall(ctx: ExecutorContext, tableId: bigint, round: number, last: boolean): Promise<TxCall> {
  const { hand } = ctx;
  const seat = hand.players[round]?.seat;
  if (seat === undefined) throw new Error(`no roster seat for round ${round}`);
  if (last !== (round === hand.n - 1)) throw new Error(`round ${round} of ${hand.n}: last = ${last}`);
  const r = await shuffleRound(ctx, { tableId, handId: hand.handId, J: hand.J, deckChain: hand.deckChain, seat, round, inDeck: ctx.previousDeck });
  return { functionName: last ? 'submitShuffleLast' : 'submitShuffle', args: [tableId, r.deckIn, r.deckOut, r.proof], note: r.note };
}

/**
 * submitNextShuffle / submitNextShuffleLast(tableId, handId, deckIn, deckOut, proof): prepared
 * round `round` of hand `nextHandId` (§6.10) with the preparation's J_next and deck chain; the input
 * of round r ≥ 1 is the preparation's emitted deck of r − 1 (`nextDeck`).
 */
export async function buildNextShuffleCall(ctx: ExecutorContext, tableId: bigint, nextHandId: bigint, round: number, last: boolean): Promise<TxCall> {
  const next = ctx.next;
  if (!next || next.handId !== nextHandId) throw new BlockedActionError(`no preparation of hand ${nextHandId}`);
  if (!preparationWindow(ctx.hand) || ctx.hand.handId + 1n !== nextHandId) throw new BlockedActionError('outside the preparation window');
  if (next.keyMask !== (1 << next.n) - 1 || next.ready || next.round !== round) throw new BlockedActionError(`prepared round ${round} is not due`);
  if (last !== (round === next.n - 1)) throw new Error(`prepared round ${round} of ${next.n}: last = ${last}`);
  const seat = next.roster[round];
  if (seat === undefined) throw new Error(`no seat for prepared round ${round}`);
  const r = await shuffleRound(ctx, {
    tableId,
    handId: nextHandId,
    J: next.J,
    deckChain: next.deckChain,
    seat,
    round,
    inDeck: ctx.nextDeck,
    priority: 'low',
  });
  return {
    functionName: last ? 'submitNextShuffleLast' : 'submitNextShuffle',
    args: [tableId, nextHandId, r.deckIn, r.deckOut, r.proof],
    note: `next hand ${nextHandId}: ${r.note}`,
  };
}

// ------------------------------------------------------------------ keys (§2.2, §6.1, §6.13)

/**
 * A fresh escrow of the board key `boardKey.sk` to the other seats of the current roster (§6.13), with
 * the board key's proof in the escrow domain of hand `handId` (the current hand, or the next one
 * prepared with this roster, §6.10).
 */
async function escrowKey(ctx: ExecutorContext, args: { tableId: bigint; handId: bigint; seat: number; boardKey: KeyPair; priority?: ProveOptions['priority'] }) {
  const { tableView, hand } = ctx;
  const table = requireTable(ctx);
  const { tableId, handId, seat, boardKey } = args;
  if (!tableView) throw new BlockedActionError('table view unavailable (recipient seat keys)');
  const selfIndex = hand.players.findIndex((p) => p.seat === seat);
  if (selfIndex < 0) throw new BlockedActionError(`seat ${seat} is not in the hand`);
  const recipients = escrowRecipients(hand.n, selfIndex).map((r) => {
    const s = hand.players[r.rosterIndex]!.seat;
    const v = tableView.seats[s];
    if (!v) throw new BlockedActionError(`seat ${s} missing from the table view`);
    let encPk: Point;
    try {
      encPk = fromChainPoint(v.encPk);
    } catch {
      throw new BlockedActionError(`seat key of seat ${s} is not a valid key`);
    }
    if (ctx.crypto.isZero(encPk)) throw new BlockedActionError(`seat key of seat ${s} is the identity`);
    return { seat: s, owner: v.owner, encPk };
  });
  // THREAT_MODEL §4.5: escrow shares encrypted to forged seat keys would give the board key away.
  // For a prepared key only the roster and the recipients matter (the turn may move meanwhile).
  const which = handId === hand.handId ? { obligation: { seat, kind: ObligationKind.Key } } : { rosterOnly: true };
  await confirm(ctx, { tableId, hand, ...which, cards: [], recipients });
  const ctxDealer = proofContext({ domain: 'escrow', ...table, tableId, handId, seat });
  const t0 = performance.now();
  const { result: escrow } = await ctx.prover.run(
    { kind: 'escrow', ctxDealer, sk: boardKey.sk, n: hand.n, selfIndex, encPks: recipients.map((r) => toChainPoint(r.encPk)) },
    args.priority ? { priority: args.priority } : undefined,
  );
  const proof = keyProof(ctxDealer, boardKey.sk);
  return { escrow, proof, ms: performance.now() - t0 };
}

/** The `KeyProof` a strict hand's board key carries: not read by the core. */
const NO_KEY_PROOF = { R: ZERO_POINT, z: 0n } as const;

/**
 * The `HandKeys` of `keys` for hand `handId` (§6.1, §6.10): the hand key with a hand-domain key proof;
 * in a resilient hand the board key with an escrow-domain key proof and its escrow, in a strict one
 * `bpk = O` and an empty escrow.
 */
async function handKeysArg(
  ctx: ExecutorContext,
  args: { tableId: bigint; handId: bigint; seat: number; keys: HandKeySet; resilient: boolean; priority?: ProveOptions['priority'] },
) {
  const table = requireTable(ctx);
  const { tableId, handId, seat, keys } = args;
  const pctx = proofContext({ domain: 'hand', ...table, tableId, handId, seat });
  const pk = toChainPoint(keys.hand.pk);
  const pkProof = keyProof(pctx, keys.hand.sk);
  if (!args.resilient) return { arg: { pk, pkProof, bpk: ZERO_POINT, bpkProof: NO_KEY_PROOF, escrow: NO_ESCROW }, note: undefined };
  if (!keys.board) throw new BlockedActionError('board key not derived');
  const { escrow, proof, ms } = await escrowKey(ctx, { tableId, handId, seat, boardKey: keys.board, ...(args.priority ? { priority: args.priority } : {}) });
  return { arg: { pk, pkProof, bpk: toChainPoint(keys.board.pk), bpkProof: proof, escrow }, note: `board key escrow in ${secs(ms)}` };
}

/** submitKey(tableId, keys) (§6.1): the seat's keys for the current hand. */
export async function buildKeyCall(ctx: ExecutorContext, tableId: bigint, seat: number): Promise<TxCall> {
  const { handKeys, hand } = ctx;
  if (!handKeys) throw new BlockedActionError('hand key not derived (master secret missing)');
  const bad = keyGuard(hand, seat);
  if (bad) throw new BlockedActionError(`key refused: ${bad}`);
  const { arg, note } = await handKeysArg(ctx, { tableId, handId: hand.handId, seat, keys: handKeys, resilient: hand.resilient });
  return { functionName: 'submitKey', args: [tableId, arg], ...(note ? { note } : {}) };
}

/**
 * submitNextKey(tableId, handId, participants, keys) (§6.10): the prepared keys of this seat for hand
 * `nextHandId` = current hand + 1 and the current roster (fingerprint `participants`); in a resilient
 * preparation with the board key's escrow to the roster's other seats.
 */
export async function buildNextKeyCall(ctx: ExecutorContext, tableId: bigint, seat: number, nextHandId: bigint, resilient: boolean): Promise<TxCall> {
  const { nextHandKeys, hand } = ctx;
  if (!nextHandKeys) throw new BlockedActionError('next hand key not derived (master secret missing)');
  if (!preparationWindow(hand) || hand.handId + 1n !== nextHandId) throw new BlockedActionError('outside the preparation window');
  if (!hand.players.some((p) => p.seat === seat)) throw new BlockedActionError(`seat ${seat} is not in the hand`);
  const { arg, note } = await handKeysArg(ctx, { tableId, handId: nextHandId, seat, keys: nextHandKeys, resilient, priority: 'low' });
  return {
    functionName: 'submitNextKey',
    args: [tableId, nextHandId, nextHandKeys.fingerprint, arg],
    ...(note ? { note: `next hand ${nextHandId}: ${note}` } : {}),
  };
}

/**
 * join(tableId, seat, buyIn, botKind, encPk, keyProof, inviteSig, grant, grantSig). `botKind`
 * (PROTOCOL §4.2): what the joining program declares, `None` for a person. `encPk` is the seat key
 * (§4.2, §11) with a key proof in the seat domain (handId = 0) of the seat's *owner*. Direct mode (no
 * `grant`): owner = operator = sender, zero grant and empty signature. Grant mode: the session key
 * sends it with the owner's SessionGrant (§4.5).
 */
export async function buildJoinCall(
  _ctx: Pick<ExecutorContext, 'crypto' | 'prover'>,
  args: {
    tableId: bigint;
    seat: number;
    buyIn: bigint;
    /** PROTOCOL §4.2; default `BotKind.None` (a person). */
    botKind?: BotKind;
    /** The seat key of the owner for this table and seat (§11). */
    seatKey: KeyPair;
    /** Chain, core and the seat's owner (the seat-domain context). */
    table: { chainId: bigint; core: Address; owner: Address };
    inviteSig: Hex;
    /** Session grant signed by the owner (grant mode). */
    grant?: { grant: SessionGrant; signature: Hex };
  },
): Promise<TxCall> {
  const pctx = proofContext({ domain: 'seat', ...args.table, tableId: args.tableId, handId: 0n, seat: args.seat });
  return {
    functionName: 'join',
    args: [
      args.tableId,
      args.seat,
      args.buyIn,
      args.botKind ?? BotKind.None,
      toChainPoint(args.seatKey.pk),
      keyProof(pctx, args.seatKey.sk),
      args.inviteSig,
      args.grant?.grant ?? NO_GRANT,
      args.grant?.signature ?? '0x',
    ],
  };
}

// ------------------------------------------------------------------ escrow complaints (§6.13)

/**
 * complainEscrow(tableId, handId, dealerSeat, escrow, K, proof): this seat's escrow share from
 * `dealerSeat` failed the recipient check. The dealer's escrow is confirmed first, against the core's
 * escrow hash (the current hand) or the core's `KeySubmitted` event (a prepared key): `K = sk_enc·B`
 * for a base `B` from a lying endpoint would decrypt another share addressed to this seat
 * (THREAT_MODEL §4.5). Confirmed, `B` is the dealer's own proven board key, and `K` shows nothing
 * the dealer does not know.
 */
export async function buildComplaintCall(ctx: ExecutorContext, tableId: bigint, seat: number, dealerSeat: number, handId: bigint, prepared: boolean): Promise<TxCall> {
  const { hand, seatKey } = ctx;
  if (!seatKey) throw new BlockedActionError('seat key not derived (master secret missing)');
  const bad = ctx.badEscrows?.find((b) => b.dealerSeat === dealerSeat && b.handId === handId && b.prepared === prepared);
  if (!bad) throw new BlockedActionError(`no failed escrow share from seat ${dealerSeat} in hand ${handId}`);
  if (!hand.players.some((p) => p.seat === seat)) throw new BlockedActionError(`seat ${seat} is not in the hand`);
  if (prepared) {
    if (bad.block === undefined) throw new BlockedActionError('block of the prepared escrow unknown');
    await confirm(ctx, { tableId, hand, rosterOnly: true, cards: [], preparedEscrow: { handId, seat: dealerSeat, block: bad.block, hash: bad.hash } });
  } else {
    await confirm(ctx, { tableId, hand, rosterOnly: true, cards: [], escrow: { rosterIndex: bad.dealerRosterIndex, hash: bad.hash } });
  }
  const { K, proof } = complaintEvidence(seatKey.sk, fromChainPoint(bad.bpk));
  return {
    functionName: 'complainEscrow',
    args: [tableId, handId, dealerSeat, bad.escrow, K, proof],
    note: `complaint about the escrow of seat ${dealerSeat}${prepared ? ' (prepared hand)' : ''}`,
  };
}

/**
 * submitRecoveryShares(tableId, escrow, batches) (§8.11): for each owed card of the recovered seat
 * `i`, d = λ_j·s_ij·c1 proven for P = λ_j·P_ij; `escrow` is seat `i`'s escrow from its KeySubmitted
 * event (the core checks it against its escrow hash and computes P from it).
 *
 * THREAT_MODEL §4.5: recovery shares of every helper together decrypt the cards under the recovered
 * seat's key. They are made only for unrevealed community cards whose c1, with the obligation and
 * the escrow hash, the quorum confirms (never for a hole card of the recovered seat).
 */
export async function buildRecoveryCall(ctx: ExecutorContext, tableId: bigint, seat: number, cards: readonly number[]): Promise<TxCall> {
  const { hand, crypto: c } = ctx;
  const bad = recoveryGuard(hand, seat, cards);
  if (bad) throw new BlockedActionError(`recovery refused: ${bad}`);
  const rec = ctx.escrow?.get(hand.recoveredSeat);
  if (!rec) throw new BlockedActionError(`no verified escrow share from seat ${hand.recoveredSeat}`);
  const me = hand.players.findIndex((p) => p.seat === seat);
  if (me < 0 || me === rec.fromRosterIndex) throw new BlockedActionError(`seat ${seat} is not a helper of the hand`);
  if (!samePoint(hand.players[rec.fromRosterIndex]!.bpk, rec.bpk)) throw new BlockedActionError('the escrow is not of the recovered seat\'s board key');
  const withC1 = await readCards(ctx, cards);
  await ownHoleCheck(ctx, seat, withC1, false);
  await confirm(ctx, {
    tableId,
    hand,
    obligation: { seat, kind: ObligationKind.Recovery },
    cards: withC1,
    escrow: { rosterIndex: rec.fromRosterIndex, hash: rec.hash },
  });
  const stmt = recoveryStatement(c, {
    n: hand.n,
    pk: fromChainPoint(rec.bpk),
    escrow: parseEscrow(rec.escrow, hand.n),
    dropped: rec.fromRosterIndex,
    helper: me,
    share: rec.share,
  });
  const { batches, ms } = await proveBatches(ctx, withC1, stmt);
  return {
    functionName: 'submitRecoveryShares',
    args: [tableId, rec.escrow, batches],
    note: `${batches.length} recovery batch(es) for seat ${hand.recoveredSeat} in ${secs(ms)}`,
  };
}

// ------------------------------------------------------------------ shares (§2.3, §6.4 to §6.8)

/**
 * The arguments that name a betting turn (PROTOCOL §7.2): `act(tableId, handId, street,
 * currentBet, action, raiseTo, release)`, as read from the hand view the player decided on.
 */
export function actArgs(hand: HandView, tableId: bigint, action: Action, raiseTo: bigint, release: readonly ShareBatch[] = []) {
  return [tableId, hand.handId, hand.street, hand.currentBet, action, raiseTo, release] as const;
}

/**
 * act(…, Fold, 0, release) of `seat`: a voluntary fold by a holder of the current deck carries
 * release shares for every unrevealed community card (§6.5; after a new deck, §9, its cards); a
 * seat that holds no share of it folds without.
 */
export async function buildFoldCall(ctx: ExecutorContext, tableId: bigint, seat?: number): Promise<TxCall> {
  const hand = ctx.hand;
  const unrevealed = unrevealedCommunity(hand);
  const me = seat ?? (hand.toAct < hand.players.length ? hand.players[hand.toAct]!.seat : -1);
  const holder = hand.players.find((p) => p.seat === me)?.holder ?? true;
  if (unrevealed.length === 0 || !holder) return { functionName: 'act', args: actArgs(hand, tableId, Action.Fold, 0n) };
  const bad = foldReleaseGuard(hand, me, unrevealed);
  if (bad) throw new BlockedActionError(`fold release refused: ${bad}`);
  const withC1 = await readCards(ctx, unrevealed);
  await ownHoleCheck(ctx, me, withC1, false);
  await confirm(ctx, { tableId, hand, cards: withC1 });
  const { batches, ms } = await proveRegular(ctx, withC1);
  return {
    functionName: 'act',
    args: actArgs(hand, tableId, Action.Fold, 0n, batches),
    note: `fold with release (${unrevealed.length} cards) in ${secs(ms)}`,
  };
}

/**
 * setOperator(tableId, newOperator, consentSig) — owner only (PROTOCOL §4.5): the new
 * operator's EIP-712 OperatorConsent signature (`rotateSession`); empty when newOperator is the owner.
 */
export function buildSetOperatorCall(tableId: bigint, newOperator: Address, consentSig: Hex = '0x'): TxCall {
  return { functionName: 'setOperator', args: [tableId, newOperator, consentSig] };
}

/**
 * Share batches of `seat` answering obligation `kind` (one key per batch, `proveRegular`), after the
 * local guards and the quorum check (THREAT_MODEL §4.5).
 */
export async function buildShareBatches(
  ctx: ExecutorContext,
  tableId: bigint,
  seat: number,
  kind: ObligationKind,
  cards: readonly number[],
): Promise<{ batches: ShareBatch[]; ms: number }> {
  const bad = shareGuard(ctx.hand, seat, kind, cards);
  if (bad) throw new BlockedActionError(`shares refused: ${bad}`);
  const withC1 = await readCards(ctx, cards);
  await ownHoleCheck(ctx, seat, withC1, ownHolesAllowed(ctx.hand, kind));
  // Resilient DealHole shares end the seat's complaint window (§6.13): every escrow it judged, the
  // accepted and the wrong ones, must be the core's (a lying endpoint could otherwise hide a wrong
  // share, or fake one the seat then does not complain about, until the window closed).
  const handId = ctx.hand.handId;
  const judged =
    kind === ObligationKind.HoleShares && ctx.hand.resilient
      ? [
          ...[...(ctx.escrow?.values() ?? [])].filter((e) => e.handId === handId).map((e) => ({ rosterIndex: e.fromRosterIndex, hash: e.hash })),
          ...(ctx.badEscrows ?? []).filter((b) => !b.prepared && b.handId === handId).map((b) => ({ rosterIndex: b.dealerRosterIndex, hash: b.hash })),
        ]
      : [];
  await confirm(ctx, { tableId, hand: ctx.hand, obligation: { seat, kind }, cards: withC1, ...(judged.length ? { escrows: judged } : {}) });
  return proveRegular(ctx, withC1);
}

/**
 * Regular shares of `cards`, one key per batch (PROTOCOL §6.4, §6.6, §9.1): hole cards and the cards
 * of a new deck with the full key `q`; a resilient hand's first-deck community cards with the hand
 * key `sk` in `DealHole` (the parts) and with the board key `bk` after it.
 */
async function proveRegular(ctx: ExecutorContext, cards: readonly CardC1[]): Promise<{ batches: ShareBatch[]; ms: number }> {
  const { handKeys, hand } = ctx;
  if (!handKeys) throw new BlockedActionError('hand key not derived');
  const groups = { full: [] as CardC1[], hand: [] as CardC1[], board: [] as CardC1[] };
  for (const k of cards) groups[shareKeyClass(hand, k.index)].push(k);
  const keyOf = { full: fullKey(ctx.crypto, handKeys), hand: handKeys.hand, board: handKeys.board };
  const batches: ShareBatch[] = [];
  let ms = 0;
  for (const cls of ['full', 'hand', 'board'] as const) {
    if (groups[cls].length === 0) continue;
    const key = keyOf[cls];
    if (!key) throw new BlockedActionError('board key not derived');
    const r = await proveBatches(ctx, groups[cls], { P: key.pk, secret: key.sk });
    batches.push(...r.batches);
    ms += r.ms;
  }
  return { batches, ms };
}

/** Batches d_k = w·c1_k with w·G = P, at most 26 cards each. */
async function proveBatches(
  ctx: ExecutorContext,
  cards: readonly CardC1[],
  stmt: { P: Point; secret: bigint },
): Promise<{ batches: ShareBatch[]; ms: number }> {
  const batches: ShareBatch[] = [];
  let ms = 0;
  const byIndex = new Map(cards.map((k) => [k.index, k]));
  for (const group of splitIntoBatches(cards.map((k) => k.index))) {
    const { result, timings } = await ctx.prover.run({
      kind: 'shares',
      P: toChainPoint(stmt.P),
      secret: stmt.secret,
      cards: group.map((index) => ({ index, c1: toChainPoint(byIndex.get(index)!.c1) })),
    });
    ms += timings.totalMs;
    batches.push(result);
  }
  return { batches, ms };
}

// ------------------------------------------------------------------ new deck (PROTOCOL §9)

/**
 * The seat's roster index and its full key `q` (§1), with a check that its keys on chain are this
 * tab's.
 */
function ownHolder(ctx: ExecutorContext, seat: number): { me: number; full: KeyPair } {
  const { hand, handKeys } = ctx;
  if (!handKeys) throw new BlockedActionError('hand key not derived (master secret missing)');
  const me = hand.players.findIndex((p) => p.seat === seat);
  if (me < 0) throw new BlockedActionError(`seat ${seat} is not in the hand`);
  const p = hand.players[me]!;
  if (!samePoint(p.pk, toChainPoint(handKeys.hand.pk))) throw new BlockedActionError('the key of the seat on chain is not this hand key');
  if (hand.resilient && (!handKeys.board || !samePoint(p.bpk, toChainPoint(handKeys.board.pk)))) {
    throw new BlockedActionError('the board key of the seat on chain is not this board key');
  }
  return { me, full: fullKey(ctx.crypto, handKeys) };
}

/** `Q_i = pk_i + bpk_i` of roster index `i` (`pk_i` in a strict hand, §1). */
function fullKeyOf(ctx: ExecutorContext, i: number): Point {
  const p = ctx.hand.players[i]!;
  const pk = fromChainPoint(p.pk);
  return ctx.hand.resilient ? ctx.crypto.add(pk, fromChainPoint(p.bpk)) : pk;
}

/**
 * The seat's two hole cards (deck indices i, i + n) as the core holds them, checked: valid points,
 * the c1 recorded when the deck was first read (`ownHoleC1`), and an accumulator with exactly the
 * other participants' shares (§6.4: the seat's own share is never in it before the showdown).
 */
async function ownHoleCards(ctx: ExecutorContext, me: number): Promise<{ index: number; card: CardSnapshot; c1: Point }[]> {
  const { hand, readCard, crypto: c } = ctx;
  if (!readCard) throw new BlockedActionError('card reader unavailable');
  const others = ((1 << hand.n) - 1) & ~(1 << me);
  return Promise.all(
    holeIndices(hand.n, me).map(async (index, k) => {
      const card = await readCard(index);
      let c1: Point;
      try {
        c1 = fromChainPoint(card.c1);
        fromChainPoint(card.c2);
        fromChainPoint(card.acc);
      } catch {
        throw new BlockedActionError(`hole card ${index} is not a valid ciphertext`);
      }
      if (c.isZero(c1)) throw new BlockedActionError(`c1 of hole card ${index} is the identity`);
      const recorded = ctx.ownHoleC1?.[k];
      if (recorded && !c.eq(recorded, c1)) throw new BlockedActionError(`c1 of hole card ${index} differs from the dealt one`);
      if (card.mask !== others) throw new BlockedActionError(`hole card ${index} lacks shares of the other participants`);
      return { index, card, c1 };
    }),
  );
}

/**
 * submitReencrypt(tableId, holeH1, holeH2, holeProof) (§9.2 step 1): the seat's two hole cards
 * re-encrypted under the hand's `J` (the new deck's key) with the proof of §2.5. Every holder of the
 * new deck owes it, folded or not, in parallel.
 *
 * THREAT_MODEL §4.5: the hole cards are re-encrypted only under a `J` that is the sum of the
 * holders' full keys with this seat's own among them (a key someone else knows would show the
 * cards), confirmed with the hole cards' c1 by the quorum.
 */
export async function buildReencryptCall(ctx: ExecutorContext, tableId: bigint, seat: number, deckGen: number): Promise<TxCall> {
  const { hand, crypto: c } = ctx;
  const bad = reencryptGuard(hand, seat);
  if (bad) throw new BlockedActionError(`re-encryption refused: ${bad}`);
  if (hand.deckGen !== deckGen) throw new BlockedActionError(`the re-encryption of deck ${deckGen} is not due`);
  const { me, full } = ownHolder(ctx, seat);
  let J: Point;
  let sum = c.O;
  try {
    J = fromChainPoint(hand.J);
    for (const i of holderIndices(hand)) sum = c.add(sum, fullKeyOf(ctx, i));
  } catch {
    throw new BlockedActionError('the new deck\'s key or a holder\'s key is not a valid point');
  }
  if (c.isZero(J) || !c.eq(J, sum)) throw new BlockedActionError('the new deck\'s key is not the sum of the holders\' keys');
  const holes = await ownHoleCards(ctx, me);
  await confirm(ctx, { tableId, hand, obligation: { seat, kind: ObligationKind.Reencrypt }, cards: holes.map((h) => ({ index: h.index, c1: h.c1 })) });
  const hole = (k: 0 | 1) => ({ c1: holes[k]!.card.c1, c2: holes[k]!.card.c2, acc: holes[k]!.card.acc });
  const { result, timings } = await ctx.prover.run({ kind: 'reencrypt', sk: full.sk, J: hand.J, holes: [hole(0), hole(1)] });
  return {
    functionName: 'submitReencrypt',
    args: [tableId, result.holeH1, result.holeH2, result.proof],
    note: `new deck ${deckGen}: hole cards re-encrypted in ${secs(timings.totalMs)}`,
  };
}

/**
 * submitRedeal(tableId, deckIn, deckOut, proof) (§9.2 step 2): round `round` of the new deck, by the
 * `round`-th holder (folded or not) in roster order — a shuffle round under the
 * hand's `J` (the new deck's key) with the deck chain from `D0` (round 0 starts from deck_0; later
 * rounds from the previous `RedealRound` deck, `previousDeck`). It uses no secret of the seat.
 */
export async function buildRedealCall(ctx: ExecutorContext, tableId: bigint, seat: number, deckGen: number, round: number): Promise<TxCall> {
  const { hand } = ctx;
  const bad = redealGuard(hand, seat);
  if (bad) throw new BlockedActionError(`redeal round refused: ${bad}`);
  if (hand.deckGen !== deckGen || hand.redealRound !== round) throw new BlockedActionError(`round ${round} of deck ${deckGen} is not due`);
  const r = await shuffleRound(ctx, { tableId, handId: hand.handId, J: hand.J, deckChain: hand.deckChain, seat, round, inDeck: ctx.previousDeck });
  return {
    functionName: 'submitRedeal',
    args: [tableId, r.deckIn, r.deckOut, r.proof],
    note: `new deck ${deckGen}: ${r.note}`,
  };
}

/** The exclusion view of the snapshot for `step` of deck `deckGen`, consistent with the hand view. */
function exclusionView(ctx: ExecutorContext, deckGen: number, step: RedealStep): RedealView {
  const { hand, redeal } = ctx;
  if (!redeal) throw new BlockedActionError('exclusion view unavailable');
  if (hand.deckGen !== deckGen || redeal.deckGen !== deckGen || redeal.step !== step) throw new BlockedActionError(`step ${step} of deck ${deckGen} is not current`);
  if (redeal.passStart !== hand.passStart || redeal.passEnd !== hand.passEnd) throw new BlockedActionError('exclusion view and hand view differ');
  return redeal;
}

/**
 * submitBlinds(tableId, candidates, b1, b2, proof) (§9.3 step 1, §2.8): `B = a·Δ` with a fresh `a`
 * per pair for every target of `candidates`, candidate-major. Nothing secret but the fresh `a`s is
 * used, so the inputs need no quorum: wrong ones only make the transaction fail.
 */
export async function buildBlindsCall(ctx: ExecutorContext, tableId: bigint, seat: number, deckGen: number, candidates: readonly number[]): Promise<TxCall> {
  const { hand, crypto: c } = ctx;
  const bad = exclusionGuard(hand, seat, ObligationKind.Blind, candidates);
  if (bad) throw new BlockedActionError(`blinds refused: ${bad}`);
  const r = exclusionView(ctx, deckGen, RedealStep.Blind);
  let targets: { c1: ChainPoint; c2: ChainPoint }[];
  try {
    targets = exclusionTargets(c, r.holeH1.map(fromChainPoint), r.holeH2.map(fromChainPoint), hand.board).map((t) => ({ c1: toChainPoint(t.c1), c2: toChainPoint(t.c2) }));
  } catch {
    throw new BlockedActionError('a target of the exclusion is not a valid point');
  }
  if (targets.length !== r.targets) throw new BlockedActionError(`${targets.length} targets, the core has ${r.targets}`);
  if (candidates.some((k) => k >= r.candC1.length)) throw new BlockedActionError('a candidate the core does not hold');
  const cands = candidates.map((k) => ({ c1: r.candC1[k]!, c2: r.candC2[k]! }));
  const { result, timings } = await ctx.prover.run({ kind: 'blinds', candidates: cands, targets });
  return {
    functionName: 'submitBlinds',
    args: [tableId, [...candidates], result.b1, result.b2, result.proof],
    note: `new deck ${deckGen}: blinds of candidate(s) ${candidates.join(', ')} in ${secs(timings.totalMs)}`,
  };
}

/**
 * submitOpenings(tableId, candidates, e, proof) (§9.3 step 2): `e = q·S1` for every pair of
 * `candidates`, candidate-major, with one share proof for `P = Q` (the full key, §1).
 *
 * THREAT_MODEL §4.5: `q·S1` for an `S1` an attacker chose would be a decryption share. Every `S1`
 * is checked locally (not the identity, not the c1 of an own hole card, of a re-encrypted hole card
 * or of a candidate) and confirmed against `redealView().pairS1` by the quorum.
 */
export async function buildOpeningsCall(ctx: ExecutorContext, tableId: bigint, seat: number, deckGen: number, candidates: readonly number[]): Promise<TxCall> {
  const { hand, crypto: c } = ctx;
  const bad = exclusionGuard(hand, seat, ObligationKind.Open, candidates);
  if (bad) throw new BlockedActionError(`openings refused: ${bad}`);
  const { me, full } = ownHolder(ctx, seat);
  const r = exclusionView(ctx, deckGen, RedealStep.Open);
  const nt = r.targets;
  if (nt === 0) throw new BlockedActionError('no targets');
  let pairs: { entry: number; S1: Point }[];
  let forbidden: Point[];
  try {
    pairs = candidates.flatMap((k) =>
      Array.from({ length: nt }, (_, t) => {
        const entry = pairIndex(k, t, r.passStart, nt);
        const s1 = r.pairS1[entry];
        if (!s1) throw new BlockedActionError(`pair ${entry} missing from the exclusion view`);
        return { entry, S1: fromChainPoint(s1) };
      }),
    );
    forbidden = [...r.holeH1, ...r.candC1].map(fromChainPoint);
  } catch (e) {
    if (e instanceof BlockedActionError) throw e;
    throw new BlockedActionError('a point of the exclusion view is not valid');
  }
  const own = ctx.ownHoleC1 ?? (ctx.readC1 ? (await readCards(ctx, holeIndices(hand.n, me))).map((x) => x.c1) : []);
  forbidden.push(...own);
  for (const p of pairs) {
    if (c.isZero(p.S1)) throw new BlockedActionError(`S1 of pair ${p.entry} is the identity`);
    if (forbidden.some((f) => c.eq(f, p.S1))) throw new BlockedActionError(`refused: S1 of pair ${p.entry} is the c1 of a card`);
  }
  await confirm(ctx, { tableId, hand, obligation: { seat, kind: ObligationKind.Open, candidates }, cards: [], pairs });
  const { result, timings } = await ctx.prover.run({ kind: 'openings', P: toChainPoint(full.pk), secret: full.sk, S1: pairs.map((p) => toChainPoint(p.S1)) });
  return {
    functionName: 'submitOpenings',
    args: [tableId, [...candidates], result.e, result.proof],
    note: `new deck ${deckGen}: openings of candidate(s) ${candidates.join(', ')} in ${secs(timings.totalMs)}`,
  };
}

/**
 * submitShares(tableId, batches) as the recovered seat's late shares (§8.11): its own board-key shares
 * of every unrevealed community card of the first deck. The recovery then ends and the helpers owe
 * nothing more.
 *
 * THREAT_MODEL §4.5: `bk·c1` only for unrevealed community cards whose c1 the quorum confirms (never
 * an own hole card's).
 */
export async function buildLateSharesCall(ctx: ExecutorContext, tableId: bigint, seat: number, cards: readonly number[]): Promise<TxCall> {
  const { hand, handKeys } = ctx;
  const bad = lateSharesGuard(hand, seat, cards);
  if (bad) throw new BlockedActionError(`late shares refused: ${bad}`);
  if (!handKeys?.board) throw new BlockedActionError('board key not derived (master secret missing)');
  const me = hand.players.findIndex((p) => p.seat === seat);
  if (isZeroPoint(hand.players[me]!.bpk) || !samePoint(hand.players[me]!.bpk, toChainPoint(handKeys.board.pk))) {
    throw new BlockedActionError('the board key of the seat on chain is not this board key');
  }
  const withC1 = await readCards(ctx, cards);
  await ownHoleCheck(ctx, seat, withC1, false);
  await confirm(ctx, { tableId, hand, cards: withC1 });
  const { batches, ms } = await proveBatches(ctx, withC1, { P: handKeys.board.pk, secret: handKeys.board.sk });
  return { functionName: 'submitShares', args: [tableId, batches], note: `late shares (${cards.length} cards) in ${secs(ms)}` };
}

export async function buildCall(ctx: ExecutorContext, a: PlannedAction): Promise<TxCall> {
  switch (a.type) {
    case 'startHand':
      return { functionName: 'startHand', args: [a.tableId] };
    case 'settle':
      return { functionName: 'settle', args: [a.tableId] };
    case 'timeout':
      return { functionName: 'timeout', args: [a.tableId] };
    case 'evict':
      return { functionName: 'evict', args: [a.tableId, a.seat] };
    case 'submitShuffle':
      return buildShuffleCall(ctx, a.tableId, a.round, a.last);
    case 'submitKey':
      return buildKeyCall(ctx, a.tableId, a.seat);
    case 'submitShares': {
      const { batches, ms } = await buildShareBatches(ctx, a.tableId, a.seat, a.kind, a.cards);
      return { functionName: 'submitShares', args: [a.tableId, batches], note: `${batches.length} share batch(es) in ${secs(ms)}` };
    }
    case 'submitLateShares':
      return buildLateSharesCall(ctx, a.tableId, a.seat, a.cards);
    case 'designate':
      return { functionName: 'designate', args: [a.tableId] };
    case 'submitRecoveryShares':
      return buildRecoveryCall(ctx, a.tableId, a.seat, a.cards);
    case 'complainEscrow':
      return buildComplaintCall(ctx, a.tableId, a.seat, a.dealerSeat, a.complaintHandId, a.prepared);
    case 'submitReencrypt':
      return buildReencryptCall(ctx, a.tableId, a.seat, a.deckGen);
    case 'submitRedeal':
      return buildRedealCall(ctx, a.tableId, a.seat, a.deckGen, a.round);
    case 'submitBlinds':
      return buildBlindsCall(ctx, a.tableId, a.seat, a.deckGen, a.candidates);
    case 'submitOpenings':
      return buildOpeningsCall(ctx, a.tableId, a.seat, a.deckGen, a.candidates);
    case 'submitNextKey':
      return buildNextKeyCall(ctx, a.tableId, a.seat, a.nextHandId, a.resilient);
    case 'submitNextShuffle':
      return buildNextShuffleCall(ctx, a.tableId, a.nextHandId, a.round, a.last);
  }
}

/** Errors that mean "someone else already did it" for permissionless triggers. */
export function isBenignRace(a: PlannedAction, errorName: string): boolean {
  switch (a.type) {
    case 'settle':
    case 'startHand':
      return errorName === 'WrongState';
    case 'timeout':
      return errorName === 'WrongState' || errorName === 'DeadlineNotReached';
    case 'evict':
      return errorName === 'NotSeated' || errorName === 'NotSittingOut' || errorName === 'EvictTooEarly';
    case 'submitNextKey':
    case 'submitNextShuffle':
      // §6.10: the window closed (startHand), the participants changed, or the step was made.
      return ['WrongState', 'StaleAction', 'AlreadyFulfilled', 'NotYourTurn'].includes(errorName);
    case 'submitShares':
    case 'submitRecoveryShares':
    case 'designate':
      // PROTOCOL §6.11: sent in the block that opened the phases; the next block draws.
      return errorName === 'DesignationPending';
    case 'submitLateShares':
      // §8.11: the helpers' recovery shares completed first, or the hand moved on.
      return ['NotObligated', 'WrongState', 'BadCardSet'].includes(errorName);
    case 'complainEscrow':
      // §6.13: the window closed (the hand moved on, the preparation was discarded or adopted).
      return errorName === 'WrongState';
    default:
      return false;
  }
}
