// SPDX-License-Identifier: MIT OR Apache-2.0
// What the screens render. Everything here is either a contract view (TableView, HandView,
// Obligation[]), derived from contract events, or local client state (decrypted hole cards, prover
// progress). The A1 mock layer produces these shapes; `client/core` will produce the same ones.
import type { CardId } from './cards';
import type { PokerEvent } from './events';
import type { RosterChange } from './rosterChange';
import type { Action, Address, HandOutcome, HandState, HandView, Hex, Obligation, OpenTableSeat, SessionGrant, Street, TableInfo, TableView } from './types';

/** Last betting action of a seat in the current round (`ActionTaken`). */
export interface SeatAction {
  action: Action;
  /** `streetTotal` of the event. */
  total: bigint;
  timedOut: boolean;
}

/** Proof running on this device for the current hand. */
export interface LocalWork {
  /**
   * PROTOCOL §8.11 `recovery`: shares for a failed seat's cards; §6.13 `complaint`: an escrow
   * complaint. PROTOCOL §9: `redealPrepare` the hole re-encryption for a new deck, `redeal` a
   * shuffle round of it, `redealCheck` its blinds or openings.
   */
  kind: 'key' | 'shuffle' | 'holeShares' | 'streetShares' | 'reveal' | 'recovery' | 'complaint' | 'redealPrepare' | 'redeal' | 'redealCheck';
  /** 0..1; absent while waiting for the worker. */
  progress?: number;
}

/** A transaction of this client in flight. */
export interface PendingTx {
  label: string;
  since: number;
}

export interface PotAward {
  level: number;
  amount: bigint;
  winners: number[];
}

/** End of the previous hand, from `PotAwarded`, `CardRevealed`, `Mucked`, `HandEnded`. */
export interface HandResult {
  handId: bigint;
  outcome: HandOutcome;
  board: readonly CardId[];
  awards: readonly PotAward[];
  /** Hole cards shown at settlement, by seat. */
  shown: Readonly<Record<number, readonly CardId[]>>;
  mucked: readonly number[];
  /** `OffenderPenalized` of the hand. */
  penalties: readonly { seat: number; penalty: bigint; folded: boolean }[];
  /** PROTOCOL §10.4: shares of the hand's penalties (`PenaltiesShared`). Absent in mock scenarios. */
  shares?: readonly { seat: number; amount: bigint }[];
  /** PROTOCOL §10.4: penalties nobody could receive, returned to their payers (`PenaltiesReturned`). */
  penaltiesReturned?: bigint;
  /** PROTOCOL §8.12: amounts frozen in the hand (`FrozenSettled`), burned or returned. */
  frozen?: readonly { seat: number; amount: bigint; burned: boolean }[];
  /**
   * The viewer's seat in that hand (null: not in its roster). Seats change hands between hands, so
   * "you" is decided by this, never by the current seat. Absent in mock scenarios (current seat).
   */
  mySeat?: number | null;
  /** Owners of the roster seats while the hand ran (labels after a seat changed hands). */
  owners?: Readonly<Record<number, string>>;
}

export interface TableSnapshot {
  tableId: bigint;
  table: TableView;
  hand: HandView;
  obligations: readonly Obligation[];
  /** Seat of the account (owner) at this table, or null when watching. */
  mySeat: number | null;
  /**
   * Own hole cards, decrypted locally (§6.4); null before the deal. They stay after a fold or a
   * muck and, with `result`, after the hand's end (CLIENT §4 "Own cards").
   */
  myHole: readonly CardId[] | null;
  /** Hole cards revealed during this hand (Runout step 2, Showdown), by seat. */
  shown: Readonly<Record<number, readonly CardId[]>>;
  /** Current-round actions by seat. */
  lastActions: Readonly<Record<number, SeatAction>>;
  work: LocalWork | null;
  pending: PendingTx | null;
  /** Shown while `hand.state` is Idle or Settle after a hand ended. */
  result: HandResult | null;
  /**
   * The hand in the log as the client saw it run: the viewer's roster seat (null: not in it) and the
   * roster seats' owners. Absent when that hand was not watched (labels then use the current seats,
   * without "You" once the hand is over). Absent in mock scenarios.
   */
  logHand?: { mySeat: number | null; owners: Readonly<Record<number, string>> };
  /**
   * The next hand, while this snapshot still shows the previous one (its board, shown cards and
   * result stay up for a few seconds after HandEnded): only the status pill shows it.
   */
  upcoming?: TableSnapshot;
  /** Events of the current hand, for the hand log panel. */
  events: readonly PokerEvent[];
  /**
   * During KeyGen and Shuffle: who changed since the previous hand, when this client saw both run.
   * The next hand is prepared ahead only for the same participants (CLIENT §5b), so this is why
   * the hand starts from scratch and shuffling takes longer; the status says so.
   */
  rosterChange?: RosterChange;
  /**
   * CLIENT §4.4: the table chat of the last half hour, oldest first, while the table's chat is on
   * (absent when it is off or the deployment has no table chat).
   */
  chat?: readonly TableChatLine[];
}

/** One table chat event (CLIENT §4.4): a message or a quick reaction of a seated player. */
export interface TableChatLine {
  /** `<txHash>:<logIndex>`, unique. */
  id: string;
  /** The seat's owner (its nickname is shown). */
  owner: Address;
  seat: number;
  /** The message text, or null for a reaction. */
  text: string | null;
  /** Reaction code 0..15, or null for a message. */
  reaction: number | null;
  block: bigint;
}

/**
 * A table as the lobby knows it (PROTOCOL §4.6, CLIENT §4): its summary (`tableInfos`, read
 * once) and its record of `openTables` (refreshed). Only what the lobby shows: no stacks, keys or
 * operators; a table where the account sits has its full snapshot in its engine.
 */
export interface LobbyTable {
  tableId: bigint;
  /** The summary; its bot limits and chat are the latest record's (a private host may change them). */
  info: TableInfo;
  /** Hands started at the table. */
  handId: bigint;
  handState: HandState;
  street: Street;
  /** Seats 0..8 (`MAX_SEATS`): status and owner (zero address when empty). */
  seats: readonly OpenTableSeat[];
  /**
   * Unix seconds since nobody sits at the table (it emptied or was created then), for a table
   * listed only because that is recent (CLIENT §4); undefined for every other table.
   */
  emptySince?: number;
}

export type WalletKind = 'browser' | 'builtin';

export interface SessionInfo {
  /** Session key number `k` (§11). */
  keyNumber: number;
  address: Address;
  grant: SessionGrant;
  grantId: Hex;
  spent: bigint;
  revoked: boolean;
  /** Gas-token balance of the session address (native units of the network). */
  gas: bigint;
}

export interface AccountState {
  wallet: { kind: WalletKind; name: string; owner: Address } | null;
  /** Owner's gas-token balance (native units of the network: XPL on Plasma Testnet). */
  gas: bigint;
  /** Owner's dollar-token balance in the wallet, in chips (cents, rounded down): what "Add money" can move. */
  money: bigint;
  /** Free chips (game balance) in `TokenBank`; one chip is one cent (PROTOCOL §3.1). */
  chips: bigint;
  sessions: readonly SessionInfo[];
  /** Seats of this owner (chips at tables: stack + bond return to `chips` on leaving). */
  seats?: readonly AccountSeat[];
  /**
   * false until the connected wallet's balances were read once: a freshly opened window starts
   * with zeros, and a setup gate must not send the player to the wizard on them. Absent = read.
   */
  loaded?: boolean;
}

export interface AccountSeat {
  tableId: bigint;
  seat: number;
  stack: bigint;
  bond: bigint;
  /** In the roster of a hand that has not ended (leaving then takes effect at its end). */
  inHand: boolean;
  leaving: boolean;
}

export interface DeviceInfo {
  /** `navigator.hardwareConcurrency` (Settings → Diagnostics). */
  threads: number;
  /** Measured or estimated shuffle proving time, seconds. */
  shuffleSeconds: number | null;
}

export interface RpcEndpoint {
  url: string;
  provider: string;
  official: boolean;
  enabled: boolean;
  /** Last measured latency, ms; null if failing. */
  latencyMs: number | null;
  /** Last error, e.g. -32014 (backend lag). */
  lastError?: string;
}
