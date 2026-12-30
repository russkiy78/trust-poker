// SPDX-License-Identifier: MIT OR Apache-2.0
// The seam between screens and the protocol client. Screens read an immutable `AppState` and call
// `Commands`; they never touch the chain, the prover or keys. `LivePort` (src/live/livePort.ts)
// implements it with @trust-poker/core (docs/CLIENT.md §2); `MockPort` (src/mock/mockPort.ts)
// serves scripted scenarios for development and review (`?mock`).
import type { FinishingTable } from '../model/finishing';
import type { Address, Hex } from 'viem';
import type { ActCall } from '../betting/betting';
import type { HandRecord } from '../model/events';
import type { AccountState, DeviceInfo, LobbyTable, RpcEndpoint, TableSnapshot } from '../model/snapshot';
import type { TableParams } from '../model/types';
import type { MsgKey } from '../i18n/en';

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  key: MsgKey;
  /** A bigint is a chip amount: the toast shows it in dollars. */
  vars?: Record<string, string | number | bigint>;
}

export type Boot = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready' };

/** What became of an RPC endpoint given on the start-up error screen (CLIENT §5). */
export type StartupRpcResult = 'ok' | 'invalid' | 'unreachable' | 'wrongChain';

/**
 * Where the player gets the gas token or the dollar token, from the network profile: a faucet on a test
 * network, a bridge or a list of markets on one with real money.
 */
export interface FaucetLink {
  asset: 'gas' | 'money';
  name: string;
  url: string;
}

export interface NetworkInfo {
  name: string;
  chainId: number;
  /** This window plays for real money (CLIENT §1.1); else for test money. */
  real: boolean;
  /** Name of the network of the other money (`switchMoney` opens it), or null: this app has one network. */
  other: string | null;
  /** The gas token: network fees are paid in it (XPL on Plasma Testnet). */
  gas: { symbol: string; decimals: number };
  /**
   * The dollar token chips are bought with (PROTOCOL §3.1). `sharesNativeBalance`: it is the gas
   * token's own balance, so the wallet holds one balance and deposits keep a fee reserve.
   */
  money: { symbol: string; decimals: number; token: string; sharesNativeBalance: boolean };
  faucets: readonly FaucetLink[];
  /** Price of one gas unit now (base fee + tip, gas-token units) for fee estimates; 0n while unknown. */
  gasPrice: bigint;
  /**
   * Dollar price of one gas token (its market price, read once per load from the profile's
   * gasUsdFeeds; display only), or null: unknown, none configured, or the gas token is the dollar.
   */
  gasUsd: number | null;
  /** Local anvil (dev faucet available). */
  local: boolean;
  commit: string;
  /** Version shown to the player (X.Y.Z, Z = commits in the build's history), '' in a dev build. */
  version: string;
  /** First RPC of config.json (what "Add network" proposes to the wallet). */
  rpcUrl: string;
  /** The network's official RPC list (a docs page), '' if the profile names none. */
  rpcListUrl: string;
  /** Contract addresses the wizard asks the player to compare with the wallet's prompt. */
  core: string;
  bank: string;
  /** Nickname registry (CLIENT §4.2), or '' when this deployment has none. */
  names: string;
}

/** A wallet confirmation the user is being asked for (docs/TESTER_GUIDE.md §3 order). */
export type PromptKind = 'connect' | 'network' | 'name' | 'master' | 'grant' | 'gas' | 'deposit' | 'withdraw' | 'operator' | 'revoke' | 'owner-tx' | 'chat';
/** The two prompts of adding money: the permit signature (or `approve`), then the deposit. */
export type DepositStep = 'permit' | 'approve' | 'deposit';

export interface SetupState {
  wallet: 'none' | 'locked' | 'connected';
  /** Address of the stored (locked) built-in wallet. */
  lockedAddress: Address | null;
  browserWallets: readonly { id: string; name: string; icon?: string }[];
  /** The connected wallet's chain id (browser wallet), or null (built-in, not connected). */
  walletChainId: number | null;
  /** The wallet signs for the configured chain (always true for the built-in wallet). */
  walletChainOk: boolean;
  /** The owner's nickname ('' = none), or null while unknown (not connected, not read yet, no registry). */
  nickname: string | null;
  /** Master secret S available on this device (step 1). */
  masterReady: boolean;
  /**
   * Built-in wallet only (null otherwise): its key exists outside this browser — a backup file was
   * saved, or the wallet came from an imported key or a backup. 'needed' only offers the file
   * (wizard step 1, Settings); nothing waits for it (CLIENT §3.1).
   */
  walletBackup: 'needed' | 'done' | null;
  /**
   * A random master secret (the wallet signs non-deterministically, PROTOCOL §11) needs its
   * encrypted backup file before any deposit (step 4); null when S re-derives from the wallet.
   */
  masterBackup: 'needed' | 'done' | null;
  session: Address | null;
  /** The session key's gas-token balance. */
  sessionGas: bigint;
  /** Session gas below the threshold the largest transaction needs up front (network profile budget). */
  sessionGasLow: boolean;
  /** The session gas the client tops up to (network profile budget). */
  sessionGasTarget: bigint;
  grant: { grantId: Hex; maxLock: bigint; spent: bigint; expiry: bigint; revoked: boolean } | null;
  /** Default grant budget (max(5 × largest buy-in, 10 000)). */
  defaultBudget: bigint;
  /**
   * Gas the owner wallet should hold for its own transactions and a session top-up (network
   * profile's owner reserve); with a shared money/gas balance, deposits leave this much.
   */
  ownerGasMin: bigint;
}

/** A lobby chat message (CLIENT §4.3). */
export interface ChatLine {
  id: string;
  /** Milliseconds: the sender's time, at most the time it arrived. */
  at: number;
  text: string;
  /** Lower-case owner address of a verified sender (wallet binding checked), else null. */
  owner: string | null;
  /** The sender's chat key (x-only public key, hex). */
  pubkey: string;
  /** Sent from this account. */
  mine: boolean;
  /** Own messages: on the way, accepted by at least one relay, or refused by every relay. */
  state: 'sending' | 'sent' | 'failed';
}

/** Lobby chat (CLIENT §4.3): messages of the last minutes, while a lobby is open. */
export interface ChatState {
  /** config.json has a chat block (relays and channel). */
  enabled: boolean;
  /** Relays connected now, and configured. */
  connected: number;
  relays: number;
  /** Oldest first. */
  lines: readonly ChatLine[];
}

/** Hand history of the open table (its History tab, CLIENT §4): read newest first, page by page. */
export interface TableHistoryState {
  tableId: bigint;
  /** Finished hands, newest first. */
  records: readonly HandRecord[];
  loading: boolean;
  /** Every hand since the table was created is in `records`. */
  complete: boolean;
  error: string | null;
}

export interface AppState {
  boot: Boot;
  /** Web page or the desktop shell (desktop/adapter). */
  shell: 'web' | 'desktop';
  network: NetworkInfo;
  setup: SetupState;
  /** A wallet prompt in progress (the UI shows "confirm in your wallet"). */
  prompt: { kind: PromptKind; step?: DepositStep } | null;
  /** A long command in progress (e.g. 'join', 'create', 'benchmark'). */
  busy: string | null;
  proverMode: string;
  account: AccountState;
  lobby: readonly LobbyTable[];
  device: DeviceInfo;
  rpc: readonly RpcEndpoint[];
  /** Tables for which this device holds an invite key (from invite links). */
  invites: readonly bigint[];
  /** Tables whose opened invite link was replaced by the host (the link no longer works). */
  staleInvites: readonly bigint[];
  /** Private tables closed or removed from the list on this device (CLIENT §3 "Closing a private table"). */
  hiddenTables: readonly bigint[];
  /**
   * The open table across the player's app windows: `leader` — this window runs its protocol;
   * `otherWindowContinues` — another app window is ready to take over if this one closes (null:
   * unknown, no Web Locks).
   */
  tableWindow: { leader: boolean; otherWindowContinues: boolean | null } | null;
  /** Nicknames by lower-case owner address (CLIENT §4.2): only addresses that have one. */
  names: Readonly<Record<string, string>>;
  /** Session addresses of this account (a table's `host` may be one of them). */
  myAddresses: readonly Address[];
  /** The open table, or null. */
  table: TableSnapshot | null;
  /** The open table's hand history once its History tab asked for it (`loadTableHistory`), else null. */
  tableHistory: TableHistoryState | null;
  /**
   * The owner's seat is in the roster of a hand that has not returned to Idle at some table
   * (CLIENT §4: close-window guard and stay-online warning).
   */
  stayOnline: boolean;
  /**
   * Tables where the owner left during a hand that is still running (the app finishes it in the
   * background), and ended ones where the seat was penalized (CLIENT §4, "Finishing hands").
   */
  finishing: readonly FinishingTable[];
  chat: ChatState;
  toasts: readonly Toast[];
}

/** Availability of a nickname for the connected owner. */
export type NameCheck = 'available' | 'mine' | 'taken' | 'invalid' | 'error';

/** PROTOCOL §4.1: what a private table's host may change after creation. */
export interface TableRules {
  maxMediumBots: number;
  maxStrongBots: number;
  chat: boolean;
}

export interface CreatedTable {
  tableId: bigint;
  /** Invite link for a private table (`#/join/<tableId>/<inviteKey>`). */
  invite: string | null;
}

export interface Commands {
  connectBrowserWallet(id?: string): Promise<void>;
  createBuiltInWallet(password: string): Promise<void>;
  importKey(privateKey: string, password: string): Promise<void>;
  restoreBackup(backupJson: string, password: string): Promise<void>;
  unlockBuiltInWallet(password: string): Promise<void>;
  forgetBuiltInWallet(): Promise<void>;
  disconnect(): void;
  /** Wizard step 2: asks a browser wallet to switch to (or add) the configured chain. */
  switchNetwork(): Promise<void>;
  /** NameRegistry.isAvailable for the connected owner (syntax is checked in the UI first). */
  checkName(name: string): Promise<NameCheck>;
  /** Wizard step 3 / Settings: setName by the OWNER wallet (one transaction); the old name is released. */
  setNickname(name: string): Promise<void>;
  /** Settings: clearName by the owner wallet. */
  clearNickname(): Promise<void>;
  /** Wallet panel: leave the seat at `tableId` (stack + bond back to the free balance; after the hand if in one). */
  leaveSeatAt(tableId: bigint): Promise<void>;
  /** Wallet panel: sends the session key's gas back to the owner wallet (all but the fee). */
  returnSessionGas(): Promise<void>;
  /**
   * Account menu: disconnects this device — forgets the connection, the master secret and the
   * session data stored here; the built-in wallet's encrypted key stays unless `forgetWallet`.
   */
  signOut(opts: { forgetWallet: boolean }): Promise<void>;
  exportWallet(password: string): Promise<{ backup: string; privateKey: Hex }>;
  /** The player saved a backup file (its download link was used): unblocks funding. */
  confirmBackup(kind: 'wallet' | 'master'): Promise<void>;
  /** Encrypted backup file (JSON) of a random master secret, under `password` (≥ 8 characters). */
  backupMaster(password: string): Promise<string>;
  /** Another device: the master secret from its backup file (a wallet with random S). */
  restoreMaster(backupJson: string, password: string): Promise<void>;
  /** Step 1: MasterKey signature (twice for browser wallets; the UI explains it first). */
  unlockMaster(): Promise<void>;
  /** Step 2: one SessionGrant (any table, 24 h); `budget` overrides the default maxLock. */
  signGrant(budget?: bigint): Promise<void>;
  /** Step 3: owner → session gas transfer (top up to the network profile's session budget). */
  fundSession(): Promise<void>;
  /** Wizard / Wallet: `TokenBank` deposit of `chips` (cents) from the owner wallet (permit, else approve + deposit). */
  deposit(chips: bigint): Promise<void>;
  /** Wallet: `TokenBank.withdraw` of `chips` (cents) to `to` (default: the owner wallet). */
  withdraw(chips: bigint, to?: Address): Promise<void>;
  /** Local anvil only: sets the owner's gas balance and mints test dollars. */
  devFaucet(): Promise<void>;
  /** One shuffle proof on this device (CLIENT §4 device check); resolves to milliseconds. */
  runBenchmark(): Promise<number>;
  /** Opens a table (subscribes to its snapshot). `frame` selects a mock frame (MockPort only). */
  openTable(tableId: bigint, frame?: number): void;
  closeTable(): void;
  act(call: ActCall): Promise<void>;
  joinSeat(seat: number, buyIn: bigint): Promise<void>;
  setSitOutNext(on: boolean): Promise<void>;
  /** PROTOCOL §5 rule 5a: post the big blind live and the small blind dead to play the next hand. */
  setPostToEnter(on: boolean): Promise<void>;
  sitIn(): Promise<void>;
  leaveTable(): Promise<void>;
  topUp(amount: bigint): Promise<void>;
  topUpBond(): Promise<void>;
  createTable(params: TableParams, isPrivate: boolean): Promise<CreatedTable>;
  /** Stores the invite key of a link so the owner can join that private table. */
  acceptInvite(tableId: bigint, key: Hex): Promise<void>;
  /** The link to share for a private table this account hosts or is invited to, or null. */
  inviteLinkFor(tableId: bigint): Promise<string | null>;
  rotateInvite(tableId: bigint): Promise<string>;
  /**
   * CLIENT §3 "Closing a private table": the host replaces the invite signer by a key it neither
   * stores nor shows (every link given out stops working) and hides the table on this device.
   */
  closePrivateTable(tableId: bigint): Promise<void>;
  /** CLIENT §3: forgets this device's invite to a private table and hides it (no transaction). */
  hidePrivateTable(tableId: bigint): Promise<void>;
  /**
   * PROTOCOL §4.3: the host of a private table changes its bot limits and chat switch
   * (`setTableRules`). Public tables never change.
   */
  setTableRules(tableId: bigint, rules: TableRules): Promise<void>;
  /** CLIENT §4.4: a message to the open table's chat (seated players, chat on). */
  sendTableChat(text: string): Promise<void>;
  /** CLIENT §4.4: a quick reaction (code 0..15) to the open table's chat. */
  sendTableReaction(code: number): Promise<void>;
  rotateSessionKey(): Promise<void>;
  revokeGrant(grantId: Hex): Promise<void>;
  setRpc(list: RpcEndpoint[]): Promise<void>;
  /**
   * CLIENT §5: an RPC endpoint of the player's own, typed on the start-up error screen. It must
   * answer the configured chain id; it is then saved like a custom endpoint of Settings, first in
   * the list, and the screen reloads the app.
   */
  addStartupRpc(url: string): Promise<StartupRpcResult>;
  /**
   * The open table's History tab: reads the hands that ended since the last call (the first call
   * reads the newest page); `older` reads about one more page of older hands.
   */
  loadTableHistory(tableId: bigint, opts?: { older?: boolean }): Promise<void>;
  /**
   * A table window may close itself (after the player left, CLIENT §4): this window sends nothing
   * right now (no transaction, proof or wallet prompt in progress), and every table where the
   * owner is seated and this window runs the protocol has another app window queued to take over.
   */
  canCloseWindow(): Promise<boolean>;
  /**
   * CLIENT §1.1: loads the app again on the network of the other money, at the hash route `hash` ('' its
   * first screen), and remembers the choice on this device. Resolves false, and changes nothing, while
   * this window is needed: a transaction, proof or wallet prompt in progress, or a seat of the owner
   * that is in a hand or ready for the next one and that no other app window would take over.
   */
  switchMoney(real: boolean, hash?: string): Promise<boolean>;
  /** Diagnostics text for bug reports (no keys, no master secret, no signatures, no invite keys). */
  diagnostics(): string;
  dismissToast(id: number): void;
  /** The player's "hide empty" age in seconds: how far back the lobby looks for empty tables (CLIENT §4). */
  setEmptyTablesAge(seconds: number): void;
  /** Removes an ended "Finishing hands" row (one with a penalty) from the lobby. */
  dismissFinishing(tableId: bigint): void;
  /** A lobby shows the chat (true) or stopped showing it (false): relays are connected meanwhile. */
  watchChat(on: boolean): void;
  /**
   * Sends a lobby chat message as the owner (needs the master secret on this device; the first
   * message of a device asks the owner wallet to bind the chat key, CLIENT §4.3).
   */
  sendChat(text: string): Promise<void>;
}

/** Scenario control, present only on the mock port (dev switcher). */
export interface DevControls {
  scenarios: readonly { id: string; title: string; tableId: bigint; frames: readonly { id: string; title: string }[] }[];
  current(): { tableId: bigint; frame: number } | null;
}

export interface ClientPort {
  getState(): AppState;
  subscribe(listener: () => void): () => void;
  commands: Commands;
  dev?: DevControls;
}
