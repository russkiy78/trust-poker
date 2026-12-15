// SPDX-License-Identifier: MIT OR Apache-2.0
// The e2e Driver for a public testnet: players from private keys held in the process
// environment (never logged), the RPC list with failover and the profile's retry codes
// (makeClients), paged eth_getLogs (ChainSource), real deadlines instead of anvil time travel, and
// a record of every transaction (gas, fee in the gas token, proving time, inclusion latency). Same
// planner/executor/protocol code as the UI and the anvil e2e tests.
import { erc20Abi, formatUnits, type Address, type Hex, type PrivateKeyAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Identity } from '../chain/accounts';
import { policyFees } from '../chain/network';
import { walletFor } from '../chain/clients';
import type { DeploymentFile } from '../chain/deployment';
import type { Snapshot } from '../chain/source';
import { sendContractTx, TxRevertedError, type TxResult } from '../chain/tx';
import { Action, HandState, Street, enumName } from '../chain/types';
import { DEFAULT_SWITCHES, type Switches } from '../automation/planner';
import type { Crypto } from '../protocol/crypto';
import { deriveMasterSecret } from '../protocol/keys';
import { Driver, type BetPolicy, type DecodedEvent, type DriverPlayer } from '../e2e/driver';
import type { LocalProver } from '../prover/local';
import type { RpcMeter } from './rpc-meter';

export interface TxRecord {
  section: string;
  step: string;
  player: string;
  from: Address;
  fn: string;
  hash: Hex;
  block: string;
  gasUsed: string;
  effectiveGasPriceGwei: number;
  /** Fee in the gas token (decimal string; the symbol is the network's nativeCurrency). */
  fee: string;
  /** Prover jobs made for this transaction (shuffle, share batches, a new deck's steps; ms). */
  proofs: { job: string; ms: number }[];
  provingMs: number;
  /** sendContractTx from simulate to receipt (simulate, estimate, fees, nonce, broadcast, wait). */
  sendMs: number;
  /** eth_sendRawTransaction accepted → first receipt seen (500 ms polling). */
  inclusionMs: number | null;
  at: string;
}

export interface FailedTx {
  section: string;
  step: string;
  player: string;
  fn: string;
  error: string;
  at: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gwei = (w: bigint) => Number(w) / 1e9;

export class LiveDriver extends Driver {
  readonly txs: TxRecord[] = [];
  readonly failed: FailedTx[] = [];
  /** Snapshot reads that came from a node behind our last receipt, and read errors retried. */
  readonly lag = { staleSnapshots: 0, snapshotErrors: [] as string[] };
  /** Deadline waits and timeouts (none expected in a clean run). */
  readonly deadlineWaits: { state: string; waitedMs: number }[] = [];
  section = 'setup';
  /** Simulation reverts retried by send() (see there). */
  simulationRetries = 0;
  /** Event reads that missed the logs of our last transaction (backend behind) and were retried. */
  staleEventReads = 0;
  private proofCursor = 0;
  private minBlock = 0n;
  /** Block of our last transaction that emitted core events. */
  private lastCoreLogBlock = 0n;
  private lastSnap: Snapshot | null = null;

  constructor(
    deployment: DeploymentFile & { core: Address; bank: Address },
    rpcUrls: readonly string[],
    crypto: Crypto,
    readonly localProver: LocalProver,
    readonly meter: RpcMeter,
  ) {
    // makeClients takes a string or a list; the deployment type names one URL.
    super({ ...deployment, rpcUrl: rpcUrls as unknown as string }, crypto, localProver);
  }

  /** A player whose owner key comes from the environment; `sessionKey` makes it sign as the session. */
  async livePlayer(label: string, ownerKey: Hex, switches: Partial<Switches> = {}, sessionKey?: Hex): Promise<DriverPlayer> {
    const owner = privateKeyToAccount(ownerKey);
    const signer = sessionKey ? privateKeyToAccount(sessionKey) : owner;
    const id: Identity = { index: 0, label, owner, signer, mode: sessionKey ? 'session' : 'direct' };
    const master = await deriveMasterSecret(owner, this.chainId, this.core);
    return {
      label: sessionKey ? `${label} (session)` : label,
      id,
      master,
      wallet: walletFor(this.clients, signer),
      ownerWallet: walletFor(this.clients, owner),
      switches: { ...DEFAULT_SWITCHES, autoSettle: false, ...switches },
    };
  }

  /** Snapshot at or after the block of our last receipt (load-balanced RPC nodes may lag). */
  override async snapshot(tableId: bigint): Promise<Snapshot> {
    for (let i = 0; ; i++) {
      try {
        const s = await super.snapshot(tableId);
        if (s.blockNumber >= this.minBlock) {
          this.lastSnap = s;
          return s;
        }
        this.lag.staleSnapshots++;
      } catch (e) {
        if (i >= 10) throw e;
        this.lag.snapshotErrors.push(`${new Date().toISOString()} ${(e as Error).message.split('\n')[0]?.slice(0, 160)}`);
      }
      await sleep(Math.min(250 * (i + 1), 2000));
    }
  }

  /**
   * Events from `fromBlock`, complete at least up to our last transaction. The load-balanced RPC
   * may answer eth_getLogs from a backend a few blocks behind the head we asked for, and then
   * return the older logs only, without an error: retry until the logs of our last core
   * transaction are in.
   */
  override async events(tableId: bigint, fromBlock: bigint): Promise<DecodedEvent[]> {
    for (let i = 0; ; i++) {
      const evs = await super.events(tableId, fromBlock);
      if (this.lastCoreLogBlock < fromBlock || evs.some((e) => e.block >= this.lastCoreLogBlock) || i >= 20) return evs;
      this.staleEventReads++;
      await sleep(500);
    }
  }

  private stepName(fn: string, args: readonly unknown[]): string {
    const h = this.lastSnap?.hand;
    const street = h ? enumName(Street, h.street).toLowerCase() : '?';
    const phase = h && h.sharePhase ? ` phase ${h.sharePhase === 1 ? 'A' : 'B'}` : '';
    switch (fn) {
      case 'submitKey':
        return 'keys (KeyGen)';
      case 'submitShuffle':
        return `shuffle round ${h?.shuffleRound ?? '?'} (mid)`;
      case 'submitShuffleLast':
        return `shuffle round ${h?.shuffleRound ?? '?'} (last)`;
      case 'submitShares':
        if (!h) return 'shares';
        if (h.state === HandState.DealHole) return 'deal (hole shares)';
        if (h.state === HandState.Reveal) return `reveal ${street}${phase}`;
        if (h.state === HandState.Runout) return `runout step ${h.runoutStep}${phase}`;
        if (h.state === HandState.Showdown) return `showdown (hole reveal)${phase}`;
        return `shares in ${enumName(HandState, h.state)}`;
      case 'act': {
        const a = enumName(Action, Number(args[1]));
        const release = Array.isArray(args[3]) && args[3].length ? ' + release' : '';
        return `bet ${street} ${a}${release}`;
      }
      default:
        return fn;
    }
  }

  override async send(
    p: DriverPlayer,
    functionName: string,
    args: readonly unknown[],
    address: Address = this.core,
    as: 'signer' | 'owner' = 'signer',
  ): Promise<TxResult> {
    const proofs = this.localProver.history.slice(this.proofCursor);
    this.proofCursor = this.localProver.history.length;
    const step = this.stepName(functionName, args);
    const from = (as === 'owner' ? p.ownerWallet : p.wallet).account.address;
    const t0 = performance.now();
    let r: TxResult | undefined;
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await super.send(p, functionName, args, address, as);
      } catch (e) {
        const error = e instanceof TxRevertedError ? `reverted in simulation: ${e.message}` : (e as Error).message.split('\n')[0] ?? String(e);
        this.failed.push({ section: this.section, step, player: p.label, fn: functionName, error, at: new Date().toISOString() });
        // A simulation against a node that has not seen our last block yet can revert spuriously
        // (no gas is spent): retry twice after a pause, then give up with the same error.
        if (!(e instanceof TxRevertedError) || attempt >= 2) throw e;
        this.simulationRetries++;
        await sleep(1500);
      }
    }
    const sendMs = Math.round(performance.now() - t0);
    const receipt = await this.clients.publicClient.getTransactionReceipt({ hash: r.hash });
    this.minBlock = r.blockNumber > this.minBlock ? r.blockNumber : this.minBlock;
    if (receipt.logs.some((l) => l.address.toLowerCase() === this.core.toLowerCase())) this.lastCoreLogBlock = r.blockNumber;
    this.record({
      step,
      player: p.label,
      from,
      fn: functionName,
      hash: r.hash,
      block: r.blockNumber,
      gasUsed: receipt.gasUsed,
      price: receipt.effectiveGasPrice,
      proofs: proofs.map((x) => ({ job: x.job, ms: Math.round(x.totalMs) })),
      sendMs,
    });
    return r;
  }

  private record(x: {
    step: string;
    player: string;
    from: Address;
    fn: string;
    hash: Hex;
    block: bigint;
    gasUsed: bigint;
    price: bigint;
    proofs: TxRecord['proofs'];
    sendMs: number;
  }): TxRecord {
    const rec: TxRecord = {
      section: this.section,
      step: x.step,
      player: x.player,
      from: x.from,
      fn: x.fn,
      hash: x.hash,
      block: x.block.toString(),
      gasUsed: x.gasUsed.toString(),
      effectiveGasPriceGwei: gwei(x.price),
      fee: formatUnits(x.gasUsed * x.price, this.network.nativeCurrency.decimals),
      proofs: x.proofs,
      provingMs: x.proofs.reduce((a, b) => a + b.ms, 0),
      sendMs: x.sendMs,
      inclusionMs: this.meter.inclusionMs(x.hash),
      at: new Date().toISOString(),
    };
    this.txs.push(rec);
    const proving = rec.provingMs ? ` · proving ${(rec.provingMs / 1000).toFixed(1)} s` : '';
    console.info(
      `[live] ${rec.section} · ${rec.step} · ${rec.player} · gas ${rec.gasUsed} · ${rec.fee} ${this.network.nativeCurrency.symbol}${proving} · send ${(rec.sendMs / 1000).toFixed(1)} s · inclusion ${rec.inclusionMs ?? '?'} ms · ${rec.hash}`,
    );
    return rec;
  }

  /** Fees by the network profile's policy (a fee floor, a fixed tip). */
  async fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const base = (await this.clients.publicClient.getBlock({ blockTag: 'latest' })).baseFeePerGas;
    return policyFees(this.clients.chain.id, base) ?? (await this.clients.publicClient.estimateFeesPerGas());
  }

  /** Dollar-token transfer (funding test players from the deployer); recorded like a contract call. */
  async sendDollars(label: string, from: PrivateKeyAccount, to: Address, amount: bigint): Promise<TxRecord> {
    const t0 = performance.now();
    const r = await sendContractTx(this.clients.publicClient, walletFor(this.clients, from), { address: this.network.money.token, abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
    if (r.status !== 'success') throw new Error(`${label}: dollar transfer reverted`);
    const receipt = await this.clients.publicClient.getTransactionReceipt({ hash: r.hash });
    this.minBlock = r.blockNumber > this.minBlock ? r.blockNumber : this.minBlock;
    return this.record({ step: `${this.network.money.symbol} transfer`, player: label, from: from.address, fn: 'transfer', hash: r.hash, block: r.blockNumber, gasUsed: r.gasUsed, price: receipt.effectiveGasPrice, proofs: [], sendMs: Math.round(performance.now() - t0) });
  }

  /** Gas-token transfer with the profile's fees; recorded like a contract call. */
  async transfer(label: string, from: PrivateKeyAccount, to: Address, value: bigint, step = 'native transfer'): Promise<TxRecord> {
    const wallet = walletFor(this.clients, from);
    const fees = await this.fees();
    const t0 = performance.now();
    const hash = await wallet.sendTransaction({ to, value, ...fees });
    const receipt = await this.clients.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${label}: transfer reverted`);
    this.minBlock = receipt.blockNumber > this.minBlock ? receipt.blockNumber : this.minBlock;
    return this.record({
      step,
      player: label,
      from: from.address,
      fn: 'transfer',
      hash,
      block: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      price: receipt.effectiveGasPrice,
      proofs: [],
      sendMs: Math.round(performance.now() - t0),
    });
  }

  /** Sends everything but the fee back (a 21,000-gas transfer at maxFeePerGas). */
  async sweep(label: string, from: PrivateKeyAccount, to: Address): Promise<TxRecord | null> {
    const fees = await this.fees();
    const balance = await this.clients.publicClient.getBalance({ address: from.address });
    const value = balance - 21_000n * fees.maxFeePerGas;
    if (value <= 0n) return null;
    return this.transfer(label, from, to, value, 'sweep session gas back to the owner');
  }

  /** Waits in real time until the chain clock is past the hand deadline (no time travel). */
  async waitPastDeadline(tableId: bigint): Promise<Snapshot> {
    const t0 = performance.now();
    let s = await this.snapshot(tableId);
    const state = enumName(HandState, s.hand.state);
    while (s.hand.state !== HandState.Idle && s.timestamp <= s.hand.deadline) {
      await sleep(Math.min(Number(s.hand.deadline - s.timestamp + 1n) * 1000, 5000));
      s = await this.snapshot(tableId);
    }
    this.deadlineWaits.push({ state, waitedMs: Math.round(performance.now() - t0) });
    return s;
  }

  /**
   * Drives the hand until `until` holds. A stall (nothing to do for anyone) is first treated as
   * RPC lag and retried; if it lasts `stallMs`, the runner waits for the real deadline and calls
   * timeout() as a permissionless trigger.
   */
  async runLive(
    tableId: bigint,
    players: DriverPlayer[],
    opts: { until: (s: Snapshot) => boolean; bet: BetPolicy; stallMs?: number; maxMs?: number },
  ): Promise<Snapshot> {
    const end = Date.now() + (opts.maxMs ?? 30 * 60_000);
    let stalledSince: number | null = null;
    let sent = this.txs.length;
    for (;;) {
      const s = await this.run(tableId, players, { until: opts.until, bet: opts.bet, maxSteps: 400 });
      if (opts.until(s)) return s;
      if (Date.now() > end) throw new Error(`runLive: no progress in ${enumName(HandState, s.hand.state)}: ${this.lastWaiting.join(' | ')}`);
      if (this.txs.length !== sent) {
        sent = this.txs.length;
        stalledSince = null;
      }
      stalledSince ??= Date.now();
      if (Date.now() - stalledSince > (opts.stallMs ?? 30_000) && s.hand.state !== HandState.Idle && s.hand.state !== HandState.Settle) {
        console.info(`[live] stalled in ${enumName(HandState, s.hand.state)} (${this.lastWaiting.join(' | ')}); waiting for the deadline`);
        await this.waitPastDeadline(tableId);
        await this.send(players[0]!, 'timeout', [tableId]);
        stalledSince = null;
        continue;
      }
      await sleep(1000);
    }
  }
}
