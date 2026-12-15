// SPDX-License-Identifier: MIT OR Apache-2.0
// Automation planner (TEST_UI.md §5, §7): a pure function of the chain snapshot,
// the tab identity, the switches and the tab's local facts → the next transaction
// to send, or null. It performs no I/O and no cryptography; the executor builds the
// actual calldata (shares, proofs) for the returned action.
//
// Rules:
// - Offline: nothing is ever sent (also no manual action).
// - Betting is always manual: `Action` obligations are never automated.
// - Auto protocol: own non-betting obligations (key, shuffle, hole shares with the community parts,
//   street shares, release, runout shares, recovery shares; showdown reveal only with Auto reveal),
//   the steps of a new deck after a community failure (PROTOCOL §9: the hole re-encryption, the
//   shuffle rounds, blinds and openings of every holder, folded or not), and an escrow complaint
//   (§6.13) as soon as an escrow share to this seat fails the recipient check: before anything else,
//   because the seat's own DealHole shares end its window. A contender's community shares wait while
//   the designated contender is not drawn yet (§6.11); once it can be drawn, a contender with nothing
//   to send in the open tier fixes the draw (`designate`). A recovered seat that is back sends its
//   own board-key shares late (§8.11), which ends the recovery.
// - Auto settle: `settle()` in `Settle`. Auto start: `startHand()` in `Idle` with ≥ 2
//   ready seats, the tab's own among them: a seat sitting out does not start hands for the
//   others. Both are permissionless races between tabs; the executor treats a `WrongState`
//   revert of these two as benign.
// - An action whose key is pending is never attempted again; a key that failed is
//   paused until "Do it now" (planForObligation) is used.
import { holeIndices, maskToIndices } from '../protocol/cards';
import { MAX_EXCLUSION_PAIRS } from '../protocol/redeal';
import {
  exclusionGuard,
  exclusionTargetCount,
  keyGuard,
  lateSharesGuard,
  recoveryGuard,
  redealGuard,
  reencryptGuard,
  shareGuard,
  unrevealedCommunity,
} from './guards';
import {
  HandState,
  NONE,
  ObligationKind,
  RedealStep,
  SeatStatus,
  TableMode,
  Tier,
  enumName,
  sameAddress,
  type Address,
  type HandPlayerView,
  type HandView,
  type NextHandView,
  type Obligation,
  type TableView,
} from '../chain/types';

export interface Switches {
  autoProtocol: boolean;
  autoReveal: boolean;
  autoStart: boolean;
  autoSettle: boolean;
  /** Permissionless `timeout()` after the deadline (docs/CLIENT.md §4 trigger rule). */
  autoTimeout?: boolean;
  /** Permissionless `evict()` of seats sitting out longer than maxSitOutTime. */
  autoEvict?: boolean;
  /**
   * PROTOCOL §6.10: prepare the next hand's key and shuffle round while the current hand is
   * played (with Auto protocol; default on). Optional work, never ahead of an obligation.
   */
  prepareNext?: boolean;
  offline: boolean;
}

/** Test UI defaults (TEST_UI §5); the beta client also turns on autoStart, autoTimeout, autoEvict. */
export const DEFAULT_SWITCHES: Switches = {
  autoProtocol: true,
  autoReveal: true,
  autoStart: false,
  autoSettle: true,
  autoTimeout: false,
  autoEvict: false,
  offline: false,
};

/** The tab's player. Seats are matched by owner (PROTOCOL.md §4.5). */
export interface PlannerIdentity {
  owner: Address;
}

/**
 * Status of the deck emitted by shuffle round r-1, checked locally before shuffling round r ≥ 1:
 * DeckHash(event deck) vs handView.deckChain (§6.2; the rounds of a new deck alike, §9.2).
 * 'mismatch' means no event deck hashes to the chain (the endpoint's data is wrong: the core
 * verified exactly that deck), so the round waits.
 */
export type PreviousDeckStatus = 'loading' | 'valid' | 'mismatch' | 'unavailable';

/** Local facts of the tab (secrets stay outside the planner; only their status). */
export interface LocalSecrets {
  /** Master secret S derived for this chain and core (§11). */
  masterReady: boolean;
  /** Derived hand pk equals our on-chain pk (null: not yet comparable). */
  handKeyMatchesChain: boolean | null;
  previousDeck: PreviousDeckStatus;
  /**
   * PROTOCOL §6.10: status of the deck emitted by the preparation's last round, checked
   * before this seat shuffles its prepared round (`preparedDeck`). Absent: 'loading'.
   */
  nextDeck?: PreviousDeckStatus;
  /**
   * Seats whose escrow share to this seat is verified in the current hand
   * (`receivedEscrowShares().shares`): recovery shares for them can be made (§8.11).
   */
  escrowSharesFor?: ReadonlySet<number>;
  /**
   * Escrows addressed to this seat that fail the recipient check (§6.13, `receivedEscrowShares`):
   * the current hand's (`prepared` false) or the open preparation's.
   */
  badEscrows?: readonly { handId: bigint; dealerSeat: number; prepared: boolean }[];
  /**
   * Every escrow addressed to this seat in the current resilient hand has been read and checked
   * (`receivedEscrowShares().complete`). Its DealHole shares end its complaint window (§6.13), so
   * they wait for it. Absent: not a resilient hand, or the caller does not track it.
   */
  escrowsChecked?: boolean;
  /** A complaint discarded the preparation of the next hand (`preparationDiscarded`): it is not prepared again. */
  nextDiscarded?: boolean;
  /** Action keys with a transaction in flight. */
  pending: ReadonlySet<string>;
  /** Action keys paused after a failed transaction. */
  paused: ReadonlySet<string>;
}

interface ActionBase {
  /** Stable identity of the attempt, used for pending / paused bookkeeping. */
  key: string;
  tableId: bigint;
  handId: bigint;
  reason: string;
}

export type PlannedAction = ActionBase &
  (
    | { type: 'startHand' }
    | { type: 'settle' }
    | { type: 'timeout' }
    | { type: 'evict'; seat: number }
    | { type: 'submitKey'; seat: number }
    | { type: 'submitShuffle'; seat: number; round: number; last: boolean }
    | {
        type: 'submitShares';
        seat: number;
        kind: ObligationKind;
        /** Deck indices, ascending. */
        cards: number[];
      }
    // PROTOCOL §8.11: recovery shares of `cards` (ascending) for the hand's recovered seat.
    | { type: 'submitRecoveryShares'; seat: number; cards: number[] }
    // PROTOCOL §8.11: the recovered seat's own board-key shares of `cards`, the unrevealed community cards.
    | { type: 'submitLateShares'; seat: number; cards: number[] }
    // PROTOCOL §6.11: fixes the pending draw of the designated contender.
    | { type: 'designate' }
    // PROTOCOL §6.13: a complaint about dealer `dealerSeat`'s escrow share to `seat`, in hand
    // `complaintHandId` (the current hand, or the prepared one with `prepared`).
    | { type: 'complainEscrow'; seat: number; dealerSeat: number; complaintHandId: bigint; prepared: boolean }
    // PROTOCOL §9.2 step 1: the seat's hole cards re-encrypted under the new deck `deckGen`'s key.
    | { type: 'submitReencrypt'; seat: number; deckGen: number }
    // PROTOCOL §9.2 step 2: shuffle round `round` of the new deck of generation `deckGen`.
    | { type: 'submitRedeal'; seat: number; deckGen: number; round: number }
    // PROTOCOL §9.3: blinds (step 1, blindChunk candidates at most) or openings (step 2,
    // the whole pass) of exclusion `candidates` (ascending) of the pass of deck `deckGen`.
    | { type: 'submitBlinds'; seat: number; deckGen: number; candidates: number[] }
    | { type: 'submitOpenings'; seat: number; deckGen: number; candidates: number[] }
    // PROTOCOL §6.10: preparation of hand `nextHandId` (= handId + 1); optional work.
    | { type: 'submitNextKey'; seat: number; nextHandId: bigint; resilient: boolean }
    | { type: 'submitNextShuffle'; seat: number; nextHandId: bigint; round: number; last: boolean }
  );

export interface PlanResult {
  action: PlannedAction | null;
  /** Why nothing (else) is sent right now; shown in the UI. */
  waiting: string[];
}

export interface PlannerInput {
  tableId: bigint;
  hand: HandView;
  table: TableView;
  obligations: readonly Obligation[];
  identity: PlannerIdentity;
  switches: Switches;
  local: LocalSecrets;
  /** Chain time (latest block timestamp); needed for timeout / evict triggers. */
  now?: bigint;
}

// ------------------------------------------------------------------ helpers

export function mySeat(table: TableView, owner: Address): number | null {
  const i = table.seats.findIndex((s) => s.status !== SeatStatus.Empty && sameAddress(s.owner, owner));
  return i < 0 ? null : i;
}

export function rosterIndexOf(hand: HandView, seat: number): number | null {
  const i = hand.players.findIndex((p) => p.seat === seat);
  return i < 0 ? null : i;
}

/** PROTOCOL §4.2: seat `i` is ready (`Ready`, stack > 0, full bond). */
export function seatReady(table: TableView, i: number): boolean {
  const s = table.seats[i];
  return !!s && i < table.params.maxSeats && s.status === SeatStatus.Ready && s.stack > 0n && s.bond >= table.params.bond;
}

/** Ready seats of the table (`seatReady`). */
export function readySeatCount(table: TableView): number {
  return table.seats.filter((_, i) => seatReady(table, i)).length;
}

export function actionKey(tableId: bigint, handId: bigint, ...parts: (string | number | bigint)[]): string {
  return [`t${tableId}`, `h${handId}`, ...parts.map(String)].join('/');
}

/**
 * Most pairs (candidates × targets) of one `submitBlinds` transaction (PROTOCOL §9.3 allows any
 * number of the pass). A blinded pair costs about 0.2M gas on fresh storage: 32 pairs, two candidates
 * at nine seats (16 targets), measured 6.5M, keep a submission below the 10M limit.
 */
export const MAX_BLIND_PAIRS_PER_TX = 32;

/**
 * Candidates of one `submitBlinds` transaction: as many as fit in MAX_BLIND_PAIRS_PER_TX pairs, at
 * least one (2 at 16 targets, 5 at up to 6 targets).
 */
export function blindChunk(targets: number): number {
  return Math.max(1, Math.floor(MAX_BLIND_PAIRS_PER_TX / Math.max(1, targets)));
}

/**
 * Candidates of one `submitOpenings` transaction: the whole pass (at most 5 candidates × 16 targets
 * = 80 pairs, measured 3.5M gas at nine seats), unless it would exceed one proof's pairs (§2.3).
 */
export function openChunk(targets: number): number {
  return Math.max(1, Math.floor(MAX_EXCLUSION_PAIRS / Math.max(1, targets)));
}

/**
 * PROTOCOL §6.11: the current phases have a designated contender that is not drawn yet. Its
 * draw needs the hash of block `phaseBlock`: a contender's share in that block reverts
 * `DesignationPending`, so contenders wait for a later block (the view shows the draw then).
 */
export function designationPending(hand: HandView): boolean {
  return hand.designating === true && hand.designatedSeat === NONE;
}

type Candidate = { action: PlannedAction } | { wait: string };

/**
 * The action that fulfils one obligation, or why it cannot be sent. `manual` = the
 * "Do it now" path: Auto reveal does not apply.
 */
function actionFor(input: PlannerInput, o: Obligation, manual: boolean): Candidate {
  const { hand, tableId, local } = input;
  const handId = hand.handId;
  const kindName = enumName(ObligationKind, o.kind);
  const base = { tableId, handId };

  switch (o.kind) {
    case ObligationKind.Action:
      return { wait: 'your turn to bet (betting is always manual)' };

    case ObligationKind.Key: {
      const bad = keyGuard(hand, o.seat);
      if (bad) return { wait: `Key obligation refused: ${bad}` };
      if (!local.masterReady) return { wait: 'master secret not derived yet' };
      return {
        action: {
          ...base,
          type: 'submitKey',
          seat: o.seat,
          key: actionKey(tableId, handId, 'key', o.seat),
          reason: 'KeyGen: submit hand key',
        },
      };
    }

    case ObligationKind.ShuffleRound: {
      if (hand.state !== HandState.Shuffle) return { wait: 'ShuffleRound obligation outside Shuffle' };
      const r = hand.shuffleRound;
      const last = r === hand.n - 1;
      if (r >= 1) {
        switch (local.previousDeck) {
          case 'loading':
            return { wait: `loading the deck emitted in round ${r - 1}` };
          case 'unavailable':
            return { wait: `deck of round ${r - 1} not found in events` };
          case 'mismatch':
            return { wait: `no event deck of round ${r - 1} matches the deck chain (endpoint data?)` };
          case 'valid':
            break;
        }
      }
      return {
        action: {
          ...base,
          type: 'submitShuffle',
          seat: o.seat,
          round: r,
          last,
          key: actionKey(tableId, handId, 'shuffle', r),
          reason: `Shuffle round ${r}${last ? ' (last)' : ''}`,
        },
      };
    }

    case ObligationKind.HoleShares:
    case ObligationKind.StreetShares:
    case ObligationKind.Release:
    case ObligationKind.RunoutShares:
    case ObligationKind.ShowdownReveal: {
      const phase = phaseGate(hand, o.kind, o.seat);
      if (phase) return { wait: phase };
      if (o.kind === ObligationKind.ShowdownReveal && !manual && !input.switches.autoReveal) {
        return { wait: 'showdown: choose Reveal or Muck (Auto reveal is off)' };
      }
      if (local.handKeyMatchesChain === null) return { wait: 'hand key not yet checked against the on-chain pk' };
      if (!local.handKeyMatchesChain) return { wait: 'derived hand key does not match the on-chain pk: not sending shares' };
      if (o.kind === ObligationKind.HoleShares && hand.resilient && local.escrowsChecked === false) {
        return { wait: 'checking the escrow shares addressed to this seat before the deal (§6.13)' };
      }
      let cards = maskToIndices(o.cardMask);
      // §6.7: in Runout step 1 (board) own hole-card shares are never sent, whatever the
      // mask says; they follow in step 2 once the whole board is public.
      if (o.kind === ObligationKind.RunoutShares && hand.runoutStep === 1) {
        const ri = rosterIndexOf(hand, o.seat);
        const own: number[] = ri === null ? [] : holeIndices(hand.n, ri);
        cards = cards.filter((i) => !own.includes(i));
        if (cards.length === 0) return { wait: 'Runout step 1: own hole shares only in step 2 (board first)' };
      }
      if (cards.length === 0 && o.kind === ObligationKind.ShowdownReveal) {
        const ri = rosterIndexOf(hand, o.seat);
        if (ri !== null) cards = holeIndices(hand.n, ri);
      }
      if (cards.length === 0) return { wait: `${kindName}: empty card mask` };
      // THREAT_MODEL §4.5: never compute a share an honest chain cannot ask for (a forged
      // obligation would otherwise extract a share of an own hole card).
      const bad = shareGuard(hand, o.seat, o.kind, cards);
      if (bad) return { wait: `${kindName} refused (inconsistent chain data): ${bad}` };
      return {
        action: {
          ...base,
          type: 'submitShares',
          seat: o.seat,
          kind: o.kind,
          cards,
          // A new deck (§9) may owe the same cards again: its generation keeps the keys apart.
          key: actionKey(tableId, handId, kindName, o.seat, o.cardMask.toString(16), ...(hand.deckGen ? [`g${hand.deckGen}`] : [])),
          reason: `${kindName}: ${cards.length} share(s) for deck ${cards.join(', ')}`,
        },
      };
    }

    case ObligationKind.Recovery: {
      // PROTOCOL §8.11: the helper's shares for the recovered seat, in the helper's phase.
      const d = hand.recoveredSeat;
      if (d === NONE) return { wait: 'Recovery obligation without a recovered seat (stale snapshot?)' };
      const phase = recoveryPhaseGate(hand, o.seat);
      if (phase) return { wait: phase };
      if (!local.escrowSharesFor?.has(d)) return { wait: `no verified escrow share of recovered seat ${d}` };
      const cards = maskToIndices(o.cardMask);
      if (cards.length === 0) return { wait: 'Recovery: empty card mask' };
      const bad = recoveryGuard(hand, o.seat, cards);
      if (bad) return { wait: `Recovery refused (inconsistent chain data): ${bad}` };
      return {
        action: {
          ...base,
          type: 'submitRecoveryShares',
          seat: o.seat,
          cards,
          key: actionKey(tableId, handId, 'recovery', d, o.cardMask.toString(16)),
          reason: `Recovery for seat ${d}: ${cards.length} share(s)`,
        },
      };
    }

    case ObligationKind.Reencrypt: {
      // PROTOCOL §9.2 step 1: every holder of the new deck, folded or not, in parallel.
      const bad = reencryptGuard(hand, o.seat);
      if (bad) return { wait: `Reencrypt refused (inconsistent chain data): ${bad}` };
      if (local.handKeyMatchesChain === null) return { wait: 'hand key not yet checked against the on-chain pk' };
      if (!local.handKeyMatchesChain) return { wait: 'derived hand key does not match the on-chain pk: not re-encrypting' };
      return {
        action: {
          ...base,
          type: 'submitReencrypt',
          seat: o.seat,
          deckGen: hand.deckGen,
          key: actionKey(tableId, handId, 'reencrypt', hand.deckGen, o.seat),
          reason: `New deck ${hand.deckGen}: re-encrypt the hole cards`,
        },
      };
    }

    case ObligationKind.RedealShuffle: {
      // PROTOCOL §9.2 step 2: the seat's shuffle round of the new deck (every holder, folded or not).
      const bad = redealGuard(hand, o.seat);
      if (bad) return { wait: `RedealShuffle refused (inconsistent chain data): ${bad}` };
      const r = hand.redealRound;
      if (r >= 1) {
        switch (local.previousDeck) {
          case 'loading':
            return { wait: `loading the deck emitted in round ${r - 1} of the new deck` };
          case 'unavailable':
            return { wait: `deck of round ${r - 1} of the new deck not found in events` };
          case 'mismatch':
            return { wait: `no event deck of round ${r - 1} of the new deck matches the deck chain (endpoint data?)` };
          case 'valid':
            break;
        }
      }
      return {
        action: {
          ...base,
          type: 'submitRedeal',
          seat: o.seat,
          deckGen: hand.deckGen,
          round: r,
          key: actionKey(tableId, handId, 'redeal', hand.deckGen, r),
          reason: `New deck ${hand.deckGen}: round ${r}`,
        },
      };
    }

    case ObligationKind.Blind:
    case ObligationKind.Open: {
      // PROTOCOL §9.3: the candidates of the pass this seat (any holder, folded or not) has not
      // covered yet. Blinds go in chunks (blindChunk) and the next one follows once a chunk is mined
      // (the obligation shrinks); openings cover the whole pass at once (openChunk).
      const blind = o.kind === ObligationKind.Blind;
      if (hand.redealStep !== (blind ? RedealStep.Blind : RedealStep.Open)) return { wait: `${kindName}: not the current step of the exclusion` };
      if (!blind) {
        if (local.handKeyMatchesChain === null) return { wait: 'hand key not yet checked against the on-chain pk' };
        if (!local.handKeyMatchesChain) return { wait: 'derived hand key does not match the on-chain pk: not opening' };
      }
      const owed = maskToIndices(o.cardMask);
      if (owed.length === 0) return { wait: `${kindName}: empty candidate mask` };
      const targets = exclusionTargetCount(hand);
      const candidates = owed.slice(0, blind ? blindChunk(targets) : openChunk(targets));
      const bad = exclusionGuard(hand, o.seat, o.kind, candidates);
      if (bad) return { wait: `${kindName} refused (inconsistent chain data): ${bad}` };
      return {
        action: {
          ...base,
          type: blind ? 'submitBlinds' : 'submitOpenings',
          seat: o.seat,
          deckGen: hand.deckGen,
          candidates,
          key: actionKey(tableId, handId, blind ? 'blind' : 'open', hand.deckGen, hand.passStart, candidates.join('+')),
          reason: `New deck ${hand.deckGen}: ${blind ? 'blind' : 'open'} candidate(s) ${candidates.join(', ')}`,
        },
      };
    }

    default:
      return { wait: `unknown obligation kind ${o.kind}` };
  }
}

/**
 * Why the obligation of `me` is not one of the open phase or tier (PROTOCOL §6.11, `HandView.tier`),
 * or null: phase A holds the folded holders; phase B the contenders, each in its tier
 * (`HandPlayerView.tier` is set for the seats that owe in the open tier), the designated contender
 * alone in the last. `obligations()` lists only the open phase or tier, so such an obligation comes
 * from a stale snapshot and waits.
 */
function tierWait(hand: HandView, me: HandPlayerView): string | null {
  const open = hand.tier ?? Tier.A;
  if (open === Tier.A) return me.folded ? null : 'phase A first (the folded holders, §6.11): a contender waits';
  if (me.folded) return `phase A is over (open: tier ${open}): nothing more from a folded seat`;
  if (hand.designatedSeat === me.seat && open !== Tier.Last) return 'the designated contender shares in the last tier (§6.11)';
  if ((me.tier ?? Tier.A) !== open) return `tier ${me.tier ?? Tier.A} is not the open tier ${open} (§6.11)`;
  return null;
}

/**
 * The phases and tiers of `Reveal`, `Runout` and `Showdown` (PROTOCOL §6, §6.8, §6.11,
 * `HandView.tier`; `tierWait`); at the showdown the opener's step comes first. While the designated
 * contender is not drawn yet (block `phaseBlock` itself) a contender's community share reverts
 * `DesignationPending`: it waits for a later block; a folded holder's release goes out at once.
 * `seat`: the seat that owes. Returns why an obligation must wait, or null.
 */
export function phaseGate(hand: HandView, kind: ObligationKind, seat?: number): string | null {
  if ((hand.sharePhase ?? 0) === 0) return null;
  const me = seat === undefined ? undefined : hand.players.find((p) => p.seat === seat);
  if (me) {
    const wait = tierWait(hand, me);
    if (wait) return wait;
  }
  if (kind === ObligationKind.Release) return null;
  const community = kind === ObligationKind.StreetShares || (kind === ObligationKind.RunoutShares && hand.runoutStep === 1);
  if (community && designationPending(hand)) {
    return `designated contender not drawn yet: contender shares wait for a block after ${hand.phaseBlock} (§6.11)`;
  }
  return null;
}

/**
 * The phase or tier of a helper's recovery obligation (PROTOCOL §8.11, §6.11), as `phaseGate`: a
 * contender's recovery shares in block `phaseBlock` revert `DesignationPending` (the contract fixes
 * the designation first), so they wait for a later block. Returns why the obligation must wait, or
 * null.
 */
export function recoveryPhaseGate(hand: HandView, seat: number): string | null {
  const me = hand.players.find((p) => p.seat === seat);
  if (!me) return `seat ${seat} is not in the hand`;
  if ((hand.sharePhase ?? 0) === 0) return null;
  const wait = tierWait(hand, me);
  if (wait) return wait;
  if (!me.folded && designationPending(hand)) {
    return `designated contender not drawn yet: recovery shares wait for a block after ${hand.phaseBlock} (§6.11)`;
  }
  return null;
}

/**
 * The recovered seat's late shares (PROTOCOL §8.11) this client should send now: its seat is the
 * recovered one, the recovery runs (helpers owe recovery shares) and its own board-key shares of the
 * unrevealed community cards would end it. Null otherwise.
 */
export function lateSharesFor(input: PlannerInput, seat: number): PlannedAction | null {
  const { hand, tableId, obligations } = input;
  if (hand.recoveredSeat !== seat) return null;
  if (!obligations.some((o) => o.kind === ObligationKind.Recovery && !o.fulfilled)) return null;
  const cards = unrevealedCommunity(hand);
  if (cards.length === 0 || lateSharesGuard(hand, seat, cards)) return null;
  return {
    type: 'submitLateShares',
    tableId,
    handId: hand.handId,
    seat,
    cards,
    key: actionKey(tableId, hand.handId, 'late', hand.state, hand.street, cards.join('+')),
    reason: `recovered seat: own shares of ${cards.length} community card(s) late (§8.11)`,
  };
}

/**
 * The `designate` call this client should send now (PROTOCOL §6.11): the draw can be fixed (block
 * `phaseBlock` has a successor, so the view shows it) and is not fixed yet (`designationFixed`), the
 * seat is a contender with nothing to send in the open tier (its own share would fix the draw). A
 * long phase A would otherwise let the opening block's hash expire (256 blocks) and the draw change.
 */
export function designateFor(input: PlannerInput, seat: number): PlannedAction | null {
  const { hand, tableId, obligations } = input;
  if (!hand.designating || hand.designatedSeat === NONE || hand.designationFixed) return null;
  const me = hand.players.find((p) => p.seat === seat);
  if (!me || me.folded) return null;
  if (obligations.some((o) => o.seat === seat && !o.fulfilled)) return null;
  return {
    type: 'designate',
    tableId,
    handId: hand.handId,
    key: actionKey(tableId, hand.handId, 'designate', hand.deckGen, hand.state, hand.street, hand.phaseBlock),
    reason: 'fix the draw of the designated contender (§6.11)',
  };
}

/**
 * The client must stay online while seated in a hand that has not returned to `Idle`: a folded
 * holder that was not released (a timeout fold) owes its release, a recovery (resilient hands)
 * owes every helper's shares, folded or not, and a failure gives every holder that has not failed,
 * folded or not, a new deck to make and release (docs/CLIENT.md §4, PROTOCOL §8.11, §9).
 */
export function stayOnlineRequired(hand: HandView, table: TableView, owner: Address): boolean {
  const seat = mySeat(table, owner);
  return seat !== null && hand.state !== HandState.Idle && rosterIndexOf(hand, seat) !== null;
}

/**
 * The escrow complaint this seat should send now about the current hand (§6.13): an escrow share to
 * it failed the recipient check, and its window is open — `KeyGen`, `Shuffle`, or `DealHole` while
 * its own `DealHole` shares are still owed and another participant's are too.
 */
export function complaintFor(input: PlannerInput, seat: number): PlannedAction | null {
  const { hand, tableId, local, obligations } = input;
  const bad = (local.badEscrows ?? []).find((b) => !b.prepared && b.handId === hand.handId);
  if (!bad || !hand.resilient || rosterIndexOf(hand, seat) === null) return null;
  // DealHole: once every other participant delivered, the contract refuses (§6.13).
  const holePending = (mine: boolean) =>
    obligations.some((o) => (o.seat === seat) === mine && o.kind === ObligationKind.HoleShares && !o.fulfilled);
  const open =
    hand.state === HandState.KeyGen ||
    hand.state === HandState.Shuffle ||
    (hand.state === HandState.DealHole && holePending(true) && holePending(false));
  if (!open) return null;
  return {
    type: 'complainEscrow',
    tableId,
    handId: hand.handId,
    seat,
    dealerSeat: bad.dealerSeat,
    complaintHandId: hand.handId,
    prepared: false,
    key: actionKey(tableId, hand.handId, 'complain', bad.dealerSeat),
    reason: `escrow share from seat ${bad.dealerSeat} is wrong: complain (§6.13)`,
  };
}

function gate(local: LocalSecrets, a: PlannedAction, honourPaused: boolean): string | null {
  if (local.pending.has(a.key)) return `${a.reason}: transaction pending`;
  if (honourPaused && local.paused.has(a.key)) return `${a.reason}: paused after a failed transaction (use "Do it now")`;
  return null;
}

// ------------------------------------------------------------------ public API

export function plan(input: PlannerInput): PlanResult {
  const { hand, table, obligations, identity, switches, local, tableId } = input;
  const waiting: string[] = [];
  if (switches.offline) return { action: null, waiting: ['Offline: this tab sends nothing'] };

  const seat = mySeat(table, identity.owner);
  if (switches.autoProtocol && seat !== null) {
    const complaint = complaintFor(input, seat);
    if (complaint) {
      if (local.pending.has(complaint.key)) return { action: null, waiting: [`${complaint.reason}: transaction pending`] };
      if (!local.paused.has(complaint.key)) return { action: complaint, waiting };
      waiting.push(`${complaint.reason}: paused after a failed transaction (use "Do it now")`);
    }
    for (const o of obligations) {
      if (o.seat !== seat || o.fulfilled) continue;
      const c = actionFor(input, o, false);
      if ('wait' in c) {
        waiting.push(c.wait);
        continue;
      }
      const blocked = gate(local, c.action, true);
      if (blocked) {
        waiting.push(blocked);
        continue;
      }
      return { action: c.action, waiting };
    }
    for (const a of [lateSharesFor(input, seat), designateFor(input, seat)]) {
      if (!a) continue;
      const blocked = gate(local, a, true);
      if (!blocked) return { action: a, waiting };
      waiting.push(blocked);
    }
  } else if (!switches.autoProtocol && seat !== null) {
    const own = obligations.filter((o) => o.seat === seat && !o.fulfilled && o.kind !== ObligationKind.Action);
    if (own.length) waiting.push(`Auto protocol is off: ${own.length} obligation(s) need "Do it now"`);
    if (obligations.some((o) => o.seat === seat && !o.fulfilled && o.kind === ObligationKind.Action)) {
      waiting.push('your turn to bet (betting is always manual)');
    }
  }

  if (hand.state === HandState.Settle && switches.autoSettle) {
    const a: PlannedAction = {
      type: 'settle',
      tableId,
      handId: hand.handId,
      key: actionKey(tableId, hand.handId, 'settle'),
      reason: 'Settle: settle()',
    };
    const blocked = gate(local, a, true);
    if (!blocked) return { action: a, waiting };
    waiting.push(blocked);
  }

  if (hand.state === HandState.Idle && switches.autoStart) {
    const ready = readySeatCount(table);
    // docs/CLIENT.md §4: only a client whose own seat is ready starts the next hand, so a player
    // sitting out (or a watcher) never deals the others in at its own expense.
    if (seat === null || !seatReady(table, seat)) {
      waiting.push(seat === null ? 'Auto start: not seated' : 'Auto start: own seat is not ready (sitting out, short bond or busted)');
    } else if (ready >= 2) {
      const a: PlannedAction = {
        type: 'startHand',
        tableId,
        handId: table.handId,
        key: actionKey(tableId, table.handId, 'startHand'),
        reason: `Idle with ${ready} ready seats: startHand()`,
      };
      const blocked = gate(local, a, true);
      if (!blocked) return { action: a, waiting };
      waiting.push(blocked);
    } else {
      waiting.push(`Auto start: ${ready} ready seat(s), need 2`);
    }
  }

  const own = seat !== null && obligations.some((o) => o.seat === seat && !o.fulfilled);
  if (switches.autoTimeout && input.now !== undefined && seat !== null) {
    const live = hand.state !== HandState.Idle && hand.state !== HandState.Settle;
    if (live && input.now > hand.deadline) {
      if (own) {
        waiting.push('deadline passed, but this seat still owes an obligation: never time out yourself');
      } else {
        const a: PlannedAction = {
          type: 'timeout',
          tableId,
          handId: hand.handId,
          key: actionKey(tableId, hand.handId, 'timeout', hand.deadline),
          reason: 'deadline passed: timeout()',
        };
        const blocked = gate(local, a, true);
        if (!blocked) return { action: a, waiting };
        waiting.push(blocked);
      }
    }
  }

  if (switches.autoEvict && input.now !== undefined && seat !== null) {
    const limit = BigInt(table.params.maxSitOutTime);
    for (let s = 0; s < table.params.maxSeats; s++) {
      const v = table.seats[s]!;
      if (s === seat || v.status !== SeatStatus.SittingOut || v.sitOutSince + limit >= input.now) continue;
      const a: PlannedAction = {
        type: 'evict',
        seat: s,
        tableId,
        handId: table.handId,
        key: actionKey(tableId, table.handId, 'evict', s, v.sitOutSince),
        reason: `seat ${s} sat out longer than ${limit} s: evict()`,
      };
      if (!gate(local, a, true)) return { action: a, waiting };
    }
  }

  return { action: null, waiting };
}

// ------------------------------------------------------------------ next hand (PROTOCOL §6.10)

/** States of the current hand in which the next one may be prepared (§6.10 "When"). */
export function preparationWindow(hand: HandView): boolean {
  return (
    hand.handId > 0n &&
    hand.state !== HandState.KeyGen &&
    hand.state !== HandState.Shuffle &&
    hand.state !== HandState.DealHole
  );
}

/**
 * The participants `startHand` would choose for the next hand if it ran now (PROTOCOL §5 rules 1
 * to 5a, as HandLib), with the seats of the current hand that cannot play it removed: leaving, sitting
 * out next, short of bond, or holding no chips once the hand ends (an all-in seat with an empty
 * stack may bust). Seat indices, ascending. A guess: readiness may still change before `startHand`.
 */
export function predictNextRoster(hand: HandView, table: TableView): number[] {
  const p = table.params;
  const live = hand.state !== HandState.Idle;
  const inHand = (s: number) => live && hand.players.some((x) => x.seat === s);
  const ready: number[] = [];
  for (let s = 0; s < p.maxSeats; s++) {
    const v = table.seats[s]!;
    if (v.status !== SeatStatus.Ready || v.leaveRequested || v.sitOutNext || v.bond < p.bond) continue;
    // A seat of the hand in progress keeps its chips unless it is all-in with nothing behind.
    if (v.stack === 0n && !(inHand(s) && !hand.players.find((x) => x.seat === s)!.allIn)) continue;
    ready.push(s);
  }
  if (ready.length < 2) return [];
  // While the hand runs, its blinds become the position history at settlement.
  const hasHistory = live || table.hasHistory;
  const lastBB = live ? hand.bbSeat : table.lastBBSeat;
  if (!hasHistory) return ready;
  const bb = ready.find((s) => s > lastBB) ?? ready[0]!;
  const established = (s: number) => inHand(s) || table.seats[s]!.established;
  const players = ready.filter((s) => s === bb || established(s));
  if (players.length < 2) return ready;
  // Rule 5a: posters join after the positions are set and take none of them. While a hand runs,
  // its small blind becomes the last small-blind seat (a dead one is the table's last big blind,
  // rule 5), and its big blind the last big-blind seat.
  const lastSB = live ? (hand.sbSeat !== NONE ? hand.sbSeat : table.lastBBSeat) : table.lastSBSeat;
  const { sb, button } = nextBlindSeats(players, bb, lastBB, lastSB);
  const need = p.bigBlind + p.smallBlind;
  const posters = ready.filter((s) => {
    const v = table.seats[s]!;
    return !players.includes(s) && s !== sb && s !== button && v.postToEnter === true && !v.established && v.strikes === 0 && v.stack >= need;
  });
  return [...players, ...posters].sort((a, b) => a - b);
}

/** Small-blind and button seats of the next hand (PROTOCOL §5 rules 4, 5 and the fresh start, as HandLib) once rules 1–3 left at least two `players`. */
function nextBlindSeats(players: readonly number[], bb: number, lastBB: number, lastSB: number): { sb: number; button: number } {
  if (players.length === 2) {
    const other = players.find((s) => s !== bb)!;
    return { sb: other, button: other };
  }
  if (lastSB === bb) {
    const sb = previousIn(players, bb);
    return { sb, button: previousIn(players, sb) };
  }
  return { sb: lastBB, button: lastSB };
}

/** First seat of `players` counter-clockwise from `seat` (descending, wrapping). */
function previousIn(players: readonly number[], seat: number): number {
  const below = players.filter((s) => s < seat);
  return below.length ? below[below.length - 1]! : players[players.length - 1]!;
}

/**
 * The preparation of the next hand this seat would do now, or why not (PROTOCOL §6.10):
 * its key, then — once every key is in — its shuffle round in roster order. Asked only when `plan`
 * finds nothing to send: an obligation always comes first. Nothing here is an obligation; a step
 * that cannot be made is skipped, and `startHand` starts whatever is missing the normal way.
 */
export function planNext(input: PlannerInput & { next: NextHandView | undefined }): PlanResult {
  const { hand, table, next, identity, switches, local, tableId } = input;
  const none = (why?: string): PlanResult => ({ action: null, waiting: why ? [why] : [] });
  if (switches.offline || !switches.autoProtocol || switches.prepareNext === false) return none();
  if (!next || !preparationWindow(hand)) return none();
  const seat = mySeat(table, identity.owner);
  const ri = seat === null ? null : rosterIndexOf(hand, seat);
  if (seat === null || ri === null) return none();
  if (!local.masterReady) return none('next hand: master secret not derived yet');
  const roster = hand.players.map((p) => p.seat);
  const predicted = predictNextRoster(hand, table);
  if (predicted.join(',') !== roster.join(',')) return none('next hand: other players expected, not prepared');
  const nextHandId = hand.handId + 1n;
  const base = { tableId, handId: hand.handId };
  const open = next.handId === nextHandId && next.fingerprintMatches && next.roster.join(',') === roster.join(',');
  const candidate = (a: PlannedAction): PlanResult => {
    const blocked = gate(local, a, true);
    return blocked ? none(blocked) : { action: a, waiting: [] };
  };
  if (local.nextDiscarded) return none('next hand: its preparation was discarded by an escrow complaint; it starts the normal way');
  const badPrepared = (local.badEscrows ?? []).find((b) => b.prepared && b.handId === nextHandId);
  if (open && badPrepared) {
    return candidate({
      ...base,
      type: 'complainEscrow',
      seat,
      dealerSeat: badPrepared.dealerSeat,
      complaintHandId: nextHandId,
      prepared: true,
      key: actionKey(tableId, nextHandId, 'complain', badPrepared.dealerSeat),
      reason: `next hand ${nextHandId}: prepared escrow share from seat ${badPrepared.dealerSeat} is wrong: complain (§6.13)`,
    });
  }
  if (!open || (next.keyMask & (1 << ri)) === 0) {
    return candidate({
      ...base,
      type: 'submitNextKey',
      seat,
      nextHandId,
      // §6.10: a resilient preparation escrows the prepared keys (a resilient table, three or more).
      resilient: open ? next.resilient : table.params.mode === TableMode.Resilient && roster.length >= 3,
      key: actionKey(tableId, nextHandId, 'nextKey', seat),
      reason: `next hand ${nextHandId}: prepare the keys`,
    });
  }
  const n = roster.length;
  if (next.keyMask !== (1 << n) - 1) return none('next hand: waiting for the other keys');
  if (next.ready || next.round > ri) return none();
  if (next.round < ri) return none(`next hand: waiting for prepared round ${next.round}`);
  if (ri >= 1) {
    const st = local.nextDeck ?? 'loading';
    if (st === 'loading') return none(`next hand: loading the deck of prepared round ${ri - 1}`);
    if (st === 'unavailable') return none(`next hand: deck of prepared round ${ri - 1} not found in events`);
    if (st === 'mismatch') return none(`next hand: no event deck of prepared round ${ri - 1} matches the deck chain`);
  }
  const last = ri === n - 1;
  return candidate({
    ...base,
    type: 'submitNextShuffle',
    seat,
    nextHandId,
    round: ri,
    last,
    key: actionKey(tableId, nextHandId, 'nextShuffle', ri),
    reason: `next hand ${nextHandId}: prepare shuffle round ${ri}`,
  });
}

/** Preparation of the next hand: optional work (no obligation, no deadline). */
export function isPreparation(a: PlannedAction): boolean {
  return a.type === 'submitNextKey' || a.type === 'submitNextShuffle' || (a.type === 'complainEscrow' && a.prepared);
}

/** Permissionless triggers (startHand, settle, timeout, evict): several clients may race. */
export function isTrigger(a: PlannedAction): boolean {
  return a.type === 'startHand' || a.type === 'settle' || a.type === 'timeout' || a.type === 'evict';
}

/**
 * The seat that sends `settle` / `startHand` at once (docs/CLIENT.md §4): the roster seat at
 * index `handId mod n` of the current (or, in `Idle`, the last) hand. Every other client waits as
 * a backup (`triggerWaitMs`), so a table does not pay the random wait of the trigger rule on
 * every hand, and one absent seat costs only the backup wait.
 */
export function designatedTrigger(hand: HandView, seat: number | null): boolean {
  if (seat === null || hand.players.length === 0) return false;
  const i = Number(hand.handId % BigInt(hand.players.length));
  return hand.players[i]!.seat === seat;
}

/**
 * Wait before a permissionless trigger (CLIENT §4 trigger rule): none for the designated seat's
 * `settle` / `startHand`, otherwise 1 s plus a random 0–2 s (the backup), and the random 0–3 s of
 * the trigger rule for `timeout` and `evict`.
 */
export function triggerWaitMs(a: PlannedAction, hand: HandView, seat: number | null): number {
  if (a.type === 'settle' || a.type === 'startHand') return designatedTrigger(hand, seat) ? 0 : 1000 + triggerDelayMs(undefined, 2000);
  return triggerDelayMs();
}

/**
 * docs/CLIENT.md §4 trigger rule: wait a random 0..maxMs (default 3 s) before a trigger, then
 * re-read the state and simulate the call (sendContractTx simulates first) and send only if valid.
 */
export function triggerDelayMs(rng: { bytes(n: number): Uint8Array } = { bytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) }, maxMs = 3000): number {
  const b = rng.bytes(4);
  return Math.floor((((b[0]! << 24) >>> 0) + (b[1]! << 16) + (b[2]! << 8) + b[3]!) / 2 ** 32 * (maxMs + 1));
}

/**
 * "Do it now" for one of the tab's own obligations: ignores Auto protocol, Auto reveal
 * and the paused state, but never sends while Offline or while the same action is pending.
 */
export function planForObligation(input: PlannerInput, o: Obligation): PlanResult {
  if (input.switches.offline) return { action: null, waiting: ['Offline: this tab sends nothing'] };
  const seat = mySeat(input.table, input.identity.owner);
  if (seat === null || o.seat !== seat) return { action: null, waiting: ['not this tab\'s obligation'] };
  if (o.fulfilled) return { action: null, waiting: ['already fulfilled'] };
  const c = actionFor(input, o, true);
  if ('wait' in c) return { action: null, waiting: [c.wait] };
  const blocked = gate(input.local, c.action, false);
  return blocked ? { action: null, waiting: [blocked] } : { action: c.action, waiting: [] };
}
