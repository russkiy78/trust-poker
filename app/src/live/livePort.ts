// SPDX-License-Identifier: MIT OR Apache-2.0
// ClientPort on @trust-poker/core: the playable beta client (docs/CLIENT.md). One instance per tab.
//
// Start-up: config.json → RPC list (config + the user's custom endpoints) → refuse to run when the
// RPC chain id, the core's code or bank() disagree with the config → crypto, prover, ZK cache
// status → wallet (stored built-in wallet is offered for unlock; a remembered browser wallet
// reconnects silently) → master secret from this device → lobby scan and table engines.
import { finishingKey, finishingRow, trackFinishing, type FinishingTable } from '../model/finishing';
import { createPublicClient, createWalletClient, decodeEventLog, erc20Abi, http, parseUnits, type Address, type Hex } from 'viem';
import {
  ChainSource,
  HandState,
  SeatStatus,
  deriveInviteKey,
  getCrypto,
  initialDeck,
  iTrustPokerAbi,
  isZeroAddress,
  tableChatAbi,
  tableChatFits,
  NO_GRANT,
  tokenBankAbi,
  testDollarAbi,
  depositChips as depositToBank,
  chipsToUnits,
  unitsToChips,
  ownerGasReserve,
  policyFees,
  registerNetwork,
  randomScalar,
  sameAddress,
  sendContractTx,
  ShufflePrecomputer,
  deckToChain,
  toChainPoint,
  signInvite,
  stayOnlineRequired,
  buildJoinCall,
  seatKeyPair,
  walletFor,
  chatKeyTypedData,
  deriveChatKey,
  type ChatBinding,
  type ChatKey,
  type Clients,
  type ConfirmInputs,
  type Crypto,
} from '@trust-poker/core';
import type { ActCall } from '../betting/betting';
import { ConfigError, isLocalDevChain, loadConfig, type AppConfig } from '../config/config';
import { configFor, openMode, pinMode, startMode, type MoneyMode } from '../config/moneyMode';
import type { AccountState, DeviceInfo, LobbyTable, RpcEndpoint } from '../model/snapshot';
import { isUserRejection } from '../model/setup';
import type { TableParams, TableView } from '../model/types';
import { clock } from '../port/clock';
import type { AppState, ClientPort, Commands, CreatedTable, PromptKind, SetupState, StartupRpcResult, Toast } from '../port/port';
import { isRpcUrl, rpcHost } from '../model/rpcUrl';
import { tableWindowId } from '../model/windowName';
import { kvGet, kvSet } from '../storage/kv';
import { walletBackupKey } from '../wallet/backup';
import { loadDesktopAdapter } from '../wallet/desktop';
import {
  connectBrowserWallet,
  createBuiltInWallet,
  discoverBrowserWallets,
  ensureChain,
  exportBuiltInWallet,
  forgetBuiltInWallet,
  restoreBuiltInWallet,
  storedBuiltInWallet,
  unlockBuiltInWallet,
  walletChainId,
  type AppWallet,
  type BrowserWalletInfo,
} from '../wallet/wallets';
import { CHAT_OFF, ChatTooFastError, LobbyChat, type ChatIdentity } from './chat';
import { ClientLog, buildDiagnostics } from './diagnostics';
import {
  InviteStaleError,
  closingInviteSigner,
  currentInviteKey,
  forgetInvite,
  inviteKeyMatches,
  inviteLink,
  loadHiddenTables,
  loadInvites,
  saveInvite,
  setTableHidden,
} from './invites';
import { LobbyScanner, withFresherSnapshots } from './lobby';
import { seatsOwner } from '../model/lobby';
import { NameCache, isValidName, isReservedName, nameRegistryAbi } from './names';
import { makeProver, type ProgressProver } from './prover';
import { TableLeadership, sendLockName, withLock } from './locks';
import { AppSource, Poller, RpcPacer, broadcastRaw, makeAppClients, makeQuorum, serialized } from './rpc';
import { fetchUsdPrice } from './price';
import { SessionManager } from './session';
import { TableEngine } from './tableEngine';
import { TableHistory } from './tableHistory';

/**
 * Tables that need an engine: the open one, every table where the owner is seated per the lobby,
 * and — whatever the lobby says — every engine whose own snapshot shows the owner seated or that is
 * in the middle of an obligation. Regression: open a table, go to the lobby, come
 * back — with a lobby scan that did not list the new seat yet, the engine was stopped mid-proof and
 * a second one started the same proof again on return; the prover queue looked hung.
 */
/**
 * Operators of `owner`'s seats at the tables the lobby lists them at. A lobby record carries no
 * operator, so each such table's full view is asked for (`viewOf`: an engine's snapshot, else a read).
 */
export async function seatOperators(lobby: readonly LobbyTable[], owner: Address, viewOf: (tableId: bigint) => Promise<TableView | null>): Promise<Address[]> {
  const out: Address[] = [];
  for (const t of lobby.filter((x) => seatsOwner(x, owner))) {
    for (const s of (await viewOf(t.tableId))?.seats ?? []) if (s.status !== SeatStatus.Empty && sameAddress(s.owner, owner)) out.push(s.operator);
  }
  return out;
}

export function wantedEngines(x: {
  openId: bigint | null;
  owner: string | null;
  lobby: readonly LobbyTable[];
  engines: readonly { id: string; seated: boolean; busy: boolean }[];
}): Set<string> {
  const want = new Set<string>();
  if (x.openId !== null) want.add(x.openId.toString());
  if (x.owner) for (const t of x.lobby) if (seatsOwner(t, x.owner)) want.add(t.tableId.toString());
  for (const e of x.engines) if (e.seated || e.busy) want.add(e.id);
  return want;
}

// Poll periods (stretched by RpcPacer on rate limits, ±20 % jitter).
const LOBBY_POLL_MS = 10_000;
const BALANCES_POLL_MS = 15_000;
const RPC_PROBE_MS = 60_000;
const TABLE_POLL_MS = 1000;
const SEATED_POLL_MS = 3000;
const HIDDEN_WATCH_POLL_MS = 30_000;
const BROWSER_WALLET_KEY = 'browser-wallet';
/** The player's last choice between test and real money on this device (CLIENT §1.1). */
const MONEY_MODE_KEY = 'money-mode';
/** Contract `sitIn` (PROTOCOL §4.2): the seat is ready again and waits for the big blind. */
const SITTING_IN = { status: SeatStatus.Ready, established: false, sitOutNext: false } as const;

const EMPTY_SETUP: SetupState = {
  wallet: 'none',
  lockedAddress: null,
  browserWallets: [],
  masterReady: false,
  walletBackup: null,
  masterBackup: null,
  session: null,
  sessionGas: 0n,
  sessionGasLow: true,
  sessionGasTarget: 0n,
  grant: null,
  defaultBudget: 10_000n,
  ownerGasMin: 0n,
  walletChainId: null,
  walletChainOk: false,
  nickname: null,
};

function deviceInfo(): DeviceInfo {
  return { threads: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 0, shuffleSeconds: null };
}

export class LivePort implements ClientPort {
  private state: AppState;
  private listeners = new Set<() => void>();
  private toastId = 0;
  private scheduled = false;

  readonly log = new ClientLog();
  /** config.json: both networks, and the one this window plays on (`cfg`). */
  private app: AppConfig | null = null;
  private mode: MoneyMode = 'test';
  private cfg: AppConfig | null = null;
  private clients!: Clients;
  private source!: ChainSource;
  /** THREAT_MODEL §4.5: two-endpoint check of secret-dependent chain data (rebuilt with the RPC list). */
  private quorum: { confirm: ConfirmInputs; singleEndpoint: boolean } | null = null;
  /** Sends a signed session-key transaction to every enabled endpoint (re-broadcast). */
  private broadcast: ((raw: `0x${string}`) => Promise<`0x${string}`>) | null = null;
  private crypto!: Crypto;
  private prover!: ProgressProver;
  private rounds!: ShufflePrecomputer;
  private lobbyScanner!: LobbyScanner;
  private rpcList: RpcEndpoint[] = [];
  private browserWallets: BrowserWalletInfo[] = [];
  private wallet: AppWallet | null = null;
  private session: SessionManager | null = null;
  private lockedAddress: Address | null = null;
  /**
   * The stored built-in wallet is not unlocked, but the master secret is on this device: the
   * table engines keep running with the session key (derived from S), so a reload mid-hand does
   * not stop the automation. Owner actions need the password.
   */
  private walletLocked = false;
  /** The built-in wallet's key was saved as a backup (exported, or created from a key or backup). */
  private walletBackedUp = false;
  private lobby: LobbyTable[] = [];
  private lobbyRaw: LobbyTable[] = [];
  /** The player's "hide empty" age, in seconds (set by the UI from its preference). */
  private emptyTablesAge = 3600;
  private engines = new Map<string, TableEngine>();
  private openId: bigint | null = null;
  private invites: Record<string, Hex> = {};
  private staleInvites = new Set<string>();
  /** Private tables closed or removed from the list on this device (decimal ids). */
  private hiddenTables: string[] = [];
  private ownerGas = 0n;
  /** The owner's dollar tokens in the wallet (token units). */
  private ownerMoney = 0n;
  private chips = 0n;
  /** Latest fee policy result: maxFeePerGas (what a key must hold per gas) and base fee + tip (what a gas unit costs). */
  private maxFeePerGas = 0n;
  private gasPrice = 0n;
  /** The gas token's dollar price, read once per load (price.ts); null while unknown. */
  private gasUsd: number | null = null;
  private device: DeviceInfo = deviceInfo();
  private prompt: AppState['prompt'] = null;
  private busy: string | null = null;
  private desktop = false;
  /** Rate-limit backoff shared by every poll loop of this client (rpc.ts). */
  private pacer = new RpcPacer();
  private pollers: Poller[] = [];
  /** The tab is hidden: lobby, balances and RPC probes pause; seated tables keep playing. */
  private hidden = false;
  /** The browser wallet's current chain id (eth_chainId, then chainChanged events). */
  private walletChain: number | null = null;
  private unwatchChain: (() => void) | null = null;
  /** Per-table protocol leadership across this player's windows (Web Locks). */
  private leadership: { owner: string; l: TableLeadership } | null = null;
  /** This window was opened for one table (its name, model/windowName.ts): it leads that table. */
  private readonly tableWindowId: string | null = tableWindowId()?.toString() ?? null;
  /** Another app window queues for the open table: it continues the protocol if this one closes. */
  private otherWindow: boolean | null = null;
  /** The open table's hand history (History tab), once asked for; dropped when another table opens. */
  private tableHist: { h: TableHistory; loading: boolean; error: string | null; queue: Promise<void> } | null = null;
  /** Nicknames (CLIENT §4.2), null when config.json has no registry. */
  private names: NameCache | null = null;
  private namesPending = false;
  /** Lobby chat (CLIENT §4.3), null when config.json has none (or before it is loaded). */
  private chat: LobbyChat | null = null;
  /** Lobbies shown before the chat existed (watchChat before config.json was read). */
  private chatWatchers = 0;
  /** This device's chat key for its owner (derived once from S). */
  private chatKey: { owner: string; key: ChatKey } | null = null;

  /** Transactions this client sent (hash, label, status): no secrets; for tests and bug reports. */
  txLog(): { t: number; hash: string; label: string; status: string }[] {
    return [...this.log.txs];
  }

  constructor() {
    this.state = this.compose({ kind: 'loading' });
    void this.init();
  }

  // ---------------------------------------------------------------- store plumbing

  getState = (): AppState => this.state;

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  /** Recomputes the state (batched to one microtask) and notifies. */
  private changed = (): void => {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.state = this.compose(this.state.boot);
      for (const l of this.listeners) l();
    });
  };

  private setBoot(boot: AppState['boot']): void {
    this.state = this.compose(boot);
    for (const l of this.listeners) l();
  }

  private toast(kind: Toast['kind'], key: Toast['key'], vars?: Toast['vars']): void {
    const t: Toast = { id: ++this.toastId, kind, key, ...(vars ? { vars } : {}) };
    this.state = { ...this.state, toasts: [...this.state.toasts.slice(-3), t] };
    for (const l of this.listeners) l();
    setTimeout(() => this.commands.dismissToast(t.id), kind === 'error' ? 9000 : 4500);
  }

  private fail(e: unknown, what: string): never {
    if (isUserRejection(e)) {
      // Not an error: the player said no in the wallet. Nothing was signed or sent.
      this.log.add('info', `${what}: declined in the wallet`);
      this.toast('info', 'toast.declined');
      throw e;
    }
    const msg = (e as Error).message?.split('\n')[0] ?? String(e);
    this.log.add('error', `${what}: ${msg}`);
    this.toast('error', 'toast.error', { message: `${what}: ${msg}` });
    throw e;
  }

  private compose(boot: AppState['boot']): AppState {
    if (this.lobbyScanner) this.mergeLobby();
    const cfg = this.cfg;
    const s = this.session;
    const g = s?.grant;
    const open = this.openId !== null ? this.engines.get(this.openId.toString()) : undefined;
    const tableView = open?.view() ?? null;
    if (tableView) this.wantNames([tableView.table.host, ...tableView.table.seats.map((x) => x.owner), ...Object.values(tableView.result?.owners ?? {}), ...Object.values(tableView.logHand?.owners ?? {})]);
    const th = this.tableHist && this.tableHist.h.tableId === this.openId ? this.tableHist : null;
    if (th) this.wantNames(th.h.records.flatMap((r) => Object.values(r.owners ?? {})));
    if (open?.snapshot) clock.setOffset(Number(open.snapshot.timestamp) - open.fetchedAt / 1000);
    const owner = this.wallet?.address;
    const account: AccountState = {
      wallet: this.wallet ? { kind: this.wallet.kind, name: this.wallet.name, owner: this.wallet.address } : null,
      gas: this.ownerGas,
      money: cfg ? unitsToChips(this.ownerMoney, cfg.network.money.decimals) : 0n,
      chips: this.chips,
      loaded: !this.wallet || (this.balancesOf !== null && sameAddress(this.balancesOf, this.wallet.address)),
      // Chips at tables (Wallet panel): stack + bond per seat of this owner, from the snapshots of
      // the engines that run at every table where the owner sits (the lobby shows no stacks).
      seats: owner ? this.mySeats(owner) : [],
      sessions:
        s?.key && g
          ? [{ keyNumber: s.keyNumber, address: s.key.address, grant: g.signed.grant, grantId: g.signed.grantId, spent: g.spent, revoked: g.revoked, gas: s.gas }]
          : s?.key
            ? [{ keyNumber: s.keyNumber, address: s.key.address, grant: { owner: s.wallet.address, session: s.key.address, tableId: 0n, maxLock: 0n, expiry: 0n, salt: 0n }, grantId: '0x', spent: 0n, revoked: true, gas: s.gas }]
            : [],
    };
    return {
      boot,
      shell: this.desktop ? 'desktop' : 'web',
      network: {
        name: cfg?.network.name ?? '…',
        chainId: cfg?.network.chainId ?? 0,
        real: this.mode === 'real',
        other: (this.mode === 'real' ? this.app?.network.name : this.app?.real?.network.name) ?? null,
        gas: { symbol: cfg?.network.nativeCurrency.symbol ?? '', decimals: cfg?.network.nativeCurrency.decimals ?? 18 },
        money: {
          symbol: cfg?.network.money.symbol ?? '',
          decimals: cfg?.network.money.decimals ?? 6,
          token: cfg?.network.money.token ?? '',
          sharesNativeBalance: cfg?.network.money.sharesNativeBalance ?? false,
        },
        faucets: cfg?.network.faucets ?? [],
        gasPrice: this.gasPrice,
        gasUsd: this.gasUsd,
        local: cfg ? isLocalDevChain(cfg) : false,
        commit: cfg?.build?.commit ?? '',
        version: cfg?.build?.version ?? '',
        rpcUrl: cfg?.network.rpcUrls[0] ?? '',
        rpcListUrl: cfg?.network.rpcListUrl ?? '',
        core: cfg?.deployment.core ?? '',
        bank: cfg?.deployment.bank ?? '',
        names: cfg?.names?.registry ?? '',
      },
      setup: {
        ...EMPTY_SETUP,
        wallet: this.wallet && !this.walletLocked ? 'connected' : this.lockedAddress ? 'locked' : 'none',
        lockedAddress: this.lockedAddress,
        browserWallets: this.browserWallets.map((w) => ({ id: w.id, name: w.name, ...(w.icon ? { icon: w.icon } : {}) })),
        walletChainId: this.wallet?.kind === 'browser' ? this.walletChain : null,
        walletChainOk: !!this.wallet && (this.wallet.kind === 'builtin' || this.walletChain === cfg?.network.chainId),
        nickname: this.wallet && this.names?.known(this.wallet.address) ? (this.names.get(this.wallet.address) ?? '') : null,
        masterReady: !!s?.master,
        walletBackup: this.wallet?.kind === 'builtin' || (!this.wallet && this.lockedAddress) ? (this.walletBackedUp ? 'done' : 'needed') : null,
        masterBackup: s?.masterBackup ?? null,
        session: s?.key?.address ?? null,
        sessionGas: s?.gas ?? 0n,
        sessionGasLow: s ? s.gasLow : true,
        sessionGasTarget: s?.budget.target ?? (cfg ? cfg.network.gasBudget.sessionTarget : 0n),
        ownerGasMin: this.ownerGasMin(),
        grant: g ? { grantId: g.signed.grantId, maxLock: g.signed.grant.maxLock, spent: g.spent, expiry: g.signed.grant.expiry, revoked: g.revoked } : null,
        defaultBudget: s ? (5n * s.largestBuyIn > 10_000n ? 5n * s.largestBuyIn : 10_000n) : 10_000n,
      },
      prompt: this.prompt,
      busy: this.busy,
      proverMode: this.prover?.mode ?? '',
      account,
      lobby: this.visibleLobby(),
      device: this.device,
      rpc: this.rpcList,
      invites: Object.keys(this.invites).map((k) => BigInt(k)),
      staleInvites: [...this.staleInvites].map((k) => BigInt(k)),
      hiddenTables: this.hiddenTables.map((k) => BigInt(k)),
      names: this.names?.snapshot() ?? {},
      tableWindow:
        this.openId !== null && this.leadership
          ? { leader: this.leadership.l.leads(this.openId.toString()), otherWindowContinues: this.otherWindow }
          : null,
      myAddresses: this.myAddresses(),
      table: tableView,
      tableHistory: th ? { tableId: th.h.tableId, records: th.h.records, loading: th.loading, complete: th.h.complete, error: th.error } : null,
      stayOnline: this.wallet ? [...this.engines.values()].some((e) => e.snapshot && stayOnlineRequired(e.snapshot.hand, e.snapshot.table, this.wallet!.address)) : false,
      finishing: this.trackFinishing(),
      chat: this.composeChat(),
      toasts: this.state?.toasts ?? [],
    };
  }

  // ---------------------------------------------------------------- start-up

  private get chainId(): bigint {
    return BigInt(this.cfg!.network.chainId);
  }

  private get core(): Address {
    return this.cfg!.deployment.core;
  }

  private async init(): Promise<void> {
    // Ask the browser not to evict this origin's storage (the wallet keystore, S, session state):
    // best effort, browsers may decide silently (THREAT_MODEL residual risk 14).
    if (typeof navigator !== 'undefined') void navigator.storage?.persist?.().catch(() => {});
    try {
      const cfg = await this.pickConfig();
      this.cfg = cfg;
      // The network profile drives fees, RPC limits, gas budgets and the dollar token (core network.ts).
      registerNetwork(cfg.network);
      // Lobby chat (CLIENT §4.3): public relays, independent of the chain and the RPC list.
      if (cfg.chat) {
        this.chat = new LobbyChat(cfg.chat, { changed: this.changed, log: (level, msg) => this.log.add(level, msg) });
        if (this.chatWatchers > 0) this.chat.watch(true);
      }
      // Fees in dollars (CLIENT §3.3): the gas token's market price, once per load, never awaited.
      void fetchUsdPrice(cfg.network.gasUsdFeeds).then((p) => {
        this.gasUsd = p;
        if (p !== null) this.changed();
      });
      const custom = (await kvGet<RpcEndpoint[]>('state', `rpc:${cfg.network.chainId}`)) ?? [];
      const official = cfg.network.rpcUrls.map((url, i) => ({ url, provider: i === 0 ? 'primary' : new URL(url).hostname, official: true, enabled: true, latencyMs: null }));
      this.rpcList = custom.length ? mergeRpc(official, custom) : official;
      this.connectRpc();
      // Refuse to run on a chain or deployment mismatch (CLIENT §1).
      const chainId = await this.clients.publicClient.getChainId();
      if (chainId !== cfg.network.chainId) throw new ConfigError(`the RPC answers chain id ${chainId}, config.json expects ${cfg.network.chainId}`);
      const code = await this.clients.publicClient.getCode({ address: this.core });
      if (!code || code === '0x') throw new ConfigError(`no contract at the configured core ${this.core} on chain ${chainId}`);
      const bank = (await this.clients.publicClient.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'bank' })) as Address;
      if (!sameAddress(bank, cfg.deployment.bank)) throw new ConfigError(`core.bank() is ${bank}, config.json says ${cfg.deployment.bank}`);
      this.crypto = await getCrypto();
      const desktop = await loadDesktopAdapter();
      this.desktop = !!desktop;
      this.prover = await makeProver();
      this.prover.onChange(this.changed);
      this.rounds = new ShufflePrecomputer(this.prover);
      this.invites = await loadInvites({ chainId: this.chainId, core: this.core });
      this.hiddenTables = await loadHiddenTables({ chainId: this.chainId, core: this.core });
      this.lockedAddress = await storedBuiltInWallet();
      if (this.lockedAddress) await this.useLockedBuiltIn(this.lockedAddress);
      this.browserWallets = await discoverBrowserWallets();
      const remembered = await kvGet<string>('state', BROWSER_WALLET_KEY);
      const info = this.browserWallets.find((w) => w.id === remembered);
      if (info) {
        const w = await connectBrowserWallet(info, cfg, this.clients, true).catch(() => null);
        if (w) await this.useWallet(w);
      }
      this.log.add('info', `started: ${cfg.network.name}, core ${this.core}, prover ${this.prover.mode}`);
      this.setBoot({ kind: 'ready' });
      // Modest polling: public RPC endpoints answer HTTP 429 beyond a few requests per second.
      const visible = (ms: number) => () => (this.hidden ? null : ms);
      this.pollers = [
        new Poller(() => this.refreshLobby(), visible(LOBBY_POLL_MS), this.pacer),
        new Poller(() => this.refreshBalances(), visible(BALANCES_POLL_MS), this.pacer),
        new Poller(() => this.probeRpc(), visible(RPC_PROBE_MS), this.pacer),
        // Whether another app window would continue the open table's protocol (table window note).
        new Poller(() => this.refreshHandover(), () => (this.openId !== null ? 5000 : null), this.pacer),
      ];
      for (const p of this.pollers) p.start();
      this.watchVisibility();
    } catch (e) {
      const msg = e instanceof ConfigError ? e.message : `start-up failed: ${(e as Error).message}`;
      this.log.add('error', msg);
      this.setBoot({ kind: 'error', message: msg });
    }
  }

  /** config.json and this window's network in it (CLIENT §1.1). */
  private async pickConfig(): Promise<AppConfig> {
    const app = await loadConfig();
    this.app = app;
    this.mode = startMode({ search: location.search, hash: location.hash, remembered: await kvGet('state', MONEY_MODE_KEY).catch(() => undefined), hasReal: !!app.real });
    const cfg = configFor(app, this.mode);
    if (app.real) pinMode(this.mode);
    return cfg;
  }

  /**
   * This window works for the player right now: a command, wallet prompt, transaction or proof is in
   * progress, or it runs the protocol of a table where the owner sits and no other app window is
   * queued to take that over. `sittingOut`: a seat that sits out and is in no hand needs nobody.
   */
  private async windowNeeded(opts: { sittingOut: boolean }): Promise<boolean> {
    if (this.busy !== null || this.prompt !== null) return true;
    const owner = this.wallet?.address;
    for (const [id, e] of this.engines) {
      if (e.busy) return true;
      const s = e.snapshot;
      const seat = owner && s ? s.table.seats.find((x) => x.status !== SeatStatus.Empty && sameAddress(x.owner, owner)) : undefined;
      if (!s || !seat || !e.automation) continue;
      if (opts.sittingOut && seat.status === SeatStatus.SittingOut && !stayOnlineRequired(s.hand, s.table, owner!)) continue;
      if ((await this.leadership?.l.otherWindowWaits(id)) !== true) return true;
    }
    return false;
  }

  private enabledRpc(): string[] {
    const on = this.rpcList.filter((r) => r.enabled).map((r) => r.url);
    return on.length ? on : this.cfg!.network.rpcUrls;
  }

  private watchVisibility(): void {
    if (typeof document === 'undefined') return;
    const update = () => {
      const hidden = document.visibilityState === 'hidden';
      if (hidden === this.hidden) return;
      this.hidden = hidden;
      this.syncEngines();
      if (!hidden) {
        for (const p of this.pollers) p.poke();
        for (const e of this.engines.values()) e.poke();
      }
    };
    document.addEventListener('visibilitychange', update);
    update();
  }

  /**
   * Resolves nicknames of `addresses` not cached yet (one namesOf call, after the current change
   * settles). Once per address and session: another player's new
   * nickname shows after a reload.
   */
  private wantNames(addresses: readonly string[]): void {
    const n = this.names;
    if (!n || this.namesPending || addresses.every((a) => n.known(a) || /^0x0{40}$/i.test(a))) return;
    this.namesPending = true;
    queueMicrotask(() => {
      void n
        .resolve(addresses)
        .then((changed) => changed && this.changed())
        .catch((e: unknown) => this.log.rpcError(`names: ${(e as Error).message.split('\n')[0]}`))
        .finally(() => (this.namesPending = false));
    });
  }

  private async refreshNames(): Promise<void> {
    const n = this.names;
    if (!n) return;
    // Seat owners, and every table's host (PROTOCOL §4.1: the creator's wallet, shown by nickname).
    // Only addresses not resolved yet: no request at all while the lobby shows nobody new.
    const owners: string[] = this.lobbyRaw.flatMap((t) => [t.info.host, ...t.seats.map((x) => x.owner)]);
    if (this.wallet) owners.push(this.wallet.address);
    if (await n.resolve(owners)) this.changed();
  }

  private connectRpc(): void {
    this.clients = makeAppClients(this.cfg!.network.chainId, this.enabledRpc(), {
      onRateLimit: (url, ms) => this.log.rpcError(`${new URL(url).host}: rate limited, next endpoints for ${(ms / 1000).toFixed(1)} s`),
    });
    this.source = new AppSource(this.clients.publicClient, this.core, BigInt(this.cfg!.deployment.startBlock));
    const urls = this.enabledRpc();
    this.quorum = makeQuorum(this.cfg!.network.chainId, urls, this.core, (url, r) => this.log.rpcError(`quorum: ${url}: ${r}`));
    this.broadcast = broadcastRaw(urls);
    if (this.quorum.singleEndpoint) this.log.add('warn', 'single RPC endpoint: chain data is not cross-checked (add a second endpoint in Settings → Network)');
    this.lobbyScanner = new LobbyScanner(this.clients.publicClient, this.core, BigInt(this.cfg!.deployment.startBlock), (m) => this.log.rpcError(`lobby: ${m}`));
    this.lobbyScanner.setRecentSeconds(this.emptyTablesAge);
    this.names = this.cfg!.names ? new NameCache(this.clients.publicClient, this.cfg!.names.registry) : null;
  }

  private async probeRpc(): Promise<void> {
    if (!this.cfg) return;
    this.rpcList = await Promise.all(
      this.rpcList.map(async (r) => {
        if (!r.enabled) return r;
        const t0 = performance.now();
        try {
          const c = createPublicClient({ transport: http(r.url, { retryCount: 0, timeout: 5000 }) });
          const id = await c.getChainId();
          if (id !== this.cfg!.network.chainId) return { ...r, latencyMs: null, lastError: `chain ${id}` };
          return { url: r.url, provider: r.provider, official: r.official, enabled: r.enabled, latencyMs: Math.round(performance.now() - t0) };
        } catch (e) {
          const code = (e as { code?: number }).code;
          this.pacer.failure(e);
          this.log.rpcError(`${r.url}: ${code ?? ''} ${(e as Error).message.split('\n')[0]}`);
          return { ...r, latencyMs: null, lastError: String(code ?? 'error') };
        }
      }),
    );
    this.changed();
  }

  // ---------------------------------------------------------------- wallet and session

  /** Session from this device's master secret while the built-in wallet is still locked. */
  private async useLockedBuiltIn(address: Address): Promise<void> {
    this.walletBackedUp = !!(await kvGet<boolean>('state', walletBackupKey(address, this.desktop)));
    const locked: AppWallet = {
      kind: 'builtin',
      name: 'Built-in wallet (locked)',
      address,
      owner: { address, signTypedData: () => Promise.reject(new Error('unlock the built-in wallet first')) },
      client: walletFor(this.clients, { address, type: 'json-rpc' } as never),
    };
    const s = new SessionManager(this.clients, this.chainId, this.core, locked);
    if (!(await s.restore())) return;
    this.wallet = locked;
    this.walletLocked = true;
    this.session = s;
    this.session.recoverKey(await this.myOperators());
    void this.refreshBalances();
    this.syncEngines();
  }

  /** Tracks the browser wallet's chain (wizard step 2); the built-in wallet is always on the config chain. */
  private async watchWalletChain(w: AppWallet | null): Promise<void> {
    this.unwatchChain?.();
    this.unwatchChain = null;
    this.walletChain = null;
    const p = w?.kind === 'browser' ? w.provider : undefined;
    if (!p) return;
    this.walletChain = await walletChainId(p).catch(() => null);
    const onChain = (id: unknown) => {
      try {
        this.walletChain = Number(BigInt(id as string));
      } catch {
        this.walletChain = null;
      }
      this.changed();
    };
    p.on?.('chainChanged', onChain as never);
    this.unwatchChain = () => p.removeListener?.('chainChanged', onChain as never);
  }

  /** Browser wallet on another chain: switch first (its own explained prompt), then sign. */
  private async ensureWalletChain(): Promise<void> {
    const w = this.wallet;
    if (w?.kind !== 'browser' || !w.provider || this.walletChain === this.cfg!.network.chainId) return;
    const p = w.provider;
    await this.withPrompt('network', () => ensureChain(p, this.cfg!));
    this.walletChain = await walletChainId(p).catch(() => null);
    this.changed();
  }

  private requireUnlocked(): void {
    if (this.walletLocked) throw new Error('unlock the built-in wallet first (Welcome screen)');
  }

  /**
   * No funds move to a random master secret before its backup is saved (setup step 4; it derives
   * the session key). The built-in wallet's own backup file is optional (CLIENT §3.1).
   */
  private requireBackups(): void {
    if (this.session?.masterBackup === 'needed') throw new Error('save the master-key backup first (setup step 4)');
  }

  /**
   * Records the built-in wallet's backup: the wallet in use, or the one stored on this device while
   * it is locked. A locked wallet without a master secret here (e.g. a new core) has no session, so
   * `this.wallet` stays null; up to 0.4.180 its saved backup was written down but never shown.
   */
  private async markWalletBackedUp(address: string): Promise<void> {
    await kvSet('state', walletBackupKey(address, this.desktop), true);
    const current = this.wallet?.address ?? this.lockedAddress;
    if (current && sameAddress(current, address)) this.walletBackedUp = true;
    this.changed();
  }

  private async useWallet(w: AppWallet): Promise<void> {
    this.walletLocked = false;
    for (const e of this.engines.values()) e.stop();
    this.engines.clear();
    this.wallet = w;
    this.walletBackedUp = w.kind === 'builtin' && !!(await kvGet<boolean>('state', walletBackupKey(w.address, this.desktop)));
    await this.watchWalletChain(w);
    await this.names?.resolve([w.address]).catch(() => false);
    this.session = new SessionManager(this.clients, this.chainId, this.core, w);
    await this.session.restore();
    this.session.recoverKey(await this.myOperators());
    await this.refreshBalances();
    this.syncEngines();
    this.changed();
  }

  /**
   * Operators of the seats this owner holds (session-key recovery, §3.2 step 6). The seats come
   * from the lobby's records, which carry no operators: those come from the table's engine
   * snapshot or, where there is none yet (a new device, a wallet just connected), one full view.
   */
  private async myOperators(): Promise<Address[]> {
    const owner = this.wallet?.address;
    if (!owner) return [];
    return seatOperators(this.lobby, owner, async (id) => this.engines.get(id.toString())?.snapshot?.table ?? (await this.lobbyScanner.readTable(id).catch(() => null)));
  }

  /** The owner's seats with their chips (Wallet panel), from the engines' snapshots. */
  private mySeats(owner: Address): AccountState['seats'] {
    return [...this.engines.values()].flatMap((e) => {
      const s = e.snapshot;
      if (!s) return [];
      return s.table.seats.flatMap((x, seat) =>
        x.status !== SeatStatus.Empty && sameAddress(x.owner, owner) ? [{ tableId: s.tableId, seat, stack: x.stack, bond: x.bond, inHand: s.hand.state !== HandState.Idle, leaving: x.leaveRequested }] : [],
      );
    });
  }

  private myAddresses(): Address[] {
    if (!this.wallet) return [];
    return [this.wallet.address, ...(this.session?.sessionAddresses() ?? [])];
  }

  // ---------------------------------------------------------------- lobby chat (CLIENT §4.3)

  private composeChat(): AppState['chat'] {
    const chat = this.chat;
    if (!chat) return CHAT_OFF;
    // Own messages are marked as soon as S is on this device (also those sent from another one).
    const owner = this.wallet?.address ?? this.lockedAddress;
    if (owner && this.session?.master && this.chatKey?.owner !== owner.toLowerCase()) chat.addMyKey(this.chatKeyOf(owner, this.session.master).pubkey);
    const st = chat.snapshot();
    this.wantNames(st.lines.flatMap((l) => (l.owner ? [l.owner] : [])));
    return st;
  }

  private chatKeyOf(owner: Address, master: Uint8Array): ChatKey {
    const o = owner.toLowerCase();
    if (this.chatKey?.owner !== o) this.chatKey = { owner: o, key: deriveChatKey(master, owner) };
    return this.chatKey.key;
  }

  /** The sender for the chat: needs S on this device (step 1 of the connection wizard). */
  private chatIdentity(): ChatIdentity {
    const owner = this.wallet?.address ?? this.lockedAddress;
    const master = this.session?.master;
    if (!owner || !master) throw new Error('connect your wallet and sign the master key first (it unlocks your chat key)');
    const key = this.chatKeyOf(owner, master);
    return { owner, key, binding: () => this.chatBinding(owner, key.pubkey) };
  }

  /**
   * The owner wallet's ChatKey signature over this device's chat key: asked for once (a browser
   * wallet shows it; the built-in wallet signs silently), then kept on this device. Not a secret:
   * every message carries it.
   */
  private async chatBinding(owner: Address, pubkey: string): Promise<ChatBinding> {
    const k = `chat-binding:${owner.toLowerCase()}`;
    const saved = await kvGet<{ pubkey: string; chainId: string; signature: Hex }>('state', k);
    if (saved && saved.pubkey === pubkey) return { owner, chainId: BigInt(saved.chainId), signature: saved.signature };
    const w = this.wallet;
    if (!w || this.walletLocked || w.address.toLowerCase() !== owner.toLowerCase()) throw new Error('unlock your wallet: the first chat message asks it to confirm your chat key');
    const chainId = this.chainId;
    const signature = await this.withPrompt('chat', () => w.owner.signTypedData(chatKeyTypedData(chainId, owner, pubkey) as never));
    await kvSet('state', k, { pubkey, chainId: chainId.toString(), signature });
    this.log.add('info', 'chat: chat key confirmed by the owner wallet');
    return { owner, chainId, signature };
  }

  private async withPrompt<T>(kind: PromptKind, f: () => Promise<T>): Promise<T> {
    if (kind !== 'connect' && kind !== 'network') await this.ensureWalletChain();
    // Built-in wallets sign silently (CLIENT §3.2); only browser wallets show a prompt.
    if (this.wallet?.kind === 'browser') this.prompt = { kind };
    this.changed();
    try {
      return await f();
    } finally {
      this.prompt = null;
      this.changed();
    }
  }

  private async withBusy<T>(what: string, f: () => Promise<T>): Promise<T> {
    this.busy = what;
    this.changed();
    try {
      return await f();
    } finally {
      this.busy = null;
      this.changed();
    }
  }

  private requireSession(): SessionManager {
    if (!this.session?.master || !this.session.key) throw new Error('sign the master key first (onboarding)');
    return this.session;
  }

  /** Fees from a block by the profile's policy: what a key must hold per gas, and what a gas unit costs. */
  private setFees(chainId: number, baseFeePerGas: bigint | null | undefined): void {
    const fees = policyFees(chainId, baseFeePerGas);
    if (!fees) return;
    this.maxFeePerGas = fees.maxFeePerGas;
    this.gasPrice = (baseFeePerGas ?? 0n) + fees.maxPriorityFeePerGas;
  }

  /** The wallet whose balances were last read (AccountState.loaded). */
  private balancesOf: Address | null = null;

  private async refreshBalances(): Promise<void> {
    if (!this.cfg) return;
    try {
      const pc = this.clients.publicClient;
      if (!this.wallet) {
        // No wallet yet: still price the actions at the current fees (Help, the wizard's overview).
        this.setFees(pc.chain.id, (await pc.getBlock({ blockTag: 'latest' })).baseFeePerGas);
        this.changed();
        return;
      }
      const [gas, money, chips, block] = await Promise.all([
        pc.getBalance({ address: this.wallet.address }),
        pc.readContract({ address: this.cfg.network.money.token, abi: erc20Abi, functionName: 'balanceOf', args: [this.wallet.address] }),
        pc.readContract({ address: this.cfg.deployment.bank, abi: tokenBankAbi, functionName: 'balanceOf', args: [this.wallet.address] }) as Promise<bigint>,
        pc.getBlock({ blockTag: 'latest' }),
      ]);
      this.ownerGas = gas;
      this.ownerMoney = money;
      this.chips = chips;
      this.balancesOf = this.wallet.address;
      this.setFees(pc.chain.id, block.baseFeePerGas);
      const before = this.session?.gas ?? 0n;
      await this.session?.refresh();
      // Session gas arrived: own obligations backing off after "insufficient funds" go again now.
      if (this.session && this.session.gas > before) for (const e of this.engines.values()) e.gasArrived();
      this.changed();
      void this.autoFundSession();
    } catch (e) {
      this.log.rpcError(`balances: ${this.pacer.failure(e) ? 'rate limited, backing off: ' : ''}${(e as Error).message.split('\n')[0]}`);
    }
  }

  private async refreshHandover(): Promise<void> {
    const id = this.openId?.toString();
    const l = this.leadership?.l;
    const next = id && l ? await l.otherWindowWaits(id) : null;
    if (next !== this.otherWindow) {
      this.otherWindow = next;
      this.changed();
    }
  }

  private lastAutoFund = 0;

  /**
   * Built-in wallet at a table: tops the session key up to its budget by itself when it falls below
   * the threshold (CLIENT §3.2 step 4 — the built-in wallet signs without prompts; the wizard's
   * step 5 is silent too). A browser wallet gets a toast and confirms in Settings → Sessions.
   */
  private async autoFundSession(): Promise<void> {
    const s = this.session;
    if (this.wallet?.kind !== 'builtin' || this.walletLocked || !s?.key || !s.master || !s.gasLow) return;
    const owner = this.wallet.address;
    if (!this.lobby.some((t) => seatsOwner(t, owner)) || Date.now() - this.lastAutoFund < 60_000) return;
    const p = s.gasProposal();
    // Keep the transfer's own fee (21,000 gas at maxFeePerGas, twice over) in the owner wallet.
    if (!p || this.ownerGas < p.value + 42_000n * this.maxFeePerGas) return;
    this.lastAutoFund = Date.now();
    try {
      const hash = await s.fund();
      if (hash) {
        this.log.tx(hash, 'session gas top-up (built-in wallet, automatic)', 'success');
        this.toast('info', 'toast.sessionFunded');
      }
    } catch (e) {
      this.log.add('error', `session gas top-up: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  /**
   * A core transaction of a session key: one at a time per key in this window and across the
   * player's windows (locks.ts), re-broadcast to every enabled endpoint (tx.ts).
   */
  private sessionTx(w: ReturnType<SessionManager['sessionWallet']>, functionName: string, args: readonly unknown[]) {
    const a = w.account.address;
    return serialized(a.toLowerCase(), () =>
      withLock(sendLockName(a), () =>
        sendContractTx(this.clients.publicClient, w, { address: this.core, abi: iTrustPokerAbi, functionName, args } as never, this.broadcast ? { broadcast: this.broadcast } : {}),
      ),
    );
  }

  /**
   * Gas the owner wallet should keep (network profile's owner reserve, raised at high fees): what the
   * wizard asks for, and what a deposit leaves when money and gas are one balance.
   */
  private ownerGasMin(): bigint {
    const n = this.cfg?.network;
    return n ? ownerGasReserve(n, this.maxFeePerGas) : 0n;
  }

  private async ownerTx(kind: PromptKind, address: Address, abi: unknown, functionName: string, args: readonly unknown[]) {
    const w = this.wallet!;
    const r = await this.withPrompt(kind, () => sendContractTx(this.clients.publicClient, w.client, { address, abi, functionName, args } as never));
    this.log.tx(r.hash, `${functionName} (owner)`, r.status);
    if (r.status !== 'success') throw new Error(`${functionName} reverted`);
    return r;
  }

  // ---------------------------------------------------------------- lobby and tables

  /** `lobby` = the last scan with the engines' fresher snapshots merged in. */
  private mergeLobby(): void {
    this.lobby = withFresherSnapshots(this.lobbyRaw, this.lobbyScanner.lastBlock, new Map([...this.engines].map(([id, e]) => [id, e.snapshot])));
  }

  private visibleLobby(): LobbyTable[] {
    const owner = this.wallet?.address;
    const mine = this.myAddresses();
    return this.lobby.filter((t) => {
      if (!t.info.isPrivate) return true;
      // Private tables: host, seated players and invite holders only (CLIENT §4 decisions).
      if (mine.some((a) => sameAddress(a, t.info.host) || sameAddress(a, t.info.hostOperator))) return true;
      if (seatsOwner(t, owner)) return true;
      return this.invites[t.tableId.toString()] !== undefined;
    });
  }

  private async refreshLobby(): Promise<void> {
    if (!this.cfg) return;
    try {
      this.lobbyRaw = await this.lobbyScanner.scan(Object.keys(this.invites).map((k) => BigInt(k)));
      this.mergeLobby();
      if (this.session?.master && !this.session.key) {
        const operators = await this.myOperators();
        if (this.session?.master && !this.session.key) this.session.recoverKey(operators);
      }
      this.syncEngines();
      this.changed();
      await this.refreshNames().catch((e: unknown) => this.log.rpcError(`names: ${(e as Error).message.split('\n')[0]}`));
    } catch (e) {
      this.log.rpcError(`lobby: ${this.pacer.failure(e) ? 'rate limited, backing off: ' : ''}${(e as Error).message.split('\n')[0]}`);
    }
  }

  /** Engines for the open table (1 s) and every table where the owner is seated (3 s, background). */
  private syncEngines(): void {
    if (!this.cfg || !this.crypto) return;
    const owner = this.wallet?.address;
    const want = wantedEngines({
      openId: this.openId,
      owner: owner ?? null,
      lobby: this.lobby,
      engines: [...this.engines].map(([id, e]) => ({ id, seated: !!owner && !!e.snapshot && e.snapshot.table.seats.some((x) => x.status !== SeatStatus.Empty && sameAddress(x.owner, owner)), busy: e.busy })),
    });
    const lead = this.leadershipFor(owner ?? null);
    for (const [id, e] of this.engines) {
      const hasKeys = !!e.d.master === !!this.session?.master && e.d.owner === (owner ?? null);
      if (!want.has(id) || !hasKeys) {
        e.stop();
        this.engines.delete(id);
        if (!want.has(id)) lead?.release(id);
      }
    }
    for (const id of want) {
      let e = this.engines.get(id);
      if (!e) {
        const s = this.session;
        e = new TableEngine({
          tableId: BigInt(id),
          clients: this.clients,
          source: this.source,
          core: this.core,
          chainId: this.chainId,
          crypto: this.crypto,
          prover: this.prover,
          rounds: this.rounds,
          log: this.log,
          owner: owner ?? null,
          master: s?.master ?? null,
          sessionWallet: s?.master && s.key ? () => s.sessionWallet() : null,
          tableChat: this.cfg!.deployment.tableChat,
          onChange: this.changed,
          onError: (what) => {
            if (what !== 'gas') return;
            if (this.wallet?.kind === 'builtin' && !this.walletLocked) {
              this.lastAutoFund = 0;
              void this.refreshBalances();
            } else this.toast('error', 'toast.sessionGasLow');
          },
          pacer: this.pacer,
          ...(this.quorum ? { confirm: this.quorum.confirm, singleEndpoint: this.quorum.singleEndpoint } : {}),
          ...(this.broadcast ? { broadcast: this.broadcast } : {}),
        });
        this.engines.set(id, e);
        e.automation = !lead || lead.leads(id);
      }
      // One protocol engine per table across the player's windows: this table's own window takes
      // the lead (steal), other windows queue and take over if it closes (locks.ts).
      if (lead && owner) lead.claim(id, { steal: this.tableWindowId === id });
      const open = this.openId?.toString() === id;
      if (e.automation || open) e.start(this.engineInterval(id, owner));
      else e.stop(); // another window runs this table: nothing to poll here until it hands over
      e.setInterval(this.engineInterval(id, owner));
    }
  }

  /**
   * Poll period of a table: 1 s for the open table in a visible tab, 3 s for tables where the
   * owner is seated in the background (obligations keep being met), 30 s for watching in a hidden tab.
   */
  private finishing: FinishingTable[] = [];
  private finishingDismissed = new Set<string>();

  /**
   * CLIENT §4 "Finishing hands": tables where the owner's seat asked to leave during a hand that is
   * still running, and ended ones where the seat was penalized (until dismissed).
   */
  private trackFinishing(): FinishingTable[] {
    const live: FinishingTable[] = [];
    for (const [id, e] of this.engines) {
      const snap = e.snapshot;
      const seat = e.ownSeat();
      if (!snap || seat === null) continue;
      const row = finishingRow(BigInt(id), snap, seat, e.penaltyIn(snap.hand.handId, seat));
      if (row) live.push(row);
    }
    this.finishing = trackFinishing(this.finishing, live, (r) => this.engines.get(r.tableId.toString())?.penaltyIn(r.handId, r.seat) ?? 0n, this.finishingDismissed);
    return this.finishing;
  }

  /** This window's table leadership for `owner` (recreated when the account changes). */
  private leadershipFor(owner: string | null): TableLeadership | null {
    if (!owner || !this.cfg) {
      this.leadership?.l.releaseAll();
      this.leadership = null;
      return null;
    }
    if (this.leadership?.owner !== owner.toLowerCase()) {
      this.leadership?.l.releaseAll();
      const l = new TableLeadership(`tp-table:${this.chainId}:${this.core.toLowerCase()}:${owner.toLowerCase()}`, (id, leader) => {
        const e = this.engines.get(id);
        if (e) {
          e.setAutomation(leader);
          if (leader) e.start(this.engineInterval(id, this.wallet?.address));
          else if (this.openId?.toString() !== id) e.stop();
        }
        this.log.add('info', `table ${id}: ${leader ? 'this window runs the protocol' : 'another window runs the protocol'}`);
        this.changed();
      });
      this.leadership = { owner: owner.toLowerCase(), l };
    }
    return this.leadership.l;
  }

  private engineInterval(id: string, owner: Address | undefined): number {
    const open = this.openId?.toString() === id;
    if (open && !this.hidden) return TABLE_POLL_MS;
    const t = this.lobby.find((x) => x.tableId.toString() === id);
    const seated = !!t && seatsOwner(t, owner);
    return seated || !t ? SEATED_POLL_MS : HIDDEN_WATCH_POLL_MS;
  }

  private engine(tableId = this.openId): TableEngine {
    const e = tableId !== null ? this.engines.get(tableId.toString()) : undefined;
    if (!e) throw new Error('table not open');
    return e;
  }

  private lobbyTable(tableId: bigint): LobbyTable | undefined {
    return this.lobby.find((t) => t.tableId === tableId);
  }

  /** Session key number that hosts `tableId` (createTable was sent by a session key), or null. */
  /**
   * A table chat transaction (CLIENT §4.4) of the open table, sent by the session key that operates
   * this account's seat there (TableChat accepts a seat's owner or operator).
   */
  private async chatTx(functionName: 'say' | 'react', payload: string | number): Promise<void> {
    const e = this.engine();
    if (e.view()?.mySeat === null || e.view()?.mySeat === undefined) throw new Error('only seated players can write in the table chat');
    const s = this.requireSession();
    const w = s.sessionWallet();
    const a = w.account.address;
    const r = await serialized(a.toLowerCase(), () =>
      withLock(sendLockName(a), () =>
        sendContractTx(this.clients.publicClient, w, { address: this.cfg!.deployment.tableChat, abi: tableChatAbi, functionName, args: [e.d.tableId, payload] } as never, this.broadcast ? { broadcast: this.broadcast } : {}),
      ),
    );
    this.log.tx(r.hash, `table chat ${functionName} (table ${e.d.tableId})`, r.status);
    if (r.status !== 'success') throw new Error(`${functionName} reverted`);
    e.chatSent();
  }

  /** The session key that created the table (PROTOCOL §4.1 `hostOperator`), if it is one of ours. */
  private hostKey(tableId: bigint): number | null {
    const t = this.lobbyTable(tableId);
    if (!t || !this.session) return null;
    return this.session.keyNumberOf(t.info.hostOperator) ?? this.session.keyNumberOf(t.info.host);
  }

  /**
   * A host call on a private table (PROTOCOL §4.3): from the session key that created it when
   * this device still has it, else from the owner wallet, which is the host of every table this app
   * created through a session grant (one wallet confirmation).
   */
  private async hostTx(tableId: bigint, functionName: 'setInviteSigner' | 'setTableRules', args: readonly unknown[]) {
    const s = this.requireSession();
    const k = this.hostKey(tableId);
    if (k !== null) {
      const r = await this.sessionTx(s.sessionWallet(k), functionName, args);
      this.log.tx(r.hash, functionName, r.status);
      if (r.status !== 'success') throw new Error(`${functionName} reverted`);
      return r;
    }
    const host = this.lobbyTable(tableId)?.info.host ?? (await this.lobbyScanner.info(tableId)).host;
    if (!this.wallet || !sameAddress(host, this.wallet.address)) throw new Error('only the host can change this table');
    return this.ownerTx('owner-tx', this.core, iTrustPokerAbi, functionName, args);
  }

  private async inviteKeyFor(tableId: bigint): Promise<Hex | null> {
    const stored = this.invites[tableId.toString()];
    if (stored) return stored;
    const s = this.session;
    if (!s?.master || !this.wallet) return null;
    // The current signer (the host may have rotated it): one full view, only for a host without a stored key.
    const t = await this.lobbyScanner.readTable(tableId);
    if (isZeroAddress(t.inviteSigner)) return null;
    const cur = currentInviteKey(s.master, { chainId: this.chainId, core: this.core }, tableId, this.wallet.address, t.inviteSigner);
    return cur?.privateKey ?? null;
  }

  /**
   * Buys `chips` chips with the owner's dollar tokens (PROTOCOL §3.1: one chip = 0.01 of the token):
   * an EIP-2612 permit signature and `depositWithPermit`, or `approve` + `deposit` (core bank.ts).
   * Where money and gas are one balance, the wallet keeps the owner gas reserve.
   */
  private async depositChips(chips: bigint): Promise<void> {
    if (chips <= 0n) throw new Error('nothing to deposit');
    this.requireUnlocked();
    const net = this.cfg!.network;
    const value = chipsToUnits(chips, net.money.decimals);
    const scale = 10n ** BigInt(Math.max(0, net.nativeCurrency.decimals - net.money.decimals));
    const reserve = net.money.sharesNativeBalance ? this.ownerGasMin() / scale : 0n;
    if (this.ownerMoney < value + reserve) {
      const have = unitsToChips(this.ownerMoney, net.money.decimals);
      throw new Error(
        reserve > 0n
          ? `the wallet has ${have} cents of ${net.money.symbol}; a deposit of ${chips} cents keeps ${unitsToChips(reserve, net.money.decimals)} cents there for fees`
          : `the wallet has ${have} cents of ${net.money.symbol}, the deposit needs ${chips}`,
      );
    }
    const w = this.wallet!;
    const r = await this.withPrompt('deposit', () =>
      depositToBank({
        publicClient: this.clients.publicClient,
        wallet: w.client,
        bank: this.cfg!.deployment.bank,
        money: net.money,
        chips,
        onStep: (step) => {
          if (this.wallet?.kind === 'browser') {
            this.prompt = { kind: 'deposit', step };
            this.changed();
          }
        },
      }),
    );
    if (r.approve) this.log.tx(r.approve.hash, 'approve (owner)', r.approve.status);
    this.log.tx(r.deposit.hash, `${r.usedPermit ? 'depositWithPermit' : 'deposit'} (owner)`, r.deposit.status);
    if (r.deposit.status !== 'success') throw new Error('deposit reverted');
    await this.refreshBalances();
  }

  /** Grant, gas and chips for a lock of `lock` chips, in the tester-guide order (grant → gas → chips). */
  private async prepareLock(lock: bigint): Promise<void> {
    const s = this.requireSession();
    if (!(await s.grantCovers(lock))) {
      this.requireUnlocked();
      await this.withPrompt('grant', () => s.signNewGrant({ lock }));
    }
    if (s.gasLow) {
      this.requireUnlocked();
      this.requireBackups();
      await this.withPrompt('gas', () => s.fund());
    }
    await this.refreshBalances();
    // Short of free chips: the missing amount comes from the wallet (the join form says so first).
    if (this.chips < lock) await this.depositChips(lock - this.chips);
  }

  // ---------------------------------------------------------------- commands

  commands: Commands = {
    connectBrowserWallet: async (id) => {
      try {
        if (!this.browserWallets.length) this.browserWallets = await discoverBrowserWallets(500);
        const info = this.browserWallets.find((w) => w.id === id) ?? this.browserWallets[0];
        if (!info) throw new Error('no browser wallet found (install MetaMask, Rabby or another EIP-1193 wallet)');
        const w = await this.withPrompt('connect', async () => (await connectBrowserWallet(info, this.cfg!, this.clients))!);
        await kvSet('state', BROWSER_WALLET_KEY, info.id);
        await this.useWallet({ ...w, kind: 'browser' });
        this.toast('success', 'toast.walletConnected');
      } catch (e) {
        this.fail(e, 'connect');
      }
    },
    createBuiltInWallet: async (password) => {
      try {
        await this.useWallet(await createBuiltInWallet(this.clients, password));
        this.lockedAddress = this.wallet!.address;
        this.toast('success', 'toast.walletCreated');
      } catch (e) {
        this.fail(e, 'create wallet');
      }
    },
    importKey: async (pk, password) => {
      try {
        await this.useWallet(await createBuiltInWallet(this.clients, password, pk));
        this.lockedAddress = this.wallet!.address;
        // The player holds the private key already: it is the backup.
        await this.markWalletBackedUp(this.wallet!.address);
        this.toast('success', 'toast.walletImported');
      } catch (e) {
        this.fail(e, 'import');
      }
    },
    restoreBackup: async (json, password) => {
      try {
        await this.useWallet(await restoreBuiltInWallet(this.clients, json, password));
        this.lockedAddress = this.wallet!.address;
        await this.markWalletBackedUp(this.wallet!.address);
        this.toast('success', 'toast.walletImported');
      } catch (e) {
        this.fail(e, 'restore');
      }
    },
    unlockBuiltInWallet: async (password) => {
      try {
        await this.useWallet(await unlockBuiltInWallet(this.clients, password));
      } catch (e) {
        this.fail(e, 'unlock');
      }
    },
    forgetBuiltInWallet: async () => {
      await forgetBuiltInWallet();
      this.lockedAddress = null;
      this.commands.disconnect();
    },
    disconnect: () => {
      for (const e of this.engines.values()) e.stop();
      this.engines.clear();
      this.finishing = [];
      this.leadershipFor(null);
      this.wallet = null;
      this.session = null;
      void this.watchWalletChain(null);
      void kvSet('state', BROWSER_WALLET_KEY, '');
      this.changed();
    },
    checkName: async (name) => {
      const n = this.names;
      if (!n || !this.wallet) return 'error';
      if (!isValidName(name) || isReservedName(name)) return 'invalid';
      try {
        const ok = (await this.clients.publicClient.readContract({ address: n.registry, abi: nameRegistryAbi, functionName: 'isAvailable', args: [name, this.wallet.address] })) as boolean;
        if (!ok) return 'taken';
        return n.get(this.wallet.address) === name ? 'mine' : 'available';
      } catch (e) {
        this.log.rpcError(`names: ${(e as Error).message.split('\n')[0]}`);
        return 'error';
      }
    },
    setNickname: async (name) => {
      try {
        this.requireUnlocked();
        const n = this.names;
        if (!n || !this.wallet) throw new Error('this deployment has no nickname registry');
        const owner = this.wallet.address;
        await this.ownerTx('name', n.registry, nameRegistryAbi, 'setName', [name]);
        n.put(owner, name);
        this.toast('success', 'toast.nameSet', { name });
        this.changed();
      } catch (e) {
        this.fail(e, 'nickname');
      }
    },
    clearNickname: async () => {
      try {
        this.requireUnlocked();
        const n = this.names;
        if (!n || !this.wallet) throw new Error('this deployment has no nickname registry');
        const owner = this.wallet.address;
        await this.ownerTx('name', n.registry, nameRegistryAbi, 'clearName', []);
        n.put(owner, '');
        this.toast('info', 'toast.nameCleared');
        this.changed();
      } catch (e) {
        this.fail(e, 'nickname');
      }
    },
    switchNetwork: async () => {
      try {
        if (!this.wallet) throw new Error('connect a wallet first');
        await this.ensureWalletChain();
        this.toast('success', 'toast.networkReady', { name: this.cfg!.network.name });
      } catch (e) {
        this.fail(e, 'network');
      }
    },
    exportWallet: async (password) => {
      try {
        const r = await exportBuiltInWallet(password);
        return { backup: r.backup, privateKey: r.privateKey };
      } catch (e) {
        return this.fail(e, 'export');
      }
    },
    confirmBackup: async (kind) => {
      if (kind === 'wallet') {
        const a = this.wallet?.kind === 'builtin' ? this.wallet.address : this.lockedAddress;
        if (a) await this.markWalletBackedUp(a);
        this.log.add('info', 'built-in wallet backup saved');
      } else {
        await this.session?.confirmMasterBackup();
        this.log.add('info', 'master-key backup saved');
      }
      this.changed();
    },
    backupMaster: async (password) => {
      try {
        const s = this.session ?? this.fail(new Error('connect a wallet first'), 'master backup');
        return await s.backupMaster(password);
      } catch (e) {
        return this.fail(e, 'master backup');
      }
    },
    restoreMaster: async (json, password) => {
      try {
        const s = this.session ?? this.fail(new Error('connect a wallet first'), 'master restore');
        await s.restoreMaster(json, password, await this.myOperators());
        await s.refresh();
        for (const e of this.engines.values()) e.stop();
        this.engines.clear();
        this.syncEngines();
        this.toast('success', 'toast.masterReady');
      } catch (e) {
        this.fail(e, 'master restore');
      }
    },
    unlockMaster: async () => {
      try {
        this.requireUnlocked();
        const s = this.session ?? this.fail(new Error('connect a wallet first'), 'master key');
        const operators = await this.myOperators();
        await this.withPrompt('master', () => s.unlockMaster(operators));
        await s.refresh();
        this.syncEngines();
        if (s.masterBackup === 'needed') {
          this.log.add('warn', 'MasterKey signatures differ: random master key on this device, backup required (PROTOCOL §11)');
          this.toast('info', 'toast.masterRandom');
        } else this.toast('success', 'toast.masterReady');
      } catch (e) {
        this.fail(e, 'master key');
      }
    },
    signGrant: async (budget) => {
      try {
        this.requireUnlocked();
        const s = this.requireSession();
        await this.withPrompt('grant', () => s.signNewGrant(budget !== undefined ? { budget } : {}));
        await s.refresh();
        this.toast('success', 'toast.grantSigned');
      } catch (e) {
        this.fail(e, 'grant');
      }
    },
    fundSession: async () => {
      try {
        this.requireUnlocked();
        this.requireBackups();
        const s = this.requireSession();
        const hash = await this.withPrompt('gas', () => s.fund());
        if (hash) this.log.tx(hash, 'session gas transfer (owner)', 'success');
        await this.refreshBalances();
        this.toast('success', 'toast.sessionFunded');
      } catch (e) {
        this.fail(e, 'gas transfer');
      }
    },
    deposit: async (chips) => {
      try {
        await this.depositChips(chips);
        this.toast('success', 'toast.deposited', { amount: chips });
      } catch (e) {
        this.fail(e, 'deposit');
      }
    },
    withdraw: async (chips, to) => {
      try {
        this.requireUnlocked();
        const dest = to ?? this.wallet!.address;
        await this.ownerTx('withdraw', this.cfg!.deployment.bank, tokenBankAbi, 'withdraw', [dest, chips]);
        await this.refreshBalances();
        if (sameAddress(dest, this.wallet!.address)) this.toast('success', 'toast.withdrawn', { amount: chips });
        else this.toast('success', 'toast.withdrawnTo', { amount: chips, to: dest });
      } catch (e) {
        this.fail(e, 'withdraw');
      }
    },
    devFaucet: async () => {
      try {
        if (!this.cfg || !isLocalDevChain(this.cfg) || !this.clients.testClient || !this.wallet) throw new Error('only on the local anvil');
        // Gas (anvil cheat) and $1,000 of the local TestDollar (anyone may mint it). The mint is sent
        // as the owner through anvil's impersonation, so a browser wallet shows no prompt for it.
        const tc = this.clients.testClient;
        const owner = this.wallet.address;
        await tc.setBalance({ address: owner, value: parseUnits('100', 18) });
        await tc.impersonateAccount({ address: owner });
        try {
          const mint = await createWalletClient({ account: owner, chain: this.clients.chain, transport: this.clients.transport }).writeContract({
            address: this.cfg.network.money.token,
            abi: testDollarAbi,
            functionName: 'mint',
            args: [owner, chipsToUnits(100_000n, this.cfg.network.money.decimals)],
          });
          await this.clients.publicClient.waitForTransactionReceipt({ hash: mint });
        } finally {
          await tc.stopImpersonatingAccount({ address: owner });
        }
        await this.refreshBalances();
      } catch (e) {
        this.fail(e, 'dev faucet');
      }
    },
    runBenchmark: async () => {
      return this.withBusy('benchmark', async () => {
        const c = this.crypto;
        const J = toChainPoint(c.mulG(randomScalar()));
        // CLIENT §5a: the deck-independent part of a round is prepared ahead; the turn costs the rest.
        const t0 = performance.now();
        const { result: prep } = await this.prover.run({ kind: 'shufflePrep', J });
        const t1 = performance.now();
        await this.prover.run({ kind: 'shuffle', ctx: `0x${'00'.repeat(32)}`, deckIn: deckToChain(initialDeck(c)), prep });
        const ms = performance.now() - t1;
        this.device = { ...this.device, shuffleSeconds: Math.round(ms / 100) / 10 };
        this.log.add('info', `benchmark: shuffle round ${(ms / 1000).toFixed(2)} s (prepared ahead in ${((t1 - t0) / 1000).toFixed(2)} s)`);
        return ms;
      });
    },
    openTable: (tableId) => {
      this.openId = tableId;
      if (this.tableHist && this.tableHist.h.tableId !== tableId) this.tableHist = null;
      this.syncEngines();
      this.pollers[3]?.poke();
      const e = this.engines.get(tableId.toString());
      // Only hands that end from now on get a result banner (older ones are in History).
      e?.markOpened();
      void e?.tick();
      this.changed();
    },
    closeTable: () => {
      this.openId = null;
      this.syncEngines();
      this.changed();
    },
    act: async (call: ActCall) => {
      try {
        await this.engine().act(call);
      } catch (e) {
        this.fail(e, 'action');
      }
    },
    joinSeat: async (seat, buyIn) => {
      const tableId = this.openId!;
      try {
        await this.withBusy('join', async () => {
          const s = this.requireSession();
          const t = await this.lobbyScanner.readTable(tableId);
          const p = t.params;
          // The invite first: a replaced link fails here, before any prompt, proof or transaction.
          let inviteSig: Hex = '0x';
          if (!isZeroAddress(t.inviteSigner)) {
            const key = await this.inviteKeyFor(tableId);
            if (!key) throw new Error('this private table needs an invite link');
            if (!inviteKeyMatches(key, t.inviteSigner)) throw new InviteStaleError(tableId);
            inviteSig = await signInvite(key, this.chainId, this.core, tableId, this.wallet!.address);
          }
          await this.prepareLock(buyIn + p.bond);
          // PROTOCOL §4.2: the seat key, derived from the owner's master secret (§11).
          const owner = this.wallet!.address;
          const seatKey = seatKeyPair(this.crypto, s.master!, { chainId: this.chainId, core: this.core, tableId, seat, owner });
          const call = await buildJoinCall(
            { crypto: this.crypto, prover: this.prover },
            { tableId, seat, buyIn, seatKey, table: { chainId: this.chainId, core: this.core, owner }, inviteSig, grant: { grant: s.grant!.signed.grant, signature: s.grant!.signed.signature } },
          );
          const r = await this.engine(tableId).send(call.functionName, call.args, `join seat ${seat}`);
          if (r.status !== 'success') throw new Error('join reverted');
          // CLIENT §3: taking a seat at a hidden private table lists it again.
          this.hiddenTables = await setTableHidden({ chainId: this.chainId, core: this.core }, tableId, false);
          await this.refreshLobby();
          await this.refreshBalances();
        });
        this.toast('success', 'toast.joined', { seat: seat + 1 });
      } catch (e) {
        if (e instanceof InviteStaleError) {
          this.staleInvites.add(e.tableId.toString());
          this.log.add('info', e.message);
          this.toast('error', 'toast.inviteStale');
          this.changed();
          throw e;
        }
        this.fail(e, 'join');
      }
    },
    setSitOutNext: async (on) => {
      try {
        const e = this.engine();
        const seat = e.view()?.mySeat;
        const v = seat !== null && seat !== undefined ? e.snapshot?.table.seats[seat] : undefined;
        if (on) await e.sendSeatChange('sitting', { sitOutNext: true }, 'sitOut', [e.d.tableId], 'sitOut');
        else if (v?.status === SeatStatus.SittingOut) await e.sendSeatChange('sitting', SITTING_IN, 'sitIn', [e.d.tableId], 'sitIn');
        else this.toast('info', 'toast.sitOutPending');
        void e.tick();
      } catch (e) {
        this.fail(e, 'sit out');
      }
    },
    setPostToEnter: async (on) => {
      try {
        const e = this.engine();
        await e.sendSeatChange('postToEnter', { postToEnter: on }, 'postToEnter', [e.d.tableId, on], 'postToEnter');
        void e.tick();
      } catch (e) {
        this.fail(e, 'post to enter');
      }
    },
    sitIn: async () => {
      try {
        const e = this.engine();
        await e.sendSeatChange('sitting', SITTING_IN, 'sitIn', [e.d.tableId], 'sitIn');
        void e.tick();
        this.toast('success', 'toast.sitIn');
      } catch (e) {
        this.fail(e, 'sit in');
      }
    },
    leaveSeatAt: async (tableId) => {
      try {
        const e = this.engines.get(tableId.toString());
        if (!e) throw new Error(`no engine for table ${tableId}`);
        const live = e.snapshot && e.snapshot.hand.state !== HandState.Idle;
        await e.send('leaveTable', [tableId], 'leaveTable');
        void e.tick();
        await this.refreshBalances();
        void this.refreshLobby();
        this.toast('info', live ? 'toast.leaveAfterHand' : 'toast.left');
      } catch (e) {
        this.fail(e, 'leave');
      }
    },
    returnSessionGas: async () => {
      try {
        const s = this.requireSession();
        if (this.state.stayOnline) throw new Error('your seat is in a hand: return the session gas after it ends');
        const hash = s.key ? await withLock(sendLockName(s.key.address), () => s.sweepToOwner()) : null;
        if (!hash) throw new Error('the session key holds less than the transfer fee');
        this.log.tx(hash, 'session gas returned to the wallet', 'success');
        await this.refreshBalances();
        this.toast('success', 'toast.sessionGasReturned');
      } catch (e) {
        this.fail(e, 'return session gas');
      }
    },
    signOut: async ({ forgetWallet }) => {
      if (this.session?.masterBackup === 'needed') return this.fail(new Error('the master key of this device has no backup yet: save it first (setup step 4)'), 'sign out');
      if (forgetWallet && this.lockedAddress && !this.walletBackedUp) return this.fail(new Error('the built-in wallet has no backup yet: save it first (setup step 1)'), 'sign out');
      for (const e of this.engines.values()) e.stop();
      this.engines.clear();
      this.leadershipFor(null);
      await this.session?.forgetDevice().catch(() => {});
      if (forgetWallet && (this.wallet?.kind === 'builtin' || this.lockedAddress)) {
        await forgetBuiltInWallet();
        this.lockedAddress = null;
      }
      this.wallet = null;
      this.walletLocked = false;
      this.session = null;
      void this.watchWalletChain(null);
      await kvSet('state', BROWSER_WALLET_KEY, '');
      this.log.add('info', `signed out on this device${forgetWallet ? ' (built-in wallet forgotten)' : ''}`);
      this.toast('info', 'toast.signedOut');
      this.changed();
    },
    dismissFinishing: (tableId) => {
      for (const r of this.finishing) if (r.tableId === tableId && r.done) this.finishingDismissed.add(finishingKey(r));
      this.finishing = this.finishing.filter((r) => !(r.tableId === tableId && r.done));
      this.changed();
    },
    leaveTable: async () => {
      try {
        const e = this.engine();
        const live = e.snapshot && e.snapshot.hand.state !== HandState.Idle;
        await e.send('leaveTable', [e.d.tableId], 'leaveTable');
        void e.tick();
        await this.refreshBalances();
        this.toast('info', live ? 'toast.leaveAfterHand' : 'toast.left');
      } catch (e) {
        this.fail(e, 'leave');
      }
    },
    topUp: async (amount) => {
      try {
        const e = this.engine();
        await this.prepareLock(amount);
        await e.send('topUp', [e.d.tableId, amount], 'topUp');
        void e.tick();
        this.toast('success', 'toast.toppedUp', { amount });
      } catch (e) {
        this.fail(e, 'top up');
      }
    },
    topUpBond: async () => {
      try {
        const e = this.engine();
        const t = e.snapshot!.table;
        const seat = e.view()!.mySeat!;
        await this.prepareLock(t.params.bond - t.seats[seat]!.bond);
        await e.send('topUpBond', [e.d.tableId], 'topUpBond');
        void e.tick();
        this.toast('success', 'toast.bondRestored');
      } catch (e) {
        this.fail(e, 'bond');
      }
    },
    createTable: async (params: TableParams, isPrivate: boolean): Promise<CreatedTable> => {
      try {
        return await this.withBusy('create', async () => {
          const s = this.requireSession();
          const owner = this.wallet!.address;
          if (s.gasLow) {
            this.requireBackups();
            await this.withPrompt('gas', () => s.fund());
          }
          const pc = this.clients.publicClient;
          const scope = { chainId: this.chainId, core: this.core, host: owner };
          const predicted = (await pc.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'nextTableId' })) as bigint;
          const key0 = isPrivate ? deriveInviteKey(s.master!, { ...scope, tableId: predicted }, 0n) : null;
          const sw = s.sessionWallet();
          // PROTOCOL §4.1: sent with the session grant, so the owner wallet is the host (shown
          // with its nickname) and this session key the host operator.
          // An expired or revoked grant would make the core refuse the call: then direct mode (host = this session key).
          const now = BigInt(Math.floor(Date.now() / 1000));
          const g = s.grant && !s.grant.revoked && s.grant.signed.grant.expiry > now + 60n ? s.grant.signed : null;
          const r = await this.sessionTx(sw, 'createTable', [{ ...params, inviteSigner: key0?.address ?? params.inviteSigner }, g?.grant ?? NO_GRANT, g?.signature ?? '0x']);
          this.log.tx(r.hash, 'createTable', r.status);
          const receipt = await pc.getTransactionReceipt({ hash: r.hash });
          let tableId: bigint | null = null;
          for (const l of receipt.logs) {
            try {
              const ev = decodeEventLog({ abi: iTrustPokerAbi, data: l.data, topics: l.topics });
              if (ev.eventName === 'TableCreated') tableId = (ev.args as { tableId: bigint }).tableId;
            } catch {
              // other log
            }
          }
          if (tableId === null) throw new Error('TableCreated not found');
          let invite: string | null = null;
          if (isPrivate) {
            let key = key0!;
            if (tableId !== predicted) {
              // Another table was created first: re-derive for the real id and set it (this session key is the host operator).
              key = deriveInviteKey(s.master!, { ...scope, tableId }, 0n);
              const r2 = await this.sessionTx(sw, 'setInviteSigner', [tableId, key.address]);
              this.log.tx(r2.hash, 'setInviteSigner', r2.status);
            }
            this.invites = await saveInvite({ chainId: this.chainId, core: this.core }, tableId, key.privateKey);
            invite = inviteLink(location.href, tableId, key.privateKey);
          }
          this.lobbyScanner.remember(tableId);
          await this.refreshLobby();
          return { tableId, invite };
        });
      } catch (e) {
        return this.fail(e, 'create table');
      }
    },
    acceptInvite: async (tableId, key) => {
      // A link whose key is no longer the table's invite signer (rotated) is not stored.
      const t = await this.lobbyScanner.readTable(tableId).catch(() => null);
      if (t && !isZeroAddress(t.inviteSigner) && !inviteKeyMatches(key, t.inviteSigner)) {
        this.staleInvites.add(tableId.toString());
        this.log.add('info', `invite link for table ${tableId} is stale (rotated by the host)`);
        this.changed();
        return;
      }
      this.staleInvites.delete(tableId.toString());
      this.invites = await saveInvite({ chainId: this.chainId, core: this.core }, tableId, key);
      // CLIENT §3: an invite to a hidden private table lists it again.
      this.hiddenTables = await setTableHidden({ chainId: this.chainId, core: this.core }, tableId, false);
      void this.refreshLobby();
      this.changed();
    },
    inviteLinkFor: async (tableId) => {
      const key = await this.inviteKeyFor(tableId);
      return key ? inviteLink(location.href, tableId, key) : null;
    },
    rotateInvite: async (tableId) => {
      try {
        const s = this.requireSession();
        const t = await this.lobbyScanner.readTable(tableId);
        const scope = { chainId: this.chainId, core: this.core };
        const cur = currentInviteKey(s.master!, scope, tableId, this.wallet!.address, t.inviteSigner);
        const next = deriveInviteKey(s.master!, { ...scope, tableId, host: this.wallet!.address }, (cur?.n ?? -1n) + 1n);
        await this.hostTx(tableId, 'setInviteSigner', [tableId, next.address]);
        this.invites = await saveInvite(scope, tableId, next.privateKey);
        this.toast('info', 'toast.inviteRotated');
        return inviteLink(location.href, tableId, next.privateKey);
      } catch (e) {
        return this.fail(e, 'rotate link');
      }
    },
    closePrivateTable: async (tableId) => {
      try {
        const s = this.requireSession();
        const t = await this.lobbyScanner.readTable(tableId);
        if (isZeroAddress(t.inviteSigner)) throw new Error('a public table cannot be closed');
        if (t.seats.some((x) => x.status !== SeatStatus.Empty && sameAddress(x.owner, this.wallet?.address))) throw new Error('leave the table first');
        const scope = { chainId: this.chainId, core: this.core };
        // CLIENT §3: a key that is neither stored nor shown, so every link given out stops working.
        const next = closingInviteSigner(s.master!, scope, tableId, this.wallet!.address, t.inviteSigner);
        await this.hostTx(tableId, 'setInviteSigner', [tableId, next]);
        this.invites = await forgetInvite(scope, tableId);
        this.hiddenTables = await setTableHidden(scope, tableId, true);
        this.toast('success', 'toast.tableClosed');
        this.changed();
        void this.refreshLobby();
      } catch (e) {
        this.fail(e, 'close table');
      }
    },
    hidePrivateTable: async (tableId) => {
      try {
        const scope = { chainId: this.chainId, core: this.core };
        this.invites = await forgetInvite(scope, tableId);
        this.hiddenTables = await setTableHidden(scope, tableId, true);
        this.toast('info', 'toast.tableHidden');
        this.changed();
        void this.refreshLobby();
      } catch (e) {
        this.fail(e, 'remove table');
      }
    },
    setTableRules: async (tableId, rules) => {
      try {
        await this.hostTx(tableId, 'setTableRules', [tableId, rules.maxMediumBots, rules.maxStrongBots, rules.chat]);
        await this.refreshLobby();
        this.engines.get(tableId.toString())?.tick();
        this.toast('success', 'toast.rulesChanged');
      } catch (e) {
        this.fail(e, 'table rules');
      }
    },
    sendTableChat: async (text) => {
      try {
        if (!tableChatFits(text)) throw new Error('message too long');
        await this.chatTx('say', text);
      } catch (e) {
        this.fail(e, 'table chat');
      }
    },
    sendTableReaction: async (code) => {
      try {
        await this.chatTx('react', code);
      } catch (e) {
        this.fail(e, 'table chat');
      }
    },
    rotateSessionKey: async () => {
      try {
        this.requireUnlocked();
        const s = this.requireSession();
        const owner = this.wallet!.address;
        const seated = this.lobby.filter((t) => seatsOwner(t, owner)).map((t) => t.tableId);
        await this.withPrompt('operator', () => s.rotate(seated));
        for (const e of this.engines.values()) e.stop();
        this.engines.clear();
        this.syncEngines();
        this.toast('success', 'toast.sessionRotated', { k: s.keyNumber });
      } catch (e) {
        this.fail(e, 'rotate');
      }
    },
    revokeGrant: async (grantId) => {
      try {
        this.requireUnlocked();
        const s = this.requireSession();
        await this.withPrompt('revoke', () => s.revokeGrant(grantId));
        this.toast('info', 'toast.grantRevoked');
        this.changed();
      } catch (e) {
        this.fail(e, 'revoke');
      }
    },
    addStartupRpc: async (raw): Promise<StartupRpcResult> => {
      const url = raw.trim();
      if (!isRpcUrl(url)) return 'invalid';
      const cfg = this.cfg ?? (await this.pickConfig().catch(() => null));
      if (!cfg) return 'unreachable';
      const id = await probeChainId(url);
      if (id === null) return 'unreachable';
      if (id !== cfg.network.chainId) return 'wrongChain';
      const key = `rpc:${cfg.network.chainId}`;
      const saved = (await kvGet<RpcEndpoint[]>('state', key)) ?? [];
      const own: RpcEndpoint = { url, provider: rpcHost(url), official: false, enabled: true, latencyMs: null };
      await kvSet('state', key, [own, ...saved.filter((r) => r.url !== url)]);
      this.log.add('info', `own RPC endpoint ${own.provider} added on the start-up screen`);
      return 'ok';
    },
    setRpc: async (list) => {
      this.rpcList = list;
      await kvSet('state', `rpc:${this.cfg!.network.chainId}`, list);
      for (const e of this.engines.values()) e.stop();
      this.engines.clear();
      this.connectRpc();
      if (this.wallet) {
        // The built-in wallet's client must use the new transport; a browser wallet signs through its provider.
        const w = this.wallet;
        this.wallet = null;
        await this.useWallet(w.kind === 'builtin' ? { ...w, client: walletFor(this.clients, w.client.account) } : w);
      }
      this.syncEngines();
      void this.probeRpc();
    },
    loadTableHistory: async (tableId, opts = {}) => {
      if (!this.cfg || this.openId !== tableId) return;
      if (!this.tableHist || this.tableHist.h.tableId !== tableId) {
        // The history starts at the table's creation (PROTOCOL §4.6: its summary, read once).
        let lowest: bigint;
        try {
          lowest = this.lobbyTable(tableId)?.info.createdBlock ?? (await this.lobbyScanner.info(tableId)).createdBlock;
        } catch (e) {
          this.log.rpcError(`table ${tableId} history: ${this.pacer.failure(e) ? 'rate limited, backing off: ' : ''}${(e as Error).message.split('\n')[0]}`);
          return;
        }
        if (this.openId !== tableId) return;
        if (!this.tableHist || this.tableHist.h.tableId !== tableId) {
          this.tableHist = { h: new TableHistory({ client: this.clients.publicClient, core: this.core, tableId, lowest }), loading: false, error: null, queue: Promise.resolve() };
        }
      }
      const th = this.tableHist;
      // One read at a time: a refresh and an "older hands" click must not interleave their windows.
      const run = async () => {
        th.loading = true;
        this.changed();
        try {
          await (opts.older ? th.h.older() : th.h.refresh());
          th.error = null;
        } catch (e) {
          th.error = (e as Error).message.split('\n')[0] ?? 'error';
          this.log.rpcError(`table ${tableId} history: ${this.pacer.failure(e) ? 'rate limited, backing off: ' : ''}${th.error}`);
        } finally {
          th.loading = false;
          this.changed();
        }
      };
      th.queue = th.queue.then(run, run);
      return th.queue;
    },
    canCloseWindow: async () => !(await this.windowNeeded({ sittingOut: false })),
    switchMoney: async (real, hash = '') => {
      const mode: MoneyMode = real ? 'real' : 'test';
      if (!this.app || (real && !this.app.real)) return false;
      if (await this.windowNeeded({ sittingOut: true })) return false;
      await kvSet('state', MONEY_MODE_KEY, mode).catch((e: unknown) => this.log.add('warn', `the choice of money is not remembered: ${(e as Error).message}`));
      openMode(mode, hash);
      return true;
    },
    diagnostics: () =>
      buildDiagnostics({
        config: this.cfg,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
        shell: this.desktop ? 'desktop' : 'web',
        proverMode: this.prover?.mode ?? 'not started',
        rpcInUse: this.cfg ? this.enabledRpc() : [],
        owner: this.wallet?.address ?? null,
        session: this.session?.key?.address ?? null,
        walletKind: this.wallet?.kind ?? null,
        openTable: this.openId?.toString() ?? null,
        tables: [...this.engines.values()].map((e) => e.describe()),
        ...(this.chat ? { chat: this.chat.diagnostics() } : {}),
        log: this.log,
      }),
    watchChat: (on) => {
      this.chatWatchers = Math.max(0, this.chatWatchers + (on ? 1 : -1));
      this.chat?.watch(on);
    },
    sendChat: async (text) => {
      const chat = this.chat;
      if (!chat) return;
      try {
        await chat.send(text, this.chatIdentity());
      } catch (e) {
        if (e instanceof ChatTooFastError) {
          this.toast('info', 'chat.tooFast');
          throw e;
        }
        this.fail(e, 'chat');
      }
    },
    dismissToast: (id) => {
      this.state = { ...this.state, toasts: this.state.toasts.filter((t) => t.id !== id) };
      for (const l of this.listeners) l();
    },
    setEmptyTablesAge: (seconds) => {
      const longer = seconds > this.emptyTablesAge;
      this.emptyTablesAge = seconds;
      this.lobbyScanner?.setRecentSeconds(seconds);
      // A longer age needs older logs: read them now rather than at the next refresh.
      if (longer) this.pollers[0]?.poke();
    },
  };
}

/** Official endpoints in config order, then the user's custom ones; keeps the user's order and switches. */
/** eth_chainId of one endpoint, or null when it does not answer within 8 s (CLIENT §5). */
async function probeChainId(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json()) as { result?: unknown };
    return typeof body.result === 'string' ? Number(BigInt(body.result)) : null;
  } catch {
    return null;
  }
}

function mergeRpc(official: RpcEndpoint[], saved: RpcEndpoint[]): RpcEndpoint[] {
  const out: RpcEndpoint[] = [];
  for (const s of saved) if (s.official ? official.some((o) => o.url === s.url) : true) out.push({ ...s, latencyMs: null });
  for (const o of official) if (!out.some((s) => s.url === o.url)) out.push(o);
  return out;
}

