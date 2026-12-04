// SPDX-License-Identifier: UNLICENSED
// Derives the planner's LocalSecrets facts from chain data and the tab's secrets: the input deck of
// the next shuffle round (from the previous round's event, checked against the deck chain,
// PROTOCOL §6.2; the shuffle rounds of a new deck alike, §9.2) and the hand-key check.
import { decodeEventLog, type Log } from 'viem';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import { HandState, RedealStep, isZeroPoint, samePoint, type ChainPoint, type HandView, type NextHandView, type TableView } from '../chain/types';
import type { Hex } from 'viem';
import { toChainPoint, type Crypto } from '../protocol/crypto';
import type { Point } from '../protocol/constants';
import { handKeyPair, participantsFingerprint, preparedHandKeyPair, type HandKeyParams, type KeyPair } from '../protocol/keys';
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
  /** The round: the `round`-th shuffler (a holder that is not folded) in roster order. */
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
 * events of the current generation (`redealEvents`; one per shuffler, the folded holders do not
 * shuffle).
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
 * roster with their owners.
 */
export function rosterFingerprint(hand: HandView, table: TableView): Hex {
  return participantsFingerprint(hand.players.map((p) => ({ seat: p.seat, owner: table.seats[p.seat]!.owner })));
}

/**
 * The key of this seat for the next hand, prepared for the current roster (§6.10, §11 prepared hand
 * key), with the fingerprint it was made for (`submitNextKey` names it, and the contract refuses it
 * for other participants). `p.handId` is the current hand; the key is for `p.handId + 1`.
 */
export function nextHandKeyPair(c: Crypto, master: Uint8Array, p: HandKeyParams, hand: HandView, table: TableView): KeyPair & { fingerprint: Hex } {
  const fingerprint = rosterFingerprint(hand, table);
  return { ...preparedHandKeyPair(c, master, { ...p, handId: p.handId + 1n, fingerprint }), fingerprint };
}

/**
 * The hand key this seat holds in `hand` (§11): the hand key, or — when the hand adopted this seat's
 * prepared key (§6.10) — the prepared hand key for its participants, whichever the chain has.
 * While the seat has no key on chain yet, the hand key (what KeyGen submits).
 */
export function currentHandKeyPair(c: Crypto, master: Uint8Array, p: HandKeyParams, hand: HandView, table: TableView): KeyPair {
  const own = handKeyPair(c, master, p);
  const onChain = hand.players.find((x) => x.seat === p.seat)?.pk;
  if (!onChain || isZeroPoint(onChain) || samePoint(onChain, toChainPoint(own.pk))) return own;
  const prepared = preparedHandKeyPair(c, master, { ...p, fingerprint: rosterFingerprint(hand, table) });
  return samePoint(onChain, toChainPoint(prepared.pk)) ? prepared : own;
}

/** Compares the derived hand pk with the on-chain pk of our roster entry. */
export function handKeyCheck(hand: HandView, rosterIndex: number | null, derivedPk: Point | null): boolean | null {
  if (rosterIndex === null || !derivedPk) return null;
  const onChain = hand.players[rosterIndex]?.pk;
  if (!onChain || isZeroPoint(onChain)) return null;
  return samePoint(onChain, toChainPoint(derivedPk));
}
