// SPDX-License-Identifier: MIT OR Apache-2.0
// `ClientPort` over scripted scenarios and static data. Commands change local mock state and
// show what the real client would do; nothing is sent anywhere.
import { Action } from '../model/types';
import type { ActCall } from '../betting/betting';
import { lobbyTableFromView } from '../model/lobby';
import type { LobbyTable, RpcEndpoint, TableSnapshot } from '../model/snapshot';
import { HandState, SeatStatus, Street, type Hex, type TableParams, type TableView } from '../model/types';
import type { AppState, ClientPort, Commands, CreatedTable, DevControls, NetworkInfo, SetupState, Toast } from '../port/port';
import { clock } from '../port/clock';
import { openMode } from '../config/moneyMode';
import { ME, MY_SESSION, emptySeat, idleHand, mkAddr, snap, table as mkTable } from './build';
import { HISTORY_MY_SEAT, NO_ACCOUNT, mockAccount, mockDevice, mockHistory, mockLobby, mockNames, mockRpc, mockTableChat, mockTables } from './data';
import { SCENARIOS, scenarioForTable } from './scenarios';

export interface MockOptions {
  /** Start with a connected wallet (true) or on the welcome screen (false). */
  connected?: boolean;
  /** The app as it is on the network with real money (CLIENT §1.1). */
  real?: boolean;
  /** Called when a mock action advances the scenario, to keep the URL in sync. */
  onFrame?: (tableId: bigint, frame: number) => void;
}

/** Invite link in the live format `#/join/<tableId>/<inviteKey>` with a made-up key. */
function inviteLink(tableId: bigint): string {
  const key = mkAddr(`invite-key:${tableId}:${Date.now()}`).slice(2) + mkAddr(`k2:${tableId}`).slice(2, 26);
  const base = typeof location !== 'undefined' ? `${location.origin}${location.pathname}${location.search}` : 'https://example.invalid/';
  return `${base}#/join/${tableId}/0x${key}`;
}

/** What differs between the two networks of the app (networks/plasma-testnet.json, networks/plasma.json). */
const MOCK_TEST = {
  name: 'Plasma Testnet',
  chainId: 9746,
  real: false,
  other: 'Plasma',
  money: { symbol: 'USDC', decimals: 6, token: '0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D', sharesNativeBalance: false },
  faucets: [
    { asset: 'money', name: 'Circle (USDC)', url: 'https://faucet.circle.com' },
    { asset: 'gas', name: 'OpenFaucet (XPL)', url: 'https://openfaucet.org/' },
  ],
  rpcUrl: 'https://testnet-rpc.plasma.to',
} satisfies Partial<NetworkInfo>;
const MOCK_REAL = {
  name: 'Plasma',
  chainId: 9745,
  real: true,
  other: 'Plasma Testnet',
  money: { symbol: 'USDT0', decimals: 6, token: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', sharesNativeBalance: false },
  faucets: [
    { asset: 'money', name: 'Stargate (USDT0)', url: 'https://stargate.finance/bridge' },
    { asset: 'gas', name: 'CoinGecko (XPL)', url: 'https://www.coingecko.com/en/coins/plasma' },
  ],
  rpcUrl: 'https://rpc.plasma.to',
} satisfies Partial<NetworkInfo>;

/** A connected mock account has finished steps 1–6 of the wizard (the proving files are partial). */
const MOCK_SETUP = (connected: boolean): SetupState => ({
  wallet: connected ? 'connected' : 'none',
  lockedAddress: null,
  browserWallets: [{ id: 'mock', name: 'Browser wallet' }],
  walletChainId: connected ? 9746 : null,
  walletChainOk: connected,
  nickname: connected ? 'alice' : null,
  masterReady: connected,
  walletBackup: null,
  masterBackup: null,
  session: connected ? mkAddr('session:me:1') : null,
  sessionGas: connected ? 9n * 10n ** 15n : 0n,
  sessionGasLow: !connected,
  sessionGasTarget: 10n ** 16n,
  grant: connected ? { grantId: `0x${'ab'.repeat(32)}`, maxLock: 10_000n, spent: 2_000n, expiry: 4_102_444_800n, revoked: false } : null,
  defaultBudget: 10_000n,
  ownerGasMin: 10n ** 16n,
});

/** Right after connecting in the wizard: nothing else done yet, wallet on another network. */
const FRESH_SETUP = (kind: 'browser' | 'builtin'): SetupState => ({
  ...MOCK_SETUP(false),
  wallet: 'connected',
  nickname: '',
  walletChainId: kind === 'browser' ? 1 : null,
  walletChainOk: kind === 'builtin',
  walletBackup: kind === 'builtin' ? 'needed' : null,
});

/** Snapshot of a table without a scripted scenario: idle, waiting for players. */
function idleSnapshot(tableId: bigint, table: TableView): TableSnapshot {
  return snap({ tableId, table, hand: { ...idleHand(table.handId), state: HandState.Idle } });
}

export class MockPort implements ClientPort {
  private state: AppState;
  private listeners = new Set<() => void>();
  private cur: { tableId: bigint; frame: number } | null = null;
  private toastId = 0;
  private nextTableId = 42n;
  /** Full views of the tables without a scenario (the lobby keeps only its compact entries). */
  private tables = new Map(mockTables().map((t) => [t.tableId.toString(), t.table]));

  constructor(private readonly opts: MockOptions = {}) {
    const connected = opts.connected !== false;
    this.state = {
      boot: { kind: 'ready' },
      shell: 'web',
      network: {
        ...(opts.real ? MOCK_REAL : MOCK_TEST),
        gas: { symbol: 'XPL', decimals: 18 },
        gasPrice: 10_000_007n,
        gasUsd: 0.047,
        local: false,
        commit: 'mock',
        version: '0.0.0',
        rpcListUrl: 'https://docs.plasma.org/docs/plasma-chain/tools/rpc-providers.md',
        core: '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248',
        bank: '0x3F4e53C97F27bA3C93336eb8F457Eb2746cd4473',
        names: '0xF5bb3474B682779AaaC77c7A083F45a8286134E4',
      },
      setup: MOCK_SETUP(connected),
      prompt: null,
      busy: null,
      proverMode: 'mock (no proofs)',
      myAddresses: [ME, mkAddr('session:me:1')],
      staleInvites: [],
      hiddenTables: [],
      tableWindow: null,
      names: connected ? mockNames([...mockLobby().flatMap((t) => t.seats.map((x) => x.owner)), ...SCENARIOS.flatMap((sc) => sc.frames.slice(0, 1).flatMap((f) => f.build(clock.now()).table.seats.map((x) => x.owner)))]) : {},
      account: connected ? mockAccount() : NO_ACCOUNT,
      lobby: mockLobby(),
      device: mockDevice(),
      rpc: mockRpc(opts.real),
      invites: [40n],
      table: null,
      tableHistory: null,
      stayOnline: false,
      finishing: [],
      chat: mockChat(connected),
      toasts: [],
    };
  }

  getState = (): AppState => this.state;

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private toast(kind: Toast['kind'], key: Toast['key'], vars?: Toast['vars']): void {
    const t: Toast = { id: ++this.toastId, kind, key, ...(vars ? { vars } : {}) };
    this.set({ toasts: [...this.state.toasts.slice(-3), t] });
    if (!clock.frozen) setTimeout(() => this.commands.dismissToast(t.id), 4200);
  }

  private patchTable(f: (s: TableSnapshot) => TableSnapshot): void {
    if (this.state.table) this.set({ table: f(this.state.table) });
  }

  /** CLIENT §4.4: an own table chat line in the open table (mock: no chain). */
  private mockChatLine(text: string | null, reaction: number | null): void {
    this.patchTable((s) => {
      if (s.mySeat === null) return s;
      const at = BigInt(clock.now());
      const line = { id: `mock-${at}-${(s.chat ?? []).length}`, owner: ME, seat: s.mySeat, text, reaction, block: at };
      return { ...s, chat: [...(s.chat ?? []), line] };
    });
  }

  private patchMySeat(f: (seat: TableSnapshot['table']['seats'][number]) => TableSnapshot['table']['seats'][number]): void {
    this.patchTable((s) => {
      if (s.mySeat === null) return s;
      const seats = s.table.seats.map((x, i) => (i === s.mySeat ? f(x) : x));
      return { ...s, table: { ...s.table, seats } };
    });
  }

  private showFrame(tableId: bigint, frame: number): void {
    const sc = scenarioForTable(tableId);
    if (!sc) {
      const t = this.tables.get(tableId.toString());
      this.cur = null;
      this.set({ table: t ? idleSnapshot(tableId, t) : null });
      return;
    }
    const f = Math.max(0, Math.min(sc.frames.length - 1, frame));
    this.cur = { tableId, frame: f };
    const table = withMockChat(sc.frames[f]!.build(clock.now()));
    const me = table.mySeat !== null ? table.hand.players.find((p) => p.seat === table.mySeat) : undefined;
    this.set({ table, stayOnline: !!me && table.hand.state !== HandState.Idle });
  }

  dev: DevControls = {
    scenarios: SCENARIOS.map((s) => ({ id: s.id, title: s.title, tableId: s.tableId, frames: s.frames.map((f) => ({ id: f.id, title: f.title })) })),
    current: () => this.cur,
  };

  private done = async (): Promise<void> => {};

  commands: Commands = {
    connectBrowserWallet: async () => {
      this.set({ account: { ...mockAccount(), wallet: { kind: 'browser', name: 'Browser wallet', owner: ME }, chips: 0n, sessions: [], seats: [] }, setup: FRESH_SETUP('browser') });
      this.toast('success', 'toast.walletConnected');
    },
    createBuiltInWallet: async () => {
      this.set({ account: { ...mockAccount(), wallet: { kind: 'builtin', name: 'Built-in wallet', owner: ME }, gas: 0n, chips: 0n, sessions: [], seats: [] }, setup: FRESH_SETUP('builtin') });
      this.toast('success', 'toast.walletCreated');
    },
    leaveSeatAt: async (tableId) => {
      const a = this.state.account;
      this.set({ account: { ...a, seats: (a.seats ?? []).map((x) => (x.tableId === tableId ? { ...x, leaving: true } : x)) } });
      this.toast('info', 'toast.leaveAfterHand');
    },
    returnSessionGas: async () => {
      const su = this.state.setup;
      this.set({ setup: { ...su, sessionGas: 0n, sessionGasLow: true }, account: { ...this.state.account, gas: this.state.account.gas + su.sessionGas } });
      this.toast('success', 'toast.sessionGasReturned');
    },
    signOut: async () => {
      this.set({ account: NO_ACCOUNT, setup: MOCK_SETUP(false) });
      this.toast('info', 'toast.signedOut');
    },
    checkName: async (name) => (/^(taken|bob|carol)$/.test(name) ? 'taken' : name === this.state.setup.nickname ? 'mine' : 'available'),
    setNickname: async (name) => {
      this.set({ setup: { ...this.state.setup, nickname: name }, names: { ...this.state.names, [ME.toLowerCase()]: name } });
      this.toast('success', 'toast.nameSet', { name });
    },
    clearNickname: async () => {
      const names = { ...this.state.names };
      delete names[ME.toLowerCase()];
      this.set({ setup: { ...this.state.setup, nickname: '' }, names });
      this.toast('info', 'toast.nameCleared');
    },
    switchNetwork: async () => {
      this.set({ setup: { ...this.state.setup, walletChainId: 9746, walletChainOk: true } });
      this.toast('success', 'toast.networkReady', { name: this.state.network.name });
    },
    importKey: async () => {
      this.set({ account: { ...mockAccount(), wallet: { kind: 'builtin', name: 'Built-in wallet', owner: ME } }, setup: MOCK_SETUP(true) });
      this.toast('success', 'toast.walletImported');
    },
    restoreBackup: async () => this.commands.importKey('', ''),
    unlockBuiltInWallet: async () => this.commands.importKey('', ''),
    forgetBuiltInWallet: async () => this.commands.disconnect(),
    disconnect: () => this.set({ account: NO_ACCOUNT, setup: MOCK_SETUP(false) }),
    exportWallet: async () => ({ backup: '{"mock":true}', privateKey: `0x${'0'.repeat(63)}1` as Hex }),
    confirmBackup: async (kind) => this.set({ setup: { ...this.state.setup, ...(kind === 'wallet' ? { walletBackup: 'done' } : { masterBackup: 'done' }) } }),
    backupMaster: async () => '{"mock":true}',
    restoreMaster: async () => this.set({ setup: { ...this.state.setup, masterReady: true, masterBackup: 'done', session: mkAddr('session:me:1') } }),
    unlockMaster: async () => this.set({ setup: { ...this.state.setup, masterReady: true, session: mkAddr('session:me:1') } }),
    signGrant: async (budget) => {
      const su = this.state.setup;
      this.set({ setup: { ...su, grant: { grantId: `0x${'ab'.repeat(32)}`, maxLock: budget ?? su.defaultBudget, spent: 0n, expiry: BigInt(Math.floor(clock.now()) + 86_400), revoked: false } } });
      this.toast('success', 'toast.grantSigned');
    },
    fundSession: async () => {
      const a = this.state.account;
      const su = this.state.setup;
      const add = su.sessionGasTarget > su.sessionGas ? su.sessionGasTarget - su.sessionGas : 0n;
      this.set({
        account: { ...a, gas: a.gas - add, sessions: a.sessions.map((s, i) => (i === 0 ? { ...s, gas: s.gas + add } : s)) },
        setup: { ...su, sessionGas: su.sessionGas + add, sessionGasLow: false },
      });
      this.toast('success', 'toast.sessionFunded');
    },
    deposit: async (chips) => {
      const a = this.state.account;
      this.set({ account: { ...a, money: a.money - chips, chips: a.chips + chips } });
      this.toast('success', 'toast.deposited', { amount: chips });
    },
    withdraw: async (chips, to) => {
      const a = this.state.account;
      this.set({ account: { ...a, chips: a.chips - chips, money: to ? a.money : a.money + chips } });
      if (to) this.toast('success', 'toast.withdrawnTo', { amount: chips, to });
      else this.toast('success', 'toast.withdrawn', { amount: chips });
    },
    devFaucet: this.done,
    runBenchmark: async () => 150,
    openTable: (tableId, frame = 0) => this.showFrame(tableId, frame),
    closeTable: () => {
      this.cur = null;
      this.set({ table: null, tableHistory: null });
    },
    act: async (call: ActCall) => {
      const key = call.action === Action.Fold ? 'toast.sentFold' : call.action === Action.Check ? 'toast.sentCheck' : call.action === Action.Call ? 'toast.sentCall' : 'toast.sentRaise';
      this.toast('info', key, { amount: call.raiseTo });
      const cur = this.cur;
      const sc = cur ? scenarioForTable(cur.tableId) : undefined;
      if (cur && sc?.frames[cur.frame]?.advanceOnAct && cur.frame + 1 < sc.frames.length) {
        this.showFrame(cur.tableId, cur.frame + 1);
        this.opts.onFrame?.(cur.tableId, cur.frame + 1);
      } else {
        this.patchTable((s) => ({ ...s, pending: { label: 'act', since: clock.now() } }));
      }
    },
    joinSeat: async (seat, buyIn) => {
      this.patchTable((s) => {
        const p = s.table.params;
        const seats = s.table.seats.map((x, i) =>
          i === seat ? { ...x, owner: ME, operator: mkAddr('session:me:1'), status: SeatStatus.Ready, stack: buyIn, bond: p.bond, established: false } : x,
        );
        return { ...s, mySeat: seat, table: { ...s.table, seats } };
      });
      this.toast('success', 'toast.joined', { seat: seat + 1 });
    },
    setSitOutNext: async (on) => {
      this.patchMySeat((x) => (x.status === SeatStatus.SittingOut && !on ? x : { ...x, sitOutNext: on }));
    },
    setPostToEnter: async (on) => {
      this.patchMySeat((x) => ({ ...x, postToEnter: on }));
    },
    sitIn: async () => {
      this.patchMySeat((x) => ({ ...x, status: SeatStatus.Ready, sitOutNext: false, established: false, sitOutSince: 0n }));
      this.toast('success', 'toast.sitIn');
    },
    leaveTable: async () => {
      const s = this.state.table;
      if (s && s.hand.state !== HandState.Idle) {
        this.patchMySeat((x) => ({ ...x, leaveRequested: true }));
        this.toast('info', 'toast.leaveAfterHand');
      } else {
        // Not in a hand: the seat is free at once (stack and bond back to the game balance).
        this.patchTable((t) => (t.mySeat === null ? t : { ...t, mySeat: null, table: { ...t.table, seats: t.table.seats.map((x, i) => (i === t.mySeat ? emptySeat() : x)) } }));
        this.toast('info', 'toast.left');
      }
    },
    topUp: async (amount) => {
      this.patchMySeat((x) => ({ ...x, stack: x.stack + amount }));
      this.toast('success', 'toast.toppedUp', { amount });
    },
    topUpBond: async () => {
      const p = this.state.table?.table.params;
      if (p) this.patchMySeat((x) => ({ ...x, bond: p.bond }));
      this.toast('success', 'toast.bondRestored');
    },
    createTable: async (params: TableParams, isPrivate: boolean): Promise<CreatedTable> => {
      const tableId = this.nextTableId++;
      const inviteSigner = isPrivate ? mkAddr(`invite-signer:${tableId}`) : params.inviteSigner;
      // PROTOCOL §4.1: the owner wallet is the host of every table, its session key the host operator.
      const table = mkTable({ ...params, inviteSigner }, [], { host: ME, hostOperator: MY_SESSION, hasHistory: false });
      this.tables.set(tableId.toString(), table);
      // Listed although nobody sits there yet: created on this device (as the live client does).
      const entry = lobbyTableFromView(tableId, table, { state: HandState.Idle, street: Street.Preflop });
      this.set({ lobby: [entry, ...this.state.lobby] });
      return { tableId, invite: isPrivate ? inviteLink(tableId) : null };
    },
    acceptInvite: async (tableId) => {
      if (!this.state.invites.includes(tableId)) this.set({ invites: [...this.state.invites, tableId] });
      this.set({ hiddenTables: this.state.hiddenTables.filter((x) => x !== tableId) });
    },
    inviteLinkFor: async (tableId) => inviteLink(tableId),
    rotateInvite: async (tableId) => {
      this.toast('info', 'toast.inviteRotated');
      return inviteLink(tableId);
    },
    // CLIENT §3 "Closing a private table": the invite is forgotten and the table hidden on this device.
    closePrivateTable: async (tableId) => {
      this.set({ invites: this.state.invites.filter((x) => x !== tableId), hiddenTables: [...this.state.hiddenTables.filter((x) => x !== tableId), tableId] });
      this.toast('success', 'toast.tableClosed');
    },
    hidePrivateTable: async (tableId) => {
      this.set({ invites: this.state.invites.filter((x) => x !== tableId), hiddenTables: [...this.state.hiddenTables.filter((x) => x !== tableId), tableId] });
      this.toast('info', 'toast.tableHidden');
    },
    setTableRules: async (tableId, rules) => {
      const patch = (t: LobbyTable): LobbyTable => (t.tableId === tableId ? { ...t, info: { ...t.info, ...rules } } : t);
      this.set({ lobby: this.state.lobby.map(patch) });
      const full = this.tables.get(tableId.toString());
      if (full) this.tables.set(tableId.toString(), { ...full, params: { ...full.params, ...rules } });
      const open = this.state.table;
      if (open && open.tableId === tableId) this.set({ table: { ...open, table: { ...open.table, params: { ...open.table.params, ...rules } } } });
      this.toast('success', 'toast.rulesChanged');
    },
    sendTableChat: async (text) => this.mockChatLine(text, null),
    sendTableReaction: async (code) => this.mockChatLine(null, code),
    rotateSessionKey: async () => {
      const a = this.state.account;
      const k = Math.max(...a.sessions.map((s) => s.keyNumber)) + 1;
      const address = mkAddr(`session:me:${k}`);
      const prev = a.sessions[0];
      if (!prev) return;
      this.set({ account: { ...a, sessions: [{ ...prev, keyNumber: k, address, gas: 0n }, ...a.sessions.slice(1)] } });
      this.toast('success', 'toast.sessionRotated', { k });
    },
    revokeGrant: async (grantId: Hex) => {
      const a = this.state.account;
      this.set({ account: { ...a, sessions: a.sessions.map((s) => (s.grantId === grantId ? { ...s, revoked: true } : s)) } });
      this.toast('info', 'toast.grantRevoked');
    },
    setRpc: async (list: RpcEndpoint[]) => this.set({ rpc: list }),
    addStartupRpc: async (url: string) => (/^https?:\/\/\S+$/.test(url.trim()) ? 'ok' : 'invalid'),
    // The mock history of the table, with seat owners (the real client reads them at hand start):
    // the viewer's history seat, the others as seated in the open scenario.
    loadTableHistory: async (tableId) => {
      const me = HISTORY_MY_SEAT[String(tableId)];
      const seats = this.state.table?.tableId === tableId ? this.state.table.table.seats : [];
      const ownerOf = (seat: number) => {
        const o = seats[seat]?.owner;
        return o && seats[seat]!.status !== SeatStatus.Empty && o !== ME ? o : mkAddr(`seat:${tableId}:${seat}`);
      };
      const records = mockHistory()
        .filter((r) => r.tableId === tableId && r.outcome !== null)
        .map((r) => ({ ...r, owners: Object.fromEntries(r.roster.map((seat) => [seat, seat === me ? ME : ownerOf(seat)])) }));
      this.set({ tableHistory: { tableId, records, loading: false, complete: true, error: null } });
    },
    canCloseWindow: async () => true,
    // Nothing is stored: `?mock&money=real` in the address is the whole state (main.tsx).
    switchMoney: async (real, hash = '') => {
      if (this.state.stayOnline) return false;
      openMode(real ? 'real' : 'test', hash);
      return true;
    },
    diagnostics: () => '# Trust Poker diagnostics\nmock data (no chain)',
    dismissToast: (id) => this.set({ toasts: this.state.toasts.filter((t) => t.id !== id) }),
    setEmptyTablesAge: () => {},
    watchChat: () => {},
    sendChat: async (text) => {
      const t = text.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (!t) return;
      const at = clock.now() * 1000;
      const line = { id: `mock-${at}`, at, text: t, owner: ME.toLowerCase(), pubkey: 'ab'.repeat(32), mine: true, state: 'sent' as const };
      this.set({ chat: { ...this.state.chat, lines: [...this.state.chat.lines, line] } });
    },
    dismissFinishing: (tableId) => this.set({ finishing: this.state.finishing.filter((r) => r.tableId !== tableId || !r.done) }),
  };
}

/** For tests: every scenario frame as a snapshot. */
export function allFrames(): { scenario: string; frame: string; snapshot: TableSnapshot }[] {
  return SCENARIOS.flatMap((s) => s.frames.map((f) => ({ scenario: s.id, frame: f.id, snapshot: withMockChat(f.build(1_800_000_000)) })));
}

/** A table with chat on shows a few chat lines in review (CLIENT §4.4). */
function withMockChat(s: TableSnapshot): TableSnapshot {
  return s.table.params.chat && !s.chat ? { ...s, chat: mockTableChat(s) } : s;
}

/** A few lobby chat lines for review (CLIENT §4.3): players with names, an unverified sender, our own. */
function mockChat(connected: boolean): AppState['chat'] {
  const owners = [...new Set(mockLobby().flatMap((t) => t.seats.map((x) => x.owner.toLowerCase())))].filter((a) => !/^0x0{40}$/.test(a) && a !== ME.toLowerCase());
  const now = clock.now() * 1000;
  const line = (i: number, ago: number, text: string, owner: string | null, mine = false) => ({ id: `mock-chat-${i}`, at: now - ago * 1000, text, owner, pubkey: `${i}`.padStart(64, 'c'), mine, state: 'sent' as const });
  return {
    enabled: true,
    connected: 4,
    relays: 5,
    lines: [
      line(1, 260, 'Anyone up for heads-up at $0.10?', owners[0] ?? null),
      line(2, 200, 'Table #41 is mine, come in', owners[1] ?? null),
      line(3, 150, 'gm', null),
      line(4, 90, 'Сейчас сяду', owners[2] ?? null),
      ...(connected ? [line(5, 30, 'nh everyone', ME.toLowerCase(), true)] : []),
    ],
  };
}
