// SPDX-License-Identifier: MIT OR Apache-2.0
// Derives the planner's LocalSecrets facts from chain data and the tab's secrets: the input deck of
// the next shuffle round (from the previous round's event, checked against the deck chain,
// PROTOCOL §6.2; the shuffle rounds of a new deck alike, §9.2), the keys of the seat and their check
// against the chain, and the escrow shares of board keys addressed to this seat with the recipient
// check of §6.13 (a wrong share becomes a complaint).
import { decodeEventLog, type Log } from 'viem';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import { HandState, RedealStep, isZeroPoint, samePoint, type ChainPoint, type HandView, type NextHandView, type TableView } from '../chain/types';
import type { Address, Hex } from 'viem';
import { fromChainPoint, toChainPoint, type Crypto } from '../protocol/crypto';
import { proofContext } from '../protocol/ctx';
import { escrowHash, openEscrowShare, parseEscrow, type ChainKeyEscrow } from '../protocol/escrow';
import {
  boardKeyPair,
  handKeyPair,
  participantsFingerprint,
  preparedBoardKeyPair,
  preparedHandKeyPair,
  type HandKeyParams,
  type HandKeySet,
} from '../protocol/keys';
import { deckHashOfChain } from '../protocol/shuffle';
import type { PreviousDeckStatus } from './planner';

export interface ShuffleRoundEvent {
  handId: bigint;
  round: number;
  /** `Point[104]`, card i as c1 at 2i and c2 at 2i + 1. */
  deck: ChainPoint[];
}

function decode(log: Log): { eventName: string; args: unknown } | null {
  try {
    return decodeEventLog({ abi: iTrustPokerAbi, data: log.data, topics: log.topics }) as { eventName: string; args: unknown };
  } catch {
    return null; // not an ITrustPoker event
  }
}

/** Decodes the `ShuffleRound` events among raw hand logs. */
export function shuffleRoundEvents(logs: readonly Log[]): ShuffleRoundEvent[] {
  const out: ShuffleRoundEvent[] = [];
  for (const log of logs) {
    const ev = decode(log);
    if (ev?.eventName !== 'ShuffleRound') continue;
    const a = ev.args as { handId: bigint; round: number; deck: readonly ChainPoint[] };
    out.push({ handId: a.handId, round: Number(a.round), deck: [...a.deck] });
  }
  return out;
}

/** A shuffle round of a new deck (`RedealRound`, PROTOCOL §9.2 step 2). */
export interface RedealRoundEvent {
  handId: bigint;
  deckGen: number;
  /** The round: the `round`-th holder (folded or not) in roster order. */
  round: number;
  /** The output deck, the next round's input (`Point[104]`). */
  deck: ChainPoint[];
}

/** Decodes the `RedealRound` events among raw hand logs. */
export function redealRoundEvents(logs: readonly Log[]): RedealRoundEvent[] {
  const out: RedealRoundEvent[] = [];
  for (const log of logs) {
    const ev = decode(log);
    if (ev?.eventName !== 'RedealRound') continue;
    const a = ev.args as { handId: bigint; round: number; deckGen: number; deck: readonly ChainPoint[] };
    out.push({ handId: a.handId, deckGen: Number(a.deckGen), round: Number(a.round), deck: [...a.deck] });
  }
  return out;
}

export interface PreviousDeck {
  status: PreviousDeckStatus;
  /** The input deck of the next round (`Point[104]`): the deck emitted in round r − 1. */
  deck?: ChainPoint[];
}

/**
 * Input deck of the current shuffle round r ≥ 1: the deck emitted in round r − 1, accepted when its
 * DeckHash is the hand's deck chain (§6.2). The core verified that round's proof against exactly
 * this deck, so a mismatch means the event came from a lying endpoint: the round waits. In the
 * shuffle of a new deck (PROTOCOL §9.2 step 2) the same for its rounds, from the `RedealRound`
 * events of the current generation (`redealEvents`; one per holder, folded or not).
 */
export function previousDeck(hand: HandView, events: readonly ShuffleRoundEvent[], redealEvents: readonly RedealRoundEvent[] = []): PreviousDeck {
  if (hand.state === HandState.Redeal && hand.redealStep === RedealStep.Shuffle && hand.redealRound > 0) {
    const gen = redealEvents.filter((e) => e.handId === hand.handId && e.deckGen === hand.deckGen);
    return emittedDeck(hand.handId, hand.redealRound - 1, hand.deckChain, gen);
  }
  if (hand.state !== HandState.Shuffle || hand.shuffleRound === 0) return { status: 'valid' };
  return emittedDeck(hand.handId, hand.shuffleRound - 1, hand.deckChain, events);
}

/**
 * Input deck of the next prepared shuffle round of the preparation `next` (§6.10): the deck emitted
 * in prepared round `next.round − 1`, accepted when its DeckHash is the preparation's deck chain.
 */
export function preparedDeck(next: NextHandView | undefined, events: readonly ShuffleRoundEvent[]): PreviousDeck {
  if (!next || next.handId === 0n || next.round === 0) return { status: 'valid' };
  return emittedDeck(next.handId, next.round - 1, next.deckChain, events);
}

/**
 * The deck emitted in round `round` of hand `handId` whose DeckHash is `chain`. A preparation opened
 * again (§6.10) may leave older events of the same hand and round: the one on the chain counts.
 */
function emittedDeck(handId: bigint, round: number, chain: Hex, events: readonly { handId: bigint; round: number; deck: ChainPoint[] }[]): PreviousDeck {
  const all = events.filter((e) => e.handId === handId && e.round === round);
  if (all.length === 0) return { status: 'unavailable' };
  for (const ev of [...all].reverse()) {
    try {
      if (deckHashOfChain(ev.deck).toLowerCase() === chain.toLowerCase()) return { status: 'valid', deck: ev.deck };
    } catch {
      // malformed event data
    }
  }
  return { status: 'mismatch' };
}

/**
 * Fingerprint F (§6.10) of the participants of `hand` as seated in `table` now: the seats of its
 * roster with their owners and seat keys.
 */
export function rosterFingerprint(hand: HandView, table: TableView): Hex {
  return participantsFingerprint(
    hand.players.map((p) => {
      const s = table.seats[p.seat]!;
      return { seat: p.seat, owner: s.owner, encPk: fromChainPoint(s.encPk) };
    }),
  );
}

/**
 * The keys of this seat for the next hand, prepared for the current roster (§6.10, §11 prepared hand
 * key and prepared board key), with the fingerprint they were made for (`submitNextKey` names it, and
 * the contract refuses them for other participants). `p.handId` is the current hand; the keys are for
 * `p.handId + 1`. The board key is used only by a resilient preparation.
 */
export function nextHandKeys(c: Crypto, master: Uint8Array, p: HandKeyParams, hand: HandView, table: TableView): HandKeySet & { fingerprint: Hex } {
  const fingerprint = rosterFingerprint(hand, table);
  const q = { ...p, handId: p.handId + 1n, fingerprint };
  return { hand: preparedHandKeyPair(c, master, q), board: preparedBoardKeyPair(c, master, q), fingerprint };
}

/**
 * The keys this seat holds in `hand` (§6.1, §11): the hand key and, in a resilient hand, the board
 * key; or — when the hand adopted this seat's prepared keys (§6.10) — the prepared ones for its
 * participants, whichever the chain has. While the seat has no key on chain yet, the hand's own keys
 * (what KeyGen submits).
 */
export function currentHandKeys(c: Crypto, master: Uint8Array, p: HandKeyParams, hand: HandView, table: TableView): HandKeySet {
  const own: HandKeySet = { hand: handKeyPair(c, master, p), board: hand.resilient ? boardKeyPair(c, master, p) : null };
  const onChain = hand.players.find((x) => x.seat === p.seat)?.pk;
  if (!onChain || isZeroPoint(onChain) || samePoint(onChain, toChainPoint(own.hand.pk))) return own;
  const q = { ...p, fingerprint: rosterFingerprint(hand, table) };
  const prepared = preparedHandKeyPair(c, master, q);
  if (!samePoint(onChain, toChainPoint(prepared.pk))) return own;
  return { hand: prepared, board: hand.resilient ? preparedBoardKeyPair(c, master, q) : null };
}

/**
 * Compares the derived keys with the on-chain keys of our roster entry: the hand key, and in a
 * resilient hand the board key (null: not yet comparable).
 */
export function handKeyCheck(hand: HandView, rosterIndex: number | null, keys: HandKeySet | null): boolean | null {
  if (rosterIndex === null || !keys) return null;
  const p = hand.players[rosterIndex];
  if (!p || isZeroPoint(p.pk)) return null;
  if (!samePoint(p.pk, toChainPoint(keys.hand.pk))) return false;
  if (!hand.resilient) return true;
  if (!p.bpk || isZeroPoint(p.bpk) || !keys.board) return false;
  return samePoint(p.bpk, toChainPoint(keys.board.pk));
}

// ------------------------------------------------------------------ key escrow (§6.13)

/**
 * Whether a complaint about a prepared escrow discarded the preparation of hand `nextHandId`
 * (`EscrowComplaint` with `prepared`). The client then leaves that hand to start the normal way:
 * preparing it again would let a cheating dealer make every seat re-key and re-escrow in a loop at
 * no cost to itself.
 */
export function preparationDiscarded(logs: readonly Log[], nextHandId: bigint): boolean {
  for (const log of logs) {
    const ev = decode(log);
    if (ev?.eventName !== 'EscrowComplaint') continue;
    const a = ev.args as { handId: bigint; prepared: boolean };
    if (a.prepared && a.handId === nextHandId) return true;
  }
  return false;
}

export interface KeySubmittedEvent {
  handId: bigint;
  /** Block of the event, when known (a log from the chain). */
  block?: bigint;
  seat: number;
  /** The hand key. */
  pk: ChainPoint;
  /** The board key (§6.1); O in a strict hand. */
  bpk: ChainPoint;
  /** The board key's escrow: empty in strict hands; slot order (n − 1 recipients). */
  escrow: ChainKeyEscrow;
}

/** Decodes the `KeySubmitted` events (hand keys and prepared keys, with their escrows) among raw logs. */
export function keySubmittedEvents(logs: readonly Log[]): KeySubmittedEvent[] {
  const out: KeySubmittedEvent[] = [];
  for (const log of logs) {
    const ev = decode(log);
    if (ev?.eventName !== 'KeySubmitted') continue;
    const a = ev.args as { handId: bigint; seat: number; pk: ChainPoint; bpk: ChainPoint; escrow: ChainKeyEscrow };
    out.push({
      handId: a.handId,
      ...(log.blockNumber != null ? { block: log.blockNumber } : {}),
      seat: Number(a.seat),
      pk: a.pk,
      bpk: a.bpk,
      escrow: { A: [...a.escrow.A], ct: [...a.escrow.ct] },
    });
  }
  return out;
}

/** A share of another seat's board key that this seat received in a hand. SECRET: `share`. */
export interface ReceivedEscrowShare {
  handId: bigint;
  /** Seat index of the escrowing player (the recovered seat, should it fail). */
  fromSeat: number;
  fromRosterIndex: number;
  /** The dealer's board key in the hand (the escrowed key, §6.13). */
  bpk: ChainPoint;
  /** s_ij, verified: s·G = P_ij (§6.13). */
  share: bigint;
  /** The dealer's escrow (re-supplied with recovery shares and complaints). */
  escrow: ChainKeyEscrow;
  /** keccak256(abi.encode(bpk, A, ct)), to compare with the core's escrow hash. */
  hash: Hex;
}

/** An escrow addressed to this seat that fails the recipient check: the seat must complain (§6.13). */
export interface BadEscrow {
  handId: bigint;
  /** True for an escrow of the open preparation (§6.10). */
  prepared: boolean;
  dealerSeat: number;
  dealerRosterIndex: number;
  /** The dealer's board key in that hand or preparation: the base of the complaint (bound by `hash`). */
  bpk: ChainPoint;
  escrow: ChainKeyEscrow;
  hash: Hex;
  /** Block of the dealer's `KeySubmitted` event (a prepared escrow is confirmed by it, §6.10). */
  block?: bigint;
}

export interface EscrowContext {
  chainId: bigint;
  core: Address;
  tableId: bigint;
  /** The table view: the dealers' owners (their escrow context). */
  table: TableView;
}

/**
 * The recipient check of §6.13 for every escrow addressed to `mySeat` in `hand` and, if open, in the
 * preparation `next` (its roster is the hand's): opens each share with the seat key; a share that
 * fails is reported in `bad`. The last event of a seat and hand counts (a preparation opened again,
 * §6.10, may leave an older one). Keyed by the escrowing seat (`shares`: current hand only).
 * `complete`: every escrow addressed to this seat in the current hand has been read and judged; its
 * `DealHole` shares end its complaint window (§6.13), so they wait for it.
 */
export function receivedEscrowShares(
  c: Crypto,
  args: {
    hand: HandView;
    next?: NextHandView;
    mySeat: number | null;
    skEnc: bigint | null;
    events: readonly KeySubmittedEvent[];
    ctx: EscrowContext;
  },
): { shares: Map<number, ReceivedEscrowShare>; bad: BadEscrow[]; complete: boolean } {
  const { hand, next, mySeat, skEnc } = args;
  const shares = new Map<number, ReceivedEscrowShare>();
  const bad: BadEscrow[] = [];
  const complete = (): boolean => !hand.resilient || shares.size + bad.filter((b) => !b.prepared).length >= hand.n - 1;
  if (mySeat === null || skEnc === null) return { shares, bad, complete: !hand.resilient };
  const me = hand.players.findIndex((p) => p.seat === mySeat);
  if (me < 0) return { shares, bad, complete: true };
  // For each hand: its events from its first block on, and the roster bits whose key is in. A
  // preparation opened again (or discarded by a complaint, §6.10) leaves older KeySubmitted events of
  // the same hand id before its `startBlock`; they are not its escrows.
  const hands: { handId: bigint; prepared: boolean; from: bigint; keys: number | null }[] = [];
  if (hand.resilient && hand.state !== HandState.Idle) hands.push({ handId: hand.handId, prepared: false, from: hand.startBlock, keys: null });
  if (next && next.resilient && next.handId === hand.handId + 1n && next.fingerprintMatches) {
    hands.push({ handId: next.handId, prepared: true, from: next.startBlock, keys: next.keyMask });
  }
  for (const { handId, prepared, from, keys } of hands) {
    const latest = new Map<number, KeySubmittedEvent>();
    for (const ev of args.events) {
      if (ev.handId !== handId || ev.seat === mySeat) continue;
      if (ev.block !== undefined && ev.block < from) continue;
      latest.set(ev.seat, ev);
    }
    for (const ev of latest.values()) {
      const dealer = hand.players.findIndex((p) => p.seat === ev.seat);
      if (dealer < 0) continue;
      if (keys !== null && ((keys >> dealer) & 1) === 0) continue; // no prepared key of this dealer now
      if (keys === null && !samePoint(hand.players[dealer]!.bpk, ev.bpk)) continue; // not the key on chain
      if (isZeroPoint(ev.bpk)) continue; // no escrow (a strict hand's key)
      const hash = escrowHash(ev.bpk, ev.escrow);
      const owner = args.ctx.table.seats[ev.seat]?.owner;
      if (!owner) continue;
      let share: bigint | null;
      try {
        const parsed = parseEscrow(ev.escrow, hand.n);
        const ctxDealer = proofContext({ domain: 'escrow', chainId: args.ctx.chainId, core: args.ctx.core, tableId: args.ctx.tableId, handId, seat: ev.seat, owner });
        share = openEscrowShare(c, { ctxDealer, pk: fromChainPoint(ev.bpk), escrow: parsed, dealer, me, skEnc });
      } catch {
        continue; // malformed event data: the core accepts only well-formed escrows, so not on chain
      }
      if (share === null) {
        bad.push({ handId, prepared, dealerSeat: ev.seat, dealerRosterIndex: dealer, bpk: ev.bpk, escrow: ev.escrow, hash, ...(ev.block !== undefined ? { block: ev.block } : {}) });
      } else if (!prepared) {
        shares.set(ev.seat, { handId, fromSeat: ev.seat, fromRosterIndex: dealer, bpk: ev.bpk, share, escrow: ev.escrow, hash });
      }
    }
  }
  return { shares, bad, complete: complete() };
}
