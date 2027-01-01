// SPDX-License-Identifier: MIT OR Apache-2.0
// The bot process: one shared RPC client, prover (LocalProver: Σ-protocol and shuffle proofs on
// BLS12-381 in this thread, PROTOCOL §2) and crypto; the bot identities (owner key from
// the env file → master secret → session key k = 0 → SessionGrant for any table → session gas,
// CLIENT §3.2); joins (grant mode, invite signatures for private tables), chip deposits (TokenBank,
// from the owner's dollar tokens, with a permit), gas top-ups of the session keys (the network
// profile's budgets), nicknames; one TableRunner per table with bots; the fill daemon.
import { formatUnits, type Abi, type Address, type Hex, type PrivateKeyAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CardTable,
  SeatStatus,
  buildJoinCall,
  chipsToUnits,
  defaultGrant,
  depositChips,
  faucetsFor,
  ownerGasReserve,
  policyFees,
  registerNetwork,
  sessionGasBudget,
  getCrypto,
  iTrustPokerAbi,
  localOwner,
  masterSecretFrom,
  mySeat,
  pollReceipt,
  sameAddress,
  seatKeyPair,
  sendContractTx,
  sessionKey,
  signGrant,
  signInvite,
  quorumConfirm,
  testDollarAbi,
  type Clients,
  type ConfirmInputs,
  type Crypto,
  type SeatView,
  type SignedGrant,
  type Snapshot,
  type TableParams,
  type TxResult,
  LocalProver,
  PriorityProver,
  ShufflePrecomputer,
} from '@trust-poker/core';
import { walletFor } from '@trust-poker/core';
import { ChainReader, Lobby, type LobbyTable } from './chain';
import { loadOwnerKey, type NetworkConfig } from './config';
import { SEAT_KIND, kindRoom, planFill, type FillConfig } from './fill';
import { inviteSigner, type InviteLink } from './invite';
import type { Log } from './log';
import { nameCandidates, nameRegistryAbi } from './names';
import fs from 'node:fs';
import path from 'node:path';
import { STRATEGY, newStrategy, strategyKind, type Rng, type Strategy, type StrategyName } from './policy/strategy';
import { OpponentBook } from './policy/model';
import type { HandRecord } from './policy/history';
import { broadcastRaw, endpointClients, makeBotClients, RateLimiter } from './rpc';
import { TableRunner } from './table';
import { LOW_FUNDS_RETRY_MS, LOW_FUNDS_WARN_MS, LowFundsError, OnChainRevertError } from './errors';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How often the fill daemon logs its RPC counts. */
const RPC_STATS_EVERY_MS = 30 * 60_000;
/** How often each bot's gas is checked (and its session key refilled while it sits at a table). */
const GAS_CHECK_EVERY_MS = 60_000;
const short = (e: unknown) => ((e as Error)?.message ?? String(e)).split('\n')[0]!.slice(0, 200);
/** A gas-token amount with its symbol ("0.0125 XPL"); `decimals`/`symbol` of the network profile. */
const gasAmount = (wei: bigint, decimals: number, symbol: string, digits = 6): string => `${Number(formatUnits(wei, decimals)).toFixed(digits).replace(/\.?0+$/, '')} ${symbol}`;
/** Chips as dollars (one chip is one cent, TokenBank): 1250n → "$12.50". */
export function dollars(chips: bigint): string {
  const v = chips < 0n ? -chips : chips;
  const sign = chips < 0n ? '-' : '';
  return sign + '$' + String(v / 100n) + '.' + (v % 100n).toString().padStart(2, '0');
}

export interface EngineOptions {
  network: NetworkConfig;
  /** Identities of the bots of this process (`plasma-testnet:PLAYER1`, …). */
  roster: string[];
  /** Strategies of the bots: the roster's n-th bot plays the n-th (cycled). */
  strategies: StrategyName[];
  thinkMs: [number, number];
  pollMs: number;
  lobbyMs: number;
  idleLeaveMs: number;
  handPauseMs: number;
  fill: FillConfig;
  buyInBB: number;
  topUpBelowBB: number;
  /** Stop joining below this much gas (owner + session); default: the profile's budgets at the current fees. */
  minGas?: bigint;
  /** Session gas target and the level that triggers a refill from the owner; default: the profile's budget. */
  sessionGas?: bigint;
  sessionRefillBelow?: bigint;
  /** Grant budget in chips (CLIENT §3.2; bots use a larger one). */
  grantBudget: bigint;
  rps: number;
  names: { registry: Address | null; register: boolean };
  rng: Rng;
  /**
   * The strong strategy's opponent book (habits per owner address, public actions only): loaded at
   * start, saved after hands. None: kept in memory only.
   */
  bookFile?: string;
}

export interface Bot {
  /** Nickname or `bot<n>`; used in logs. */
  label: string;
  /** `plasma-testnet:PLAYER1` (never the key). */
  id: string;
  owner: PrivateKeyAccount;
  master: Uint8Array;
  session: PrivateKeyAccount;
  grant: SignedGrant | null;
  /** Owner + session gas below the minimum at the last check: the bot joins no table and leaves its own. */
  lowGas: boolean;
  lowGasWarnedAt: number;
  /** Last gas check (`checkGas`), and whether one is running. */
  gasCheckedAt: number;
  gasChecking: boolean;
  /** Table this bot sits at or is joining (one table per bot). */
  table: bigint | null;
  joining: bigint | null;
  /** Betting strategy (policy/strategy.ts). */
  strategy: StrategyName;
}

export interface SendMeta {
  table: bigint | null;
  hand: bigint | null;
  provingMs: number;
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export class Engine {
  readonly limiter: RateLimiter;
  readonly clients: Clients;
  readonly reader: ChainReader;
  readonly lobby: Lobby;
  readonly chainId: bigint;
  readonly core: Address;
  readonly rng: Rng;
  /** Opponent habits for the strong strategy (shared by this process's strong bots). */
  readonly book: OpponentBook;
  private readonly strategies = new Map<StrategyName, Strategy>();
  private bookSavedAt = 0;
  readonly bots: Bot[] = [];
  /** Owners of the bots (lowercase): every other seat owner is a human. */
  readonly botOwners = new Set<string>();
  readonly runners = new Map<string, TableRunner>();
  cardTable!: CardTable;
  crypto!: Crypto;
  /** Shuffle rounds prepared ahead of the bots' turns (CLIENT §5a), shared by every table. */
  rounds!: ShufflePrecomputer;
  /**
   * THREAT_MODEL §4.5: with two or more RPC endpoints, the chain data behind every share, release,
   * escrow, recovery, hole re-encryption and opening is confirmed by two endpoints first (core
   * quorumConfirm). A single endpoint (local anvil) is trusted as is.
   */
  confirmInputs: ConfirmInputs | null = null;
  /** Raw transactions go to every endpoint (and are re-broadcast while waiting; core sendContractTx). */
  broadcast: ((raw: Hex) => Promise<Hex>) | null = null;
  stopping = false;
  private locks = new Map<string, Mutex>();
  private joinCooldown = new Map<string, number>();
  /** Gas and fees per bot and hand (status / reports). */
  readonly spent = new Map<string, { txs: number; gas: bigint; feeWei: bigint }>();

  /**
   * The bots' prover jobs, one at a time, obligations before the preparation of the next hand
   * (PROTOCOL §6.10; low priority).
   */
  readonly scheduler: PriorityProver;

  private constructor(
    readonly opts: EngineOptions,
    prover: LocalProver,
    readonly log: Log,
  ) {
    this.scheduler = new PriorityProver(prover);
    const net = opts.network;
    this.limiter = new RateLimiter(opts.rps);
    this.clients = makeBotClients(net.deployment.chainId, net.rpcUrls, { limiter: this.limiter, onEvent: (m) => log.debug(`rpc: ${m}`) });
    this.reader = new ChainReader(this.clients.publicClient, net.deployment.core, net.deployment.bank, net.deployment.startBlock, net.deployment.token);
    this.lobby = new Lobby(this.reader, this.botOwners);
    this.chainId = BigInt(net.deployment.chainId);
    this.core = net.deployment.core;
    this.rng = opts.rng;
    this.book = loadBook(opts.bookFile, log);
    for (const name of new Set(opts.strategies)) this.strategies.set(name, newStrategy(name, this.book));
  }

  /** Checks the chain and deployment, derives the identities (no transaction is sent here). */
  static async create(opts: EngineOptions, prover: LocalProver, log: Log): Promise<Engine> {
    if (!opts.network.local && !opts.network.profile.testnet) throw new Error(`${opts.network.id} is not a test network: the bots play on test networks only`);
    // The profile drives fees, RPC limits and the viem chain definition (core network.ts).
    registerNetwork(opts.network.profile);
    const e = new Engine(opts, prover, log);
    const pub = e.clients.publicClient;
    const chainId = await pub.getChainId();
    if (chainId !== opts.network.deployment.chainId) throw new Error(`RPC chain id ${chainId}, deployment says ${opts.network.deployment.chainId}`);
    const code = await pub.getCode({ address: e.core });
    if (!code || code === '0x') throw new Error(`no code at core ${e.core}`);
    await e.checkVerifiers();
    await e.reader.init();
    const urls = [...new Set(opts.network.rpcUrls)];
    if (urls.length >= 2) {
      const clients = endpointClients(opts.network.deployment.chainId, urls, e.limiter, e.reader.multicall);
      e.confirmInputs = quorumConfirm({ clients, core: e.core, quorum: 2, onDisagree: (i, r) => log.debug(`quorum: endpoint ${i} disagrees: ${r}`) });
      e.broadcast = broadcastRaw(urls, e.limiter);
    }
    e.crypto = await getCrypto();
    e.cardTable = new CardTable(e.crypto);
    e.rounds = new ShufflePrecomputer(e.scheduler);
    for (const [i, id] of opts.roster.entries()) {
      const k = loadOwnerKey(id, opts.network.local ? 'anvil' : opts.network.id);
      const owner = privateKeyToAccount(k.key);
      const master = await masterSecretFrom(localOwner(owner), e.chainId, e.core);
      const sk = sessionKey(master, { chainId: e.chainId, core: e.core, owner: owner.address });
      e.bots.push({ label: `bot${i + 1}`, id, owner, master, session: privateKeyToAccount(sk.privateKey), grant: null, lowGas: false, lowGasWarnedAt: 0, gasCheckedAt: 0, gasChecking: false, table: null, joining: null, strategy: opts.strategies[i % opts.strategies.length]! });
      e.botOwners.add(owner.address.toLowerCase());
    }
    return e;
  }

  get pub() {
    return this.clients.publicClient;
  }

  /** The core names its Σ and shuffle verifiers, and they are the ones of the deployment record when the record names them. */
  private async checkVerifiers(): Promise<void> {
    const read = (functionName: 'sigmaVerifier' | 'shuffleVerifier') => this.pub.readContract({ address: this.core, abi: iTrustPokerAbi, functionName }) as Promise<Address>;
    let sigma: Address;
    let shuffle: Address;
    try {
      [sigma, shuffle] = await Promise.all([read('sigmaVerifier'), read('shuffleVerifier')]);
    } catch (e) {
      throw new Error(`core ${this.core} has no sigmaVerifier() / shuffleVerifier(): not a core these bots play (${short(e)})`);
    }
    const want = this.opts.network.deployment.verifiers;
    if (want && (!sameAddress(sigma, want.sigma) || !sameAddress(shuffle, want.shuffle))) {
      throw new Error(`core verifiers ${sigma} / ${shuffle} differ from the deployment record ${want.sigma} / ${want.shuffle}`);
    }
  }

  // ------------------------------------------------------------------ names

  /** Reads the bots' nicknames; registers a `bot_…` name for owners without one (owner tx). */
  async setupNames(): Promise<void> {
    const reg = this.opts.names.registry;
    if (!reg) return;
    const code = await this.pub.getCode({ address: reg });
    if (!code || code === '0x') {
      this.log.warn(`no NameRegistry at ${reg}: bots stay unnamed`);
      return;
    }
    const names = (await this.pub.readContract({ address: reg, abi: nameRegistryAbi, functionName: 'namesOf', args: [this.bots.map((b) => b.owner.address)] })) as string[];
    const chosen = new Set(names.filter(Boolean));
    for (const [i, b] of this.bots.entries()) {
      if (names[i]) {
        b.label = names[i]!;
        continue;
      }
      if (!this.opts.names.register) continue;
      for (const n of nameCandidates(chosen)) {
        const free = (await this.pub.readContract({ address: reg, abi: nameRegistryAbi, functionName: 'isAvailable', args: [n, b.owner.address] })) as boolean;
        if (!free) continue;
        const before = b.label;
        try {
          if (!(await this.gasOk(b, false))) throw new Error('not enough gas');
          b.label = n; // the transaction is recorded under the new name
          await this.sendTo(b, 'owner', reg, nameRegistryAbi as unknown as Abi, 'setName', [n], { table: null, hand: null, provingMs: 0 });
          chosen.add(n);
          this.log.event(n, `registered the nickname (owner ${b.owner.address})`);
        } catch (e) {
          b.label = before;
          this.log.warn(`${b.label}: setName(${n}) failed: ${short(e)}`);
        }
        break;
      }
    }
  }

  // ------------------------------------------------------------------ transactions

  private lock(a: Address): Mutex {
    let m = this.locks.get(a.toLowerCase());
    if (!m) {
      m = new Mutex();
      this.locks.set(a.toLowerCase(), m);
    }
    return m;
  }

  private record(b: Bot, fn: string, r: TxResult, feeWei: bigint | null, meta: SendMeta, sendMs: number): void {
    const k = `${b.label}/${meta.table ?? '-'}/${meta.hand ?? '-'}`;
    const o = this.spent.get(k) ?? { txs: 0, gas: 0n, feeWei: 0n };
    o.txs++;
    o.gas += r.gasUsed;
    o.feeWei += feeWei ?? 0n;
    this.spent.set(k, o);
    this.log.tx({
      bot: b.label,
      table: meta.table?.toString() ?? null,
      hand: meta.hand?.toString() ?? null,
      fn,
      hash: r.hash,
      block: r.blockNumber.toString(),
      gasUsed: r.gasUsed.toString(),
      feeWei: feeWei?.toString() ?? null,
      provingMs: meta.provingMs,
      sendMs,
    });
  }

  /** A contract call signed by the bot's owner or session key (simulated first; one tx per account at a time). */
  async sendTo(b: Bot, as: 'owner' | 'session', address: Address, abi: Abi, functionName: string, args: readonly unknown[], meta: SendMeta): Promise<TxResult> {
    const account = as === 'owner' ? b.owner : b.session;
    // A transaction being sent holds its account's nonce: its requests go first (rpc.ts lanes),
    // whatever started it, so a prepared next hand never keeps the bot's turn waiting.
    return this.lock(account.address).run(() =>
      this.limiter.withPriority('high', async () => {
        const t0 = performance.now();
        const r = await sendContractTx(
          this.pub,
          walletFor(this.clients, account),
          { address, abi, functionName, args } as never,
          this.broadcast ? { broadcast: this.broadcast } : {},
        );
        const sendMs = Math.round(performance.now() - t0);
        if (r.status !== 'success') throw new OnChainRevertError(functionName, r.hash);
        this.record(b, functionName, r, r.effectiveGasPrice === undefined ? null : r.gasUsed * r.effectiveGasPrice, meta, sendMs);
        return r;
      }),
    );
  }

  /** A core call by the bot's owner or session key. */
  send(b: Bot, as: 'owner' | 'session', functionName: string, args: readonly unknown[], meta: SendMeta): Promise<TxResult> {
    return this.sendTo(b, as, this.core, iTrustPokerAbi as unknown as Abi, functionName, args, meta);
  }

  /** A game call by the seat's operator (the session key, or the owner for a direct-mode seat). */
  sendGame(b: Bot, snap: Snapshot, functionName: string, args: readonly unknown[], meta: SendMeta): Promise<TxResult> {
    const s = mySeat(snap.table, b.owner.address);
    const op = s === null ? null : snap.table.seats[s]!.operator;
    if (op && !sameAddress(op, b.session.address) && !sameAddress(op, b.owner.address)) {
      throw new Error(`seat operator ${op} is neither the session key nor the owner`);
    }
    return this.send(b, op && sameAddress(op, b.owner.address) ? 'owner' : 'session', functionName, args, meta);
  }

  /** Gas-token transfer from the owner (gas for the session key), with the profile's fee policy. */
  async transfer(b: Bot, from: PrivateKeyAccount, to: Address, value: bigint, what: string): Promise<void> {
    await this.lock(from.address).run(async () => {
      const block = await this.pub.getBlock({ blockTag: 'latest' });
      const fees = policyFees(this.pub.chain.id, block.baseFeePerGas) ?? (await this.pub.estimateFeesPerGas());
      const nonce = await this.pub.getTransactionCount({ address: from.address, blockTag: 'pending' });
      const raw = await from.signTransaction({
        type: 'eip1559',
        chainId: this.pub.chain.id,
        nonce,
        gas: 21_000n,
        to,
        value,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
      const hash = await this.pub.sendRawTransaction({ serializedTransaction: raw });
      const rc = await pollReceipt(this.pub, hash);
      if (rc.status !== 'success') throw new Error(`${what}: transfer reverted`);
      this.record(b, what, { hash, status: rc.status, gasUsed: rc.gasUsed, blockNumber: rc.blockNumber }, rc.gasUsed * rc.effectiveGasPrice, { table: null, hand: null, provingMs: 0 }, 0);
    });
  }

  // ------------------------------------------------------------------ funds

  /** A gas-token amount of this network for logs ("0.0125 XPL"). */
  gas(wei: bigint): string {
    const n = this.opts.network.profile.nativeCurrency;
    return gasAmount(wei, n.decimals, n.symbol);
  }

  /** Where a person gets more of `asset` for the bots (the profile's faucets), for messages. */
  private faucetHint(asset: 'gas' | 'money'): string {
    const f = faucetsFor(this.opts.network.profile, asset);
    return f.length ? `faucet: ${f.map((x) => x.url).join(', ')}` : 'no faucet listed';
  }

  /**
   * Gas budgets at the current fees (chain/network.ts): the session key's threshold and target,
   * and what the owner keeps; CLI overrides win.
   */
  async gasBudgets(): Promise<{ sessionMin: bigint; sessionTarget: bigint; ownerReserve: bigint; minTotal: bigint }> {
    const p = this.opts.network.profile;
    const fees = policyFees(this.pub.chain.id, (await this.pub.getBlock({ blockTag: 'latest' })).baseFeePerGas);
    const maxFee = fees?.maxFeePerGas ?? 0n;
    const b = sessionGasBudget(p, maxFee);
    const sessionTarget = this.opts.sessionGas ?? b.target;
    const sessionMin = this.opts.sessionRefillBelow ?? b.min;
    // The owner keeps enough for its own transactions (a deposit, a join) at the current fees.
    const ownerReserve = ownerGasReserve(p, maxFee) - b.target;
    return { sessionMin, sessionTarget, ownerReserve: ownerReserve > 0n ? ownerReserve : 0n, minTotal: this.opts.minGas ?? sessionMin + (ownerReserve > 0n ? ownerReserve : 0n) };
  }

  /**
   * Session gas: refills the session key from the owner when it is low. False (and a warning at
   * most every 10 minutes) when owner + session hold less than the minimum: the bot stops joining.
   */
  async gasOk(b: Bot, refill = true): Promise<boolean> {
    const [own, ses] = await Promise.all([this.reader.native(b.owner.address), this.reader.native(b.session.address)]);
    const g = await this.gasBudgets();
    if (refill && ses < g.sessionMin) {
      const want = g.sessionTarget - ses;
      const can = own - g.ownerReserve;
      const value = want < can ? want : can;
      // Not worth a transaction below a tenth of the threshold.
      if (value > g.sessionMin / 10n && value > 0n) {
        await this.transfer(b, b.owner, b.session.address, value, 'gas to the session key');
        this.log.event(b.label, `session gas +${this.gas(value)} (session ${this.gas(ses + value)}, owner ${this.gas(own - value)})`);
      }
    }
    const total = own + ses;
    b.lowGas = total < g.minTotal;
    if (b.lowGas && Date.now() - b.lowGasWarnedAt > 600_000) {
      b.lowGasWarnedAt = Date.now();
      this.log.warn(`${b.label}: only ${this.gas(total)} of gas (owner ${b.owner.address} ${this.gas(own)}, session ${this.gas(ses)}); not joining tables until it gets more (${this.faucetHint('gas')})`);
    }
    return !b.lowGas;
  }

  /**
   * `gasOk` at most once a minute per bot, on the low RPC lane; a seated bot's session key is
   * refilled. The fill loop checks every bot, a table runner its seated bots (so `join` without the
   * fill loop checks too); a seated bot found low on gas leaves after its hand (table.ts
   * `leaveReason`) while it still holds the gas to finish it.
   */
  async checkGas(b: Bot): Promise<void> {
    if (b.gasChecking || Date.now() - b.gasCheckedAt < GAS_CHECK_EVERY_MS) return;
    b.gasChecking = true;
    try {
      await this.limiter.withPriority('low', () => this.gasOk(b, b.table !== null));
    } catch (e) {
      this.log.warn(`${b.label} gas check: ${short(e)}`);
    } finally {
      b.gasCheckedAt = Date.now();
      b.gasChecking = false;
    }
  }

  /**
   * Free chips of the owner ≥ `need`: if not, the owner deposits the missing chips (TokenBank,
   * 0.01 of the dollar token each; a permit signature and depositWithPermit, else approve +
   * deposit), provided it holds the dollar tokens; otherwise an error names the owner and the
   * missing dollars (bots are funded from a faucet by a person).
   */
  async chipsFor(b: Bot, need: bigint): Promise<void> {
    const have = await this.reader.chips(b.owner.address);
    if (have >= need) return;
    const missing = need - have;
    const money = this.opts.network.profile.money;
    const value = chipsToUnits(missing, money.decimals);
    let own = await this.reader.money(b.owner.address);
    if (own < value && this.opts.network.local) {
      // The local anvil's dollar is a TestDollar: anyone may mint it.
      await this.sendTo(b, 'owner', money.token, testDollarAbi as unknown as Abi, 'mint', [b.owner.address, value - own], { table: null, hand: null, provingMs: 0 });
      own = await this.reader.money(b.owner.address);
    }
    if (own < value) {
      // Kept under 200 characters (the fill loop's log line cuts there).
      throw new LowFundsError(`owner ${b.owner.address} has ${formatUnits(own, money.decimals)} ${money.symbol}, needs ${dollars(missing)} more for chips (${this.faucetHint('money')})`);
    }
    await this.lock(b.owner.address).run(async () => {
      const t0 = performance.now();
      const r = await depositChips({ publicClient: this.pub, wallet: walletFor(this.clients, b.owner), bank: this.opts.network.deployment.bank, money, chips: missing, opts: this.broadcast ? { broadcast: this.broadcast } : {} });
      const meta = { table: null, hand: null, provingMs: 0 };
      if (r.approve) this.record(b, 'approve', r.approve, null, meta, 0);
      this.record(b, r.usedPermit ? 'depositWithPermit' : 'deposit', r.deposit, null, meta, Math.round(performance.now() - t0));
      if (r.deposit.status !== 'success') throw new Error(`deposit reverted on chain (${r.deposit.hash})`);
    });
    this.log.event(b.label, `deposited ${dollars(missing)} (had ${dollars(have)}, need ${dollars(need)})`);
  }

  /** The bot's grant (any table, 24 h); a new one is signed (no transaction) when it nears expiry or its budget. */
  async grantFor(b: Bot, lock: bigint): Promise<SignedGrant> {
    const now = (await this.pub.getBlock({ blockTag: 'latest' })).timestamp;
    let g = b.grant;
    if (g) {
      const spent = (await this.pub.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'grantSpent', args: [g.grantId] })) as bigint;
      if (g.grant.expiry < now + 3600n || spent + lock > g.grant.maxLock) g = null;
    }
    if (!g) {
      const grant = defaultGrant({ owner: b.owner.address, session: b.session.address, now, maxLock: this.opts.grantBudget });
      g = await signGrant(localOwner(b.owner), this.chainId, this.core, grant);
      b.grant = g;
      this.log.debug(`${b.label}: new session grant ${g.grantId.slice(0, 10)}… budget ${grant.maxLock}`);
    }
    return g;
  }

  buyInFor(p: TableParams): bigint {
    const want = BigInt(this.opts.buyInBB) * p.bigBlind;
    return want < p.minBuyIn ? p.minBuyIn : want > p.maxBuyIn ? p.maxBuyIn : want;
  }

  /** topUp / topUpBond: by the session within the seat's grant, else by the owner (no budget check, §4.5). */
  async lockMore(b: Bot, runner: TableRunner, seat: SeatView, fn: 'topUp' | 'topUpBond', args: readonly unknown[], amount: bigint): Promise<void> {
    await this.chipsFor(b, amount);
    let as: 'owner' | 'session' = 'owner';
    const g = b.grant;
    if (sameAddress(seat.operator, b.session.address) && g && g.grantId === seat.grantId) {
      const now = (await this.pub.getBlock({ blockTag: 'latest' })).timestamp;
      const spent = (await this.pub.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'grantSpent', args: [g.grantId] })) as bigint;
      if (g.grant.expiry > now + 60n && spent + amount <= g.grant.maxLock) as = 'session';
    }
    const r = await this.send(b, as, fn, args, { table: runner.tableId, hand: null, provingMs: 0 });
    runner.noteBlock(r.blockNumber);
  }

  // ------------------------------------------------------------------ tables

  runnerFor(tableId: bigint): TableRunner {
    let r = this.runners.get(tableId.toString());
    if (!r) {
      r = new TableRunner(tableId, this);
      this.runners.set(tableId.toString(), r);
      void r.start();
    }
    return r;
  }

  runnerDone(r: TableRunner): void {
    if (this.runners.get(r.tableId.toString()) === r) this.runners.delete(r.tableId.toString());
  }

  isJoining(b: Bot, tableId: bigint): boolean {
    return b.joining === tableId;
  }

  detach(b: Bot, tableId: bigint): void {
    if (b.table === tableId) b.table = null;
    this.joinCooldown.set(`${b.owner.address}/${tableId}`, Date.now() + 30_000);
  }

  /**
   * Joins `tableId` (grant mode: the session key sends join with the owner's SessionGrant; funds
   * lock from the owner). `seat` defaults to the first empty one; `buyIn` to buyInBB × BB within
   * the table limits. Private tables need the invite link's key.
   */
  async join(b: Bot, tableId: bigint, o: { seat?: number; buyIn?: bigint; invite?: InviteLink } = {}): Promise<number> {
    if (b.table !== null && b.table !== tableId) throw new Error(`${b.label} already sits at table ${b.table}`);
    b.joining = tableId;
    b.table = tableId;
    const runner = this.runnerFor(tableId);
    runner.bots.add(b);
    try {
      const snap = await this.reader.snapshot(tableId);
      const p = snap.table.params;
      if (p.maxSeats === 0) throw new Error(`table ${tableId} does not exist`);
      if (mySeat(snap.table, b.owner.address) !== null) return mySeat(snap.table, b.owner.address)!;
      const seat = o.seat ?? snap.table.seats.findIndex((s, i) => i < p.maxSeats && s.status === SeatStatus.Empty);
      if (seat < 0 || seat >= p.maxSeats || snap.table.seats[seat]!.status !== SeatStatus.Empty) throw new Error(`table ${tableId}: seat ${seat < 0 ? '(none free)' : seat} is not free`);
      const buyIn = o.buyIn ?? this.buyInFor(p);
      if (buyIn < p.minBuyIn || buyIn > p.maxBuyIn) throw new Error(`buy-in ${buyIn} outside ${p.minBuyIn}..${p.maxBuyIn}`);
      let inviteSig: Hex = '0x';
      if (!/^0x0{40}$/i.test(snap.table.inviteSigner)) {
        if (!o.invite || o.invite.tableId !== tableId) throw new Error(`table ${tableId} is private: an invite link is needed`);
        if (!sameAddress(inviteSigner(o.invite.key), snap.table.inviteSigner)) throw new Error(`the invite link of table ${tableId} no longer works (the host replaced it)`);
        inviteSig = await signInvite(o.invite.key, this.chainId, this.core, tableId, b.owner.address);
      }
      // PROTOCOL §4.2: the bot declares its kind; the core refuses it once the table's limit for
      // that kind is reached, so say why before spending gas.
      const kind = strategyKind(b.strategy);
      if (kindRoom(snap.table, kind) === 0) throw new Error(`table ${tableId} admits no more ${kind} bots (limits: ${p.maxMediumBots} medium, ${p.maxStrongBots} strong)`);
      if (!(await this.gasOk(b))) throw new Error('not enough gas');
      const lock = buyIn + p.bond;
      await this.chipsFor(b, lock);
      const grant = await this.grantFor(b, lock);
      // PROTOCOL §4.2, §11: the seat key receives the other players' escrow shares (§6.13).
      const seatKey = seatKeyPair(this.crypto, b.master, { chainId: this.chainId, core: this.core, tableId, seat, owner: b.owner.address });
      const t0 = performance.now();
      const call = await buildJoinCall(
        { crypto: this.crypto, prover: this.scheduler },
        {
          tableId,
          seat,
          buyIn,
          botKind: SEAT_KIND[kind],
          seatKey,
          table: { chainId: this.chainId, core: this.core, owner: b.owner.address },
          inviteSig,
          grant: { grant: grant.grant, signature: grant.signature },
        },
      );
      const r = await this.send(b, 'session', call.functionName, call.args, { table: tableId, hand: null, provingMs: Math.round(performance.now() - t0) });
      runner.noteBlock(r.blockNumber);
      this.log.event(b.label, `joined seat ${seat} as a ${kind} bot with ${buyIn} (+ bond ${p.bond})${inviteSig !== '0x' ? ' by invite' : ''}`, { table: tableId });
      return seat;
    } catch (e) {
      runner.bots.delete(b);
      b.table = null;
      // A bot without the dollars for its chips tries again in 10 minutes (the owner funds it by hand).
      this.joinCooldown.set(`${b.owner.address}/${tableId}`, Date.now() + (e instanceof LowFundsError ? LOW_FUNDS_RETRY_MS : 120_000));
      throw e;
    } finally {
      b.joining = null;
    }
  }

  /** Attaches runners to every table where a bot of this roster already sits (restart, `leave`). */
  async discover(tables?: readonly LobbyTable[]): Promise<number> {
    const list = tables ?? (await this.lobby.scan());
    let n = 0;
    for (const t of list) {
      for (const b of this.bots) {
        if (mySeat(t.table, b.owner.address) === null || b.table === t.tableId) continue;
        if (b.table !== null) {
          this.log.warn(`${b.label} also sits at table ${t.tableId}; playing it as well`);
        }
        b.table ??= t.tableId;
        this.runnerFor(t.tableId).bots.add(b);
        this.log.event(b.label, 'resuming seat', { table: t.tableId });
        n++;
      }
    }
    return n;
  }

  /** Asks every bot to leave every table and waits until all seats are empty (hands finish first). */
  async leaveAll(maxMs = 20 * 60_000): Promise<boolean> {
    this.stopping = true;
    const end = Date.now() + maxMs;
    while (this.runners.size && Date.now() < end) {
      for (const r of this.runners.values()) for (const b of r.bots) r.leaving.add(b);
      await sleep(1000);
    }
    return this.runners.size === 0;
  }

  // ------------------------------------------------------------------ fill daemon

  async fillLoop(): Promise<void> {
    // The lobby, gas checks and joins wait behind the running hands' requests (rpc.ts lanes).
    return this.limiter.withPriority('low', () => this.fillLoopInner());
  }

  private async fillLoopInner(): Promise<void> {
    let statsAt = Date.now() + RPC_STATS_EVERY_MS;
    const fundsWarnedAt = new Map<string, number>();
    while (!this.stopping) {
      if (Date.now() > statsAt) {
        // Whether the budget meets the endpoints' limits: rateLimited and failovers should stay 0.
        statsAt = Date.now() + RPC_STATS_EVERY_MS;
        this.log.info(`rpc: ${JSON.stringify(this.limiter.stats)}`);
      }
      try {
        const tables = await this.lobby.scan();
        for (const b of this.bots) await this.checkGas(b);
        const now = Date.now();
        const free = this.bots.filter((b) => b.table === null && !b.lowGas);
        const cooldown = new Set([...this.joinCooldown].filter(([, t]) => t > now).map(([k]) => k));
        const joins = planFill(
          tables.map((t) => ({ tableId: t.tableId, table: t.table })),
          free.map((b) => b.owner.address),
          this.botOwners,
          this.opts.fill,
          (owner, tableId) => cooldown.has(`${owner}/${tableId}`),
          new Map([...this.runners.values()].map((r) => [r.tableId.toString(), [...r.bots].filter((b) => b.joining !== null).map((b) => strategyKind(b.strategy))])),
          (owner) => strategyKind(this.bots.find((x) => sameAddress(x.owner.address, owner))!.strategy),
        );
        for (const j of joins) {
          if (this.stopping) break;
          const b = this.bots.find((x) => sameAddress(x.owner.address, j.owner))!;
          try {
            await this.join(b, j.tableId, { seat: j.seat });
          } catch (e) {
            // Missing dollars: said once per half hour per bot, not at every retry.
            if (e instanceof LowFundsError) {
              if (now - (fundsWarnedAt.get(b.label) ?? 0) < LOW_FUNDS_WARN_MS) continue;
              fundsWarnedAt.set(b.label, now);
            }
            this.log.warn(`${b.label} t#${j.tableId} join failed: ${short(e)}`);
          }
        }
      } catch (e) {
        this.log.warn(`lobby: ${short(e)}`);
      }
      for (let w = 0; w < this.opts.lobbyMs && !this.stopping; w += 250) await sleep(250);
    }
  }

  /** The strategy instance a bot plays. */
  strategyOf(b: Bot): Strategy {
    return this.strategies.get(b.strategy) ?? STRATEGY[b.strategy];
  }

  /** Some bot here plays a strategy that reads the hand's history (strong). */
  get needsHistory(): boolean {
    return [...this.strategies.values()].some((x) => x.observe);
  }

  /** A finished hand for the learning strategies; the book is saved at most every 30 s. */
  observeHand(r: HandRecord): void {
    for (const x of this.strategies.values()) x.observe?.(r);
    if (this.opts.bookFile && Date.now() - this.bookSavedAt > 30_000) this.saveBook();
  }

  saveBook(): void {
    const file = this.opts.bookFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.book.toJSON()));
      fs.renameSync(`${file}.tmp`, file);
      this.bookSavedAt = Date.now();
    } catch (e) {
      this.log.warn(`opponent book not saved: ${(e as Error).message}`);
    }
  }

  /** Waits until all runners are done. */
  async idle(): Promise<void> {
    while (this.runners.size) await sleep(500);
  }

  /** Per bot: transactions, gas and fees so far, and the hands it sent transactions in. */
  spentSummary(): Record<string, { txs: number; hands: number; gas: string; fee: string }> {
    const out: Record<string, { txs: number; hands: number; gas: bigint; fee: bigint }> = {};
    for (const [k, v] of this.spent) {
      const [bot, , hand] = k.split('/');
      const o = (out[bot!] ??= { txs: 0, hands: 0, gas: 0n, fee: 0n });
      o.txs += v.txs;
      o.gas += v.gas;
      o.fee += v.feeWei;
      if (hand !== '-') o.hands++;
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { txs: v.txs, hands: v.hands, gas: v.gas.toString(), fee: this.gas(v.fee) }]));
  }
}

function loadBook(file: string | undefined, log: Log): OpponentBook {
  if (!file || !fs.existsSync(file)) return new OpponentBook();
  try {
    const b = OpponentBook.fromJSON(JSON.parse(fs.readFileSync(file, 'utf8')));
    log.info(`opponent book: ${b.size} players from ${file}`);
    return b;
  } catch (e) {
    log.warn(`opponent book ${file} unreadable, starting empty: ${(e as Error).message}`);
    return new OpponentBook();
  }
}
