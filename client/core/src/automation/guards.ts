// SPDX-License-Identifier: MIT OR Apache-2.0
// Local guards before a secret-dependent computation (docs/THREAT_MODEL.md section 4.5).
//
// A decryption share q·c1 for a c1 an attacker chose decrypts that card, a hand-key part sk·c1 of an
// own hole card would let the holders of the board key open it (docs/BOARD_KEY.md L1), recovery
// shares for a player's hole card would let the helpers together open it, escrow shares encrypted to
// attacker keys rebuild the board key, and a hole card re-encrypted under a key an attacker knows
// shows it. The
// client reads obligations, card ciphertexts and keys from RPC endpoints, which may lie. These checks need no second source: they
// only refuse requests that an honest chain can never make, whatever an endpoint says. The quorum
// check (chain/quorum.ts) then confirms the data the request uses against independent endpoints.
import { communityIndices, holeIndices, streetIndices } from '../protocol/cards';
import { HandState, NONE, ObligationKind, RedealStep, type HandView } from '../chain/types';

/** Deck indices of the community cards not on the board yet. */
export function unrevealedCommunity(hand: HandView): number[] {
  return communityIndices(hand.n).filter((_, k) => hand.board[k] === 0);
}

function rosterOf(hand: HandView, seat: number): number | null {
  const i = hand.players.findIndex((p) => p.seat === seat);
  return i < 0 ? null : i;
}

const boardComplete = (hand: HandView): boolean => hand.board.length === 5 && hand.board.every((c) => c !== 0);

const subset = (cards: readonly number[], allowed: readonly number[]): boolean => cards.every((c) => allowed.includes(c));

/**
 * Why a regular share batch of `seat` for `cards` under obligation `kind` must not be computed in
 * this hand view, or null when it may. Own hole cards are shared only in `Showdown` and `Runout`
 * step 2, after the whole board is public (PROTOCOL §6.7, §6.8); every other kind covers only the
 * cards the protocol owes in that state.
 */
export function shareGuard(hand: HandView, seat: number, kind: ObligationKind, cards: readonly number[]): string | null {
  const me = rosterOf(hand, seat);
  if (me === null) return `seat ${seat} is not in the hand`;
  if (cards.length === 0) return 'no cards';
  if (new Set(cards).size !== cards.length) return 'repeated card';
  const n = hand.n;
  const own = holeIndices(n, me);
  const allHoles = Array.from({ length: 2 * n }, (_, i) => i);
  const others = allHoles.filter((i) => !own.includes(i));
  const open = unrevealedCommunity(hand);
  const p = hand.players[me]!;
  switch (kind) {
    case ObligationKind.HoleShares: {
      if (hand.state !== HandState.DealHole) return 'hole shares outside DealHole';
      // PROTOCOL §6.4: a resilient hand's DealHole also carries the hand-key parts of the five
      // community cards of the final deck, and nothing else.
      const parts = hand.resilient && hand.deckGen === 0 ? communityIndices(n) : [];
      return subset(cards, [...others, ...parts]) ? null : 'DealHole covers only the other players\' hole cards and the community parts';
    }
    case ObligationKind.StreetShares: {
      if (hand.state !== HandState.Reveal) return 'street shares outside Reveal';
      // PROTOCOL §6.6: every non-folded player owes them, all-in or not.
      if (p.folded) return 'street shares from a folded seat';
      if (!p.holder) return 'community shares from a seat that holds no share of the current deck';
      if (hand.street < 1 || hand.street > 3) return 'Reveal without a postflop street';
      return subset(cards, streetIndices(n, hand.street).filter((i) => open.includes(i)))
        ? null
        : 'street shares may cover only the unrevealed cards of the current street';
    }
    case ObligationKind.Release:
      if (hand.state !== HandState.Reveal && !(hand.state === HandState.Runout && hand.runoutStep === 1)) {
        return 'release outside Reveal and Runout step 1';
      }
      // PROTOCOL §6.6: only a folded holder of the current deck releases, and only once.
      if (!p.folded) return 'a release from a seat that has not folded';
      if (!p.holder) return 'a release from a seat that holds no share of the current deck';
      if (p.released) return 'a release from a seat already released';
      return subset(cards, open) ? null : 'a release may cover only unrevealed community cards';
    case ObligationKind.RunoutShares:
      if (hand.state !== HandState.Runout) return 'runout shares outside Runout';
      if (p.folded) return 'runout shares from a folded seat';
      if (hand.runoutStep === 1) {
        if (!p.holder) return 'community shares from a seat that holds no share of the current deck';
        return subset(cards, open) ? null : 'Runout step 1 covers only unrevealed community cards';
      }
      if (hand.runoutStep === 2) {
        if (!boardComplete(hand)) return 'Runout step 2 before the board is complete';
        return subset(cards, own) ? null : 'Runout step 2 covers only the own hole cards';
      }
      return 'unknown Runout step';
    case ObligationKind.ShowdownReveal:
      if (hand.state !== HandState.Showdown) return 'showdown reveal outside Showdown';
      if (p.folded) return 'showdown reveal from a folded seat';
      if (!boardComplete(hand)) return 'showdown before the board is complete';
      return subset(cards, own) ? null : 'a showdown reveal covers only the own hole cards';
    default:
      return `obligation kind ${kind} carries no regular shares`;
  }
}

/**
 * Why the release carried by a voluntary fold must not be computed now, or null (PROTOCOL §6.5):
 * exactly the unrevealed community cards, from a holder of the current deck (a seat that
 * holds none folds without a release).
 */
export function foldReleaseGuard(hand: HandView, seat: number, cards: readonly number[]): string | null {
  const me = rosterOf(hand, seat);
  if (me === null) return `seat ${seat} is not in the hand`;
  if (hand.state !== HandState.Bet) return 'fold outside Bet';
  if (hand.toAct !== me) return 'not this seat\'s turn';
  if (!hand.players[me]!.holder) return 'the seat holds no share of the current deck';
  const open = unrevealedCommunity(hand);
  return cards.length === open.length && subset(cards, open) ? null : 'a fold releases exactly the unrevealed community cards';
}

/**
 * Why recovery shares of helper `seat` for the recovered seat must not be computed now, or null
 * (PROTOCOL §8.11): only in a resilient hand whose recovered seat is folded and penalized, on the
 * hand's first deck, in `Reveal` or `Runout` step 1, by another participant, for unrevealed
 * community cards only (never a hole card: recovery shares for it would let the helpers open it).
 */
export function recoveryGuard(hand: HandView, seat: number, cards: readonly number[]): string | null {
  if (!hand.resilient) return 'recovery in a strict hand';
  if (hand.state !== HandState.Reveal && !(hand.state === HandState.Runout && hand.runoutStep === 1)) {
    return 'recovery outside Reveal and Runout step 1';
  }
  if (hand.deckGen !== 0) return 'recovery on a new deck';
  if (hand.recoveredSeat === NONE) return 'no recovered seat';
  const me = rosterOf(hand, seat);
  const d = rosterOf(hand, hand.recoveredSeat);
  if (me === null || d === null || me === d) return 'helper or recovered seat not in the hand';
  const dp = hand.players[d]!;
  if (!dp.folded || !dp.penalized) return 'the recovered seat has not failed';
  if (cards.length === 0 || new Set(cards).size !== cards.length) return 'empty or repeated card set';
  return subset(cards, unrevealedCommunity(hand)) ? null : 'recovery covers only unrevealed community cards';
}

/**
 * Why the recovered seat's late shares (PROTOCOL §8.11: its own board-key shares) must not be computed
 * now, or null: only in a resilient hand, on its first deck, in `Reveal` or `Runout` step 1, by the
 * recovered seat itself, for exactly the unrevealed community cards.
 */
export function lateSharesGuard(hand: HandView, seat: number, cards: readonly number[]): string | null {
  if (!hand.resilient) return 'late shares in a strict hand';
  if (hand.state !== HandState.Reveal && !(hand.state === HandState.Runout && hand.runoutStep === 1)) {
    return 'late shares outside Reveal and Runout step 1';
  }
  if (hand.deckGen !== 0) return 'late shares on a new deck';
  if (hand.recoveredSeat !== seat) return 'not the recovered seat';
  const open = unrevealedCommunity(hand);
  if (cards.length !== open.length || !subset(cards, open)) return 'late shares cover exactly the unrevealed community cards';
  return null;
}

/** Why a key (with an escrow in a resilient hand) must not be computed now, or null. */
export function keyGuard(hand: HandView, seat: number): string | null {
  if (hand.state !== HandState.KeyGen) return 'key outside KeyGen';
  return rosterOf(hand, seat) === null ? `seat ${seat} is not in the hand` : null;
}

// ------------------------------------------------------------------ new deck (PROTOCOL §9)

/**
 * Roster indices of the holders of the current deck, in roster order (§9.1). For a new deck they
 * are every participant that has not failed in the hand, folded or not.
 */
export function holderIndices(hand: HandView): number[] {
  const out: number[] = [];
  hand.players.forEach((p, i) => {
    if (p.holder) out.push(i);
  });
  return out;
}

/** Roster indices of the players of a new deck still in the pot (§9): the holders that are not folded. */
export function contenderHolderIndices(hand: HandView): number[] {
  return holderIndices(hand).filter((i) => !hand.players[i]!.folded);
}

/** Targets of the exclusion (§9.3): two hole cards per holder (folded ones included) and every card on the board. */
export function exclusionTargetCount(hand: HandView): number {
  return 2 * holderIndices(hand).length + hand.board.filter((c) => c !== 0).length;
}

/**
 * Why the hole re-encryption of `seat` for a new deck (§9.2 step 1) must not be computed now, or
 * null: in `Redeal` step `Reencrypt`, by a holder of the new deck (folded or not), with two or more
 * players left in the pot. The caller also checks `J` against the holders' keys (THREAT_MODEL §4.5: under a key
 * someone else knows, the re-encrypted cards would show).
 */
export function reencryptGuard(hand: HandView, seat: number): string | null {
  const me = rosterOf(hand, seat);
  if (me === null) return `seat ${seat} is not in the hand`;
  if (hand.state !== HandState.Redeal || hand.redealStep !== RedealStep.Reencrypt) return 're-encryption outside the Redeal re-encryption step';
  if (contenderHolderIndices(hand).length < 2) return 'a new deck needs two or more players left in the pot';
  if (!holderIndices(hand).includes(me)) return 'the seat holds no share of the new deck';
  return null;
}

/**
 * Why the shuffle round of a new deck (§9.2 step 2) of `seat` must not be computed now, or null: in
 * `Redeal` step `Shuffle`, by the `redealRound`-th holder (folded or not) in roster order. A round
 * uses no secret of the seat: wrong chain data only makes the transaction fail.
 */
export function redealGuard(hand: HandView, seat: number): string | null {
  const me = rosterOf(hand, seat);
  if (me === null) return `seat ${seat} is not in the hand`;
  if (hand.state !== HandState.Redeal || hand.redealStep !== RedealStep.Shuffle) return 'redeal round outside the Redeal shuffle';
  if (contenderHolderIndices(hand).length < 2) return 'a new deck needs two or more players left in the pot';
  const holders = holderIndices(hand);
  if (!holders.includes(me)) return 'the seat holds no share of the new deck';
  if (holders[hand.redealRound] !== me) return `round ${hand.redealRound} belongs to another holder`;
  return null;
}

/**
 * Why the blinds (`Blind`) or openings (`Open`) of exclusion `candidates` (§9.3) of `seat` must not
 * be computed now, or null: in the matching `Redeal` step, by a holder (folded or not), for
 * distinct candidates of the current pass.
 */
export function exclusionGuard(hand: HandView, seat: number, kind: ObligationKind, candidates: readonly number[]): string | null {
  const me = rosterOf(hand, seat);
  if (me === null) return `seat ${seat} is not in the hand`;
  const step = kind === ObligationKind.Blind ? RedealStep.Blind : kind === ObligationKind.Open ? RedealStep.Open : null;
  if (step === null) return `obligation kind ${kind} is not a step of the exclusion`;
  if (hand.state !== HandState.Redeal || hand.redealStep !== step) return 'exclusion step not current';
  if (!holderIndices(hand).includes(me)) return 'the seat holds no share of the new deck';
  if (candidates.length === 0) return 'no candidates';
  if (new Set(candidates).size !== candidates.length) return 'repeated candidate';
  if (candidates.some((k) => k < hand.passStart || k >= hand.passEnd)) return 'a candidate outside the current pass';
  return null;
}
