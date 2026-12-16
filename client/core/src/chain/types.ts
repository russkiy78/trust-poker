// SPDX-License-Identifier: MIT OR Apache-2.0
// TypeScript mirror of contracts/src/interfaces/ITrustPokerTypes.sol, in the shape
// viem decodes it: uint8/16/32 (and enums) → number; uint64/128/256 → bigint.
// Seats follow PROTOCOL.md §4.5 (owner, operator, grantId).
import type { Address, Hex } from 'viem';
import type { ChainPoint } from '../protocol/crypto';
import type { ChainKeyEscrow } from '../protocol/escrow';
import type { ChainKeyProof } from '../protocol/keyproof';
import type { ChainBlindProof, ChainReencProof } from '../protocol/redeal';
import type { ChainDleqProof, ChainShareBatch } from '../protocol/shares';

export type { Address, Hex };
/** `struct Point { uint256 xHi; uint256 xLo; uint256 yHi; uint256 yLo; }` (PROTOCOL §1). */
export type { ChainPoint, ChainKeyProof, ChainDleqProof, ChainReencProof, ChainBlindProof };

const enumOf = <T extends Record<string, number>>(o: T) => o;

export const SeatStatus = enumOf({ Empty: 0, Ready: 1, SittingOut: 2 } as const);
export type SeatStatus = (typeof SeatStatus)[keyof typeof SeatStatus];

/**
 * PROTOCOL §4.1: `Resilient` (the default): a hand of three or more players escrows its keys, so the
 * shares of one failed seat are recovered (§6.13, §8.10); `Strict`: no escrow, a community failure
 * always gives a new deck (§9). A hand of two players is always strict.
 */
export const TableMode = enumOf({ Resilient: 0, Strict: 1 } as const);
export type TableMode = (typeof TableMode)[keyof typeof TableMode];

/** PROTOCOL §4.2: a seat's self-declaration at `join` (a person, or a bot of a kind). */
export const BotKind = enumOf({ None: 0, Medium: 1, Strong: 2 } as const);
export type BotKind = (typeof BotKind)[keyof typeof BotKind];

export const HandState = enumOf({
  Idle: 0,
  KeyGen: 1,
  Shuffle: 2,
  DealHole: 3,
  Bet: 4,
  Reveal: 5,
  Runout: 6,
  Showdown: 7,
  Settle: 8,
  /** PROTOCOL §9: a new deck among the players left after a community failure. */
  Redeal: 9,
} as const);
export type HandState = (typeof HandState)[keyof typeof HandState];

/**
 * PROTOCOL §9.2, §9.3: the step of `Redeal`; `None` outside it. `Reencrypt`: every holder
 * re-encrypts its hole cards (in parallel); `Shuffle`: the holders' rounds; `Blind`, `Open`: the
 * exclusion.
 */
export const RedealStep = enumOf({ None: 0, Reencrypt: 1, Shuffle: 2, Blind: 3, Open: 4 } as const);
export type RedealStep = (typeof RedealStep)[keyof typeof RedealStep];

export const Street = enumOf({ Preflop: 0, Flop: 1, Turn: 2, River: 3 } as const);
export type Street = (typeof Street)[keyof typeof Street];

export const Action = enumOf({ Fold: 0, Check: 1, Call: 2, RaiseTo: 3 } as const);
export type Action = (typeof Action)[keyof typeof Action];

/**
 * `SplitSettled` (§8.5): every remaining player failed at its hole cards; their hands count as equal.
 * `Voided` (§8.6): every player left failed at a community card; contributions and dead blinds are
 * returned.
 */
export const HandOutcome = enumOf({ Settled: 0, SplitSettled: 1, CancelledPreDeal: 2, ProtocolFault: 3, Voided: 4 } as const);
export type HandOutcome = (typeof HandOutcome)[keyof typeof HandOutcome];

export const ObligationKind = enumOf({
  Key: 0,
  ShuffleRound: 1,
  HoleShares: 2,
  Action: 3,
  StreetShares: 4,
  Release: 5,
  RunoutShares: 6,
  ShowdownReveal: 7,
  /** §9.2 step 2: a holder's round of a new deck (every holder, folded or not). */
  RedealShuffle: 8,
  /** §9.3 step 1: blinded differences; `cardMask` = candidates of the pass still owed. */
  Blind: 9,
  /** §9.3 step 2: openings; `cardMask` = candidates of the pass still owed. */
  Open: 10,
  /** §9.2 step 1: the holder's two hole cards re-encrypted under the new deck's key (folded holders too). */
  Reencrypt: 11,
  /** §8.11: recovery shares for `HandView.recoveredSeat`; `cardMask` = cards still owed. */
  Recovery: 12,
} as const);
export type ObligationKind = (typeof ObligationKind)[keyof typeof ObligationKind];

/** Reverse lookup for display: enumName(HandState, 4) === 'Bet'. */
export function enumName<T extends Record<string, number>>(e: T, v: number): string {
  return Object.keys(e).find((k) => e[k] === v) ?? `#${v}`;
}

/** `0xff` sentinel for "no seat" / "no player to act". */
export const NONE = 0xff;
export { MAX_SEATS } from '../protocol/constants';

export interface Timeouts {
  keyGen: number;
  shuffleRound: number;
  dealHole: number;
  action: number;
  /** Reveal, Runout, Showdown, recovery shares; the re-encryption and each exclusion step of a new deck (§4.4). */
  reveal: number;
}

export interface Penalties {
  pre: bigint;
  deal: bigint;
  mid: bigint;
}

export interface TableParams {
  maxSeats: number;
  smallBlind: bigint;
  bigBlind: bigint;
  minBuyIn: bigint;
  maxBuyIn: bigint;
  bond: bigint;
  /** PROTOCOL §4.1: key escrow and recovery in hands of three or more players. */
  mode: TableMode;
  /**
   * PROTOCOL §4.1, §8.12: dynamic penalties, 0 = off, or 50, 75, 100 (the percentage of the pot a
   * contender answers for when it fails at a community card); resilient tables only.
   */
  dynamicPenalty: number;
  timeouts: Timeouts;
  penalties: Penalties;
  strikeLimit: number;
  strikeDecayHands: number;
  maxSitOutTime: number;
  inviteSigner: Address;
  /** PROTOCOL §4.1: declared bots of each kind allowed; 0 = none; sum ≤ maxSeats − 1. */
  maxMediumBots: number;
  maxStrongBots: number;
  /** PROTOCOL §4.1: the table chat accepts messages (CLIENT §4.4). */
  chat: boolean;
  /** PROTOCOL §4.1: at most 20 characters; "" = none (show "#id"). */
  name: string;
}

export interface SeatView {
  /** §4.5: source of funds, identity in ctx and key derivation. */
  owner: Address;
  /** §4.5: msg.sender of all game calls for the seat. */
  operator: Address;
  /** EIP-712 hash of the SessionGrant used to join; zero in direct mode. */
  grantId: Hex;
  /** PROTOCOL §4.2, §6.13: the seat key, given at `join`; escrow shares are encrypted to it. */
  encPk: ChainPoint;
  status: SeatStatus;
  stack: bigint;
  bond: bigint;
  established: boolean;
  strikes: number;
  handsSinceStrike: number;
  sitOutSince: bigint;
  leaveRequested: boolean;
  sitOutNext: boolean;
  /**
   * PROTOCOL §4.2, §5 rule 5a: the seat posts the big blind live and the small blind dead to be
   * dealt in at the next hand instead of waiting for the big blind.
   */
  postToEnter: boolean;
  /** PROTOCOL §4.2: what the seat declared at `join`. */
  botKind: BotKind;
}

export interface TableView {
  params: TableParams;
  /** PROTOCOL §4.1: the creator (the owner wallet when created through a session grant). */
  host: Address;
  /** PROTOCOL §4.1: the address that sent `createTable`; shares the host's rights. */
  hostOperator: Address;
  inviteSigner: Address;
  handId: bigint;
  hasHistory: boolean;
  lastBBSeat: number;
  lastSBSeat: number;
  seats: readonly SeatView[];
}

export interface HandPlayerView {
  seat: number;
  /** PROTOCOL §6.1: the hand key. */
  pk: ChainPoint;
  /** PROTOCOL §6.1: the board key of a resilient hand (escrowed, §6.13); O in a strict hand. */
  bpk: ChainPoint;
  /**
   * PROTOCOL §6.13: keccak256(abi.encode(bpk, A, ct)) of the player's escrow once its keys are in;
   * zero in a strict hand. The escrow data is in the `KeySubmitted` event.
   */
  escrowHash: Hex;
  contribution: bigint;
  streetAmount: bigint;
  /** currentBet at the player's last action in this round (§7.1). */
  level: bigint;
  /** Raising is open for the player now (§7.3); false outside `Bet`. Stack not considered. */
  raiseOpen: boolean;
  folded: boolean;
  allIn: boolean;
  acted: boolean;
  released: boolean;
  /**
   * PROTOCOL §6, §9.1: holds a share of the current deck (every participant for the first
   * deck; for a new deck every participant that has not failed in the hand, folded or not). Only
   * holders owe community shares.
   */
  holder: boolean;
  /**
   * PROTOCOL §5 rule 5a: posted to enter. Its big blind is in `contribution`; its dead small blind
   * (`smallBlind`) is only in `HandView.pot` and belongs to the main pot.
   */
  posted: boolean;
  /** PROTOCOL §8: penalized in this hand, so it gets no share of the hand's penalty pool (§10.4). */
  penalized: boolean;
  /**
   * `Reveal`, `Runout`, `Showdown` (§6): the phase or tier its open obligations belong to, as
   * `HandView.tier`; 0 outside them and for a seat that owes nothing there.
   */
  tier: number;
  /**
   * At a table with dynamic penalties, while community cards are open with three or more contenders
   * (§6.11): the contender's cover `min(4, ⌊4·(bond + stack)/L⌋)`; 0 otherwise.
   */
  cover: number;
  /** PROTOCOL §8.12: the amount frozen in this hand (from bond and stack); 0 if none. */
  frozen: bigint;
  /** A new deck replaced a card the seat withheld: `frozen` is burned at the end of the hand. */
  frozenBurned: boolean;
}

/** `HandView.tier` (PROTOCOL §6, §6.8, §6.11). */
export const Tier = enumOf({
  /** Phase A: the folded holders. */
  A: 0,
  /** `Showdown` step 1, the opener; at a dynamic table `1 + cover` names the contenders of that cover. */
  Opener: 1,
  /** Every contender but the designated one (all of them when nobody is designated); `Showdown` step 2. */
  All: 5,
  /** The designated contender alone. */
  Last: 6,
} as const);

export interface HandView {
  handId: bigint;
  startBlock: bigint;
  state: HandState;
  street: Street;
  deadline: bigint;
  n: number;
  buttonSeat: number;
  /** NONE = no small blind posted. */
  sbSeat: number;
  bbSeat: number;
  /** Roster index; NONE = none. */
  toAct: number;
  shuffleRound: number;
  J: ChainPoint;
  /** DeckHash of the last accepted round's output (D0 before round 0, PROTOCOL §6.2). */
  deckChain: Hex;
  currentBet: bigint;
  raiseIncrement: bigint;
  /**
   * All contributions and the posters' dead small blinds (PROTOCOL §10.2). Penalties are not
   * in it: they wait in `penaltyPool`.
   */
  pot: bigint;
  /**
   * PROTOCOL §10.4: penalties charged in this hand, shared at its end among the participants that
   * were not penalized (event `PenaltiesShared`), or returned to their payers if every participant
   * was penalized (event `PenaltiesReturned`); 0 in `Idle`.
   */
  penaltyPool: bigint;
  /** Card ids 1..52, 0 = not revealed. */
  board: readonly number[];
  /** Index = roster index. */
  players: readonly HandPlayerView[];
  /** PROTOCOL §6.7: `Runout` step, 1 = board, 2 = hands; 0 in every other state. */
  runoutStep: number;
  /** PROTOCOL §6: `Reveal`, `Runout`, `Showdown` phase, 1 = A (the folded holders), 2 = B; 0 otherwise. */
  sharePhase: number;
  /**
   * The open phase or tier of `Reveal`, `Runout`, `Showdown` (§6, §6.8, §6.11; `Tier`): 0 = phase A;
   * in phase B `1 + cover` for the contenders of that cover at a table with dynamic penalties, 5 for
   * every contender but the designated one otherwise (all of them when nobody is designated), 6 for
   * the designated contender alone; in `Showdown` 1 is the opener's step and 5 the others'. 0 outside
   * those states. obligations() lists only the open phase or tier.
   */
  tier: number;
  /** PROTOCOL §6.8: the showdown's opener (the river's last raiser, else the first player after the button); NONE otherwise. */
  openerSeat: number;
  /** PROTOCOL §8.12: at a table with dynamic penalties, while a hand runs, `L = max(P_mid, ⌈α·pot/100⌉)`; 0 otherwise. */
  liability: bigint;
  /** PROTOCOL §9.1: the current deck's generation, 0 = the hand's first deck. `J` is its key. */
  deckGen: number;
  /** PROTOCOL §6.1: a resilient hand, its keys carry escrows (three or more players at a resilient table). */
  resilient: boolean;
  /**
   * PROTOCOL §8.11: seat of the recovered seat of a resilient hand, NONE (0xff) if none; set when its
   * recovery starts and kept for the rest of the hand. While the recovery runs (`Reveal` or `Runout`
   * step 1 with `deckGen` 0) the other participants owe `Recovery` obligations for it.
   */
  recoveredSeat: number;
  /**
   * PROTOCOL §6.11: the current phases have a designated contender (community cards with three
   * or more contenders). A contender's share in block `phaseBlock` itself reverts
   * `DesignationPending`.
   */
  designating: boolean;
  /**
   * The designated contender's seat once block `phaseBlock` has passed (before the draw is fixed on
   * chain, the seat the next contender share, `designate` or `timeout` fixes); NONE (0xff) before.
   */
  designatedSeat: number;
  /** The draw is fixed on chain (`Designated` emitted); `designate` then changes nothing. */
  designationFixed: boolean;
  /** The block that opened the phases: the draw uses its hash (0 when not designating). */
  phaseBlock: bigint;
  /** PROTOCOL §9: the step of `Redeal` (`RedealStep.None` outside it). */
  redealStep: RedealStep;
  /** The round of the `Shuffle` step: the `redealRound`-th holder (folded or not) in roster order shuffles. */
  redealRound: number;
  /** The candidates of the current exclusion pass, `[passStart, passEnd)`. */
  passStart: number;
  passEnd: number;
  /** Bit k = candidate k found clean so far. */
  cleanMask: number;
}

/**
 * PROTOCOL §9.2, §9.3: the hole re-encryptions and the exclusion of the current hand's new deck
 * (`redealView(tableId)`); empty arrays outside `Redeal`. Pair arrays are candidate-major: entry `(k − passStart) · targets + t`.
 */
export interface RedealView {
  deckGen: number;
  step: RedealStep;
  /** Roster bits of the holders (folded ones included). */
  holders: number;
  /** 2 · holders + cards on the board. */
  targets: number;
  passStart: number;
  passEnd: number;
  cleanMask: number;
  /** The candidates 0 .. K − 1 (K = 5 + 2m); empty during the `Reencrypt` and `Shuffle` steps. */
  candC1: readonly ChainPoint[];
  candC2: readonly ChainPoint[];
  /**
   * Per holder in roster order (folded holders included): hole cards i and i + n re-encrypted;
   * O until that holder re-encrypted (the `Reencrypt` step).
   */
  holeH1: readonly ChainPoint[];
  holeH2: readonly ChainPoint[];
  /** Σ B1 of the pass's pairs (O for a candidate nobody blinded yet). */
  pairS1: readonly ChainPoint[];
  /** Σ B2 − Σ e of the pass's pairs. */
  pairZ: readonly ChainPoint[];
}

/**
 * PROTOCOL §6.10: the preparation of the next hand (`nextHand(tableId)`). `handId` is 0 when none
 * is open for the table's next hand.
 */
export interface NextHandView {
  /** The hand being prepared (current hand + 1), or 0. */
  handId: bigint;
  /** `prepBlock`: block of the first prepared key (the adopted hand's `startBlock`). */
  startBlock: bigint;
  n: number;
  /** Prepared keys carry escrows (§6.10): a resilient table with three or more participants. */
  resilient: boolean;
  /** Bit i = roster index i (of the participant set) prepared its key. */
  keyMask: number;
  /** Prepared shuffle rounds. */
  round: number;
  /** The final deck is stored: the next hand starts with the deal. */
  ready: boolean;
  /** The participants still match the recorded fingerprint (submissions accepted, adoption possible). */
  fingerprintMatches: boolean;
  /** Seats of the participant set (the current hand's roster), ascending. */
  roster: readonly number[];
  /** `J_next`, valid once every key is in. */
  J: ChainPoint;
  /** DeckHash of the last prepared round's output (D0 before round 0). */
  deckChain: Hex;
}

export interface Obligation {
  /** Seat index of the obligated seat. */
  seat: number;
  kind: ObligationKind;
  /**
   * Share obligations: bit i = deck index i owed. `Blind` / `Open` (§9.3): bit k = candidate k
   * of the pass still owed. 0 otherwise.
   */
  cardMask: bigint;
  fulfilled: boolean;
}

/** `struct KeyEscrow { Point[] A; uint256[] ct; }` (empty in strict hands, §6.13). */
export type KeyEscrow = ChainKeyEscrow;

/** `struct ShareBatch { uint8[] cards; Point[] d; DleqProof proof; }` */
export type ShareBatch = ChainShareBatch;

/** The identity point (all words zero). */
export const ZERO_POINT: ChainPoint = { xHi: 0n, xLo: 0n, yHi: 0n, yLo: 0n };

export const isZeroPoint = (p: ChainPoint): boolean => p.xHi === 0n && p.xLo === 0n && p.yHi === 0n && p.yLo === 0n;

export const samePoint = (a: ChainPoint, b: ChainPoint): boolean => a.xHi === b.xHi && a.xLo === b.xLo && a.yHi === b.yHi && a.yLo === b.yLo;

/** §4.5 `SessionGrant(address owner, address session, uint256 tableId, uint128 maxLock, uint64 expiry, uint256 salt)`. */
export interface SessionGrant {
  owner: Address;
  session: Address;
  tableId: bigint;
  maxLock: bigint;
  expiry: bigint;
  salt: bigint;
}

export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
export const ZERO_HASH: Hex = '0x0000000000000000000000000000000000000000000000000000000000000000';

/** Direct mode (owner = operator): zero grant and empty signature (§4.5). */
export const NO_GRANT: SessionGrant = {
  owner: ZERO_ADDRESS,
  session: ZERO_ADDRESS,
  tableId: 0n,
  maxLock: 0n,
  expiry: 0n,
  salt: 0n,
};

export const sameAddress = (a: string | undefined, b: string | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

export const isZeroAddress = (a: string): boolean => /^0x0{40}$/i.test(a);
