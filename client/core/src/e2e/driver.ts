// SPDX-License-Identifier: MIT OR Apache-2.0
// Headless driver for end-to-end hands on a local anvil deployment. It uses exactly the
// client code of the UI: chain/ (ChainSource, sendContractTx), automation/ (plan, buildCall,
// local facts) and protocol/ (keys, shares), with LocalProver in place of the Web Worker.
import { decodeEventLog, type Account, type Address, type Chain, type Hex, type Log, type Transport, type WalletClient } from 'viem';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import { tokenBankAbi } from '../chain/abi/TokenBank';
import { testDollarAbi } from '../chain/abi/TestDollar';
import { depositChips } from '../chain/bank';
import { parseNetwork, registerNetwork, type NetworkProfile } from '../chain/network';
import { identityFor, withSessionSigner, type Identity } from '../chain/accounts';
import { advanceTime, makeClients, walletFor, type Clients } from '../chain/clients';
import type { DeploymentFile } from '../chain/deployment';
import { chipsToUnits } from '../chain/money';
import { ChainSource, type Snapshot } from '../chain/source';
import { sendContractTx, TxRevertedError, type TxResult } from '../chain/tx';
import { Action, HandState, NO_GRANT, TableMode, enumName, type HandPlayerView, type SessionGrant, type TableParams } from '../chain/types';
import { actArgs, buildCall, buildFoldCall, buildJoinCall, isBenignRace, type ExecutorContext, type Prover } from '../automation/executor';
import { ShufflePrecomputer, prepareRounds } from '../automation/precompute';
import {
  currentHandKeys,
  handKeyCheck,
  keySubmittedEvents,
  nextHandKeys,
  preparationDiscarded,
  preparedDeck,
  previousDeck,
  receivedEscrowShares,
  redealRoundEvents,
  shuffleRoundEvents,
  type BadEscrow,
  type ReceivedEscrowShare,
} from '../automation/local';
import { DEFAULT_SWITCHES, designationPending, mySeat, plan, planNext, preparationWindow, rosterIndexOf, type LocalSecrets, type PlannedAction, type Switches } from '../automation/planner';
import { CardTable, holeIndices } from '../protocol/cards';
import { fromChainPoint, type Crypto } from '../protocol/crypto';
import { deriveMasterSecret, fullKey, seatKeyPair, type HandKeySet, type KeyPair } from '../protocol/keys';
import { readyForOwner, recoverOwnCard } from '../protocol/shares';

export interface DriverPlayer {
  label: string;
  /** owner = the dev account; signer = owner (direct) or the session key (grant mode). */
  id: Identity;
  master: Uint8Array;
  /** Signs with id.signer (game transactions). */
  wallet: WalletClient<Transport, Chain, Account>;
  /** Signs with the owner (deposits, gas funding, setOperator, revokeGrant). */
  ownerWallet: WalletClient<Transport, Chain, Account>;
  switches: Switches;
}

export type BetDecision = { action: Action; raiseTo?: bigint };
export type BetPolicy = (snap: Snapshot, p: DriverPlayer, me: HandPlayerView) => BetDecision | null;

export interface DecodedEvent {
  name: string;
  args: Record<string, unknown>;
  block: bigint;
}

/** Calls when possible, otherwise checks (never raises, never folds). */
export const passive: BetPolicy = (snap, _p, me) =>
  snap.hand.currentBet > me.streetAmount ? { action: Action.Call } : { action: Action.Check };

export class Driver {
  readonly clients: Clients;
  readonly source: ChainSource;
  readonly core: Address;
  readonly bank: Address;
  readonly chainId: bigint;
  /** The network profile (deployment.json `network`): the dollar token and its permit domain. */
  readonly network: NetworkProfile;
  /** Mint missing dollars before a deposit (the token is a TestDollar: anvil, local rehearsals). */
  mintDollars: boolean;
  readonly log: string[] = [];
  readonly gas: { label: string; gasUsed: bigint }[] = [];
  private table?: CardTable;
  /** Shuffle rounds prepared ahead of the turn (CLIENT §5a), shared by the driven seats. */
  readonly rounds: ShufflePrecomputer;
  /**
   * PROTOCOL §6.10: players with Auto protocol prepare the next hand (keys, shuffle rounds)
   * whenever no obligation or bet is due (`run`). Off by default: most scenarios describe
   * hands that start with key generation.
   */
  prepareNext = false;

  constructor(
    readonly deployment: DeploymentFile & { core: Address; bank: Address },
    readonly crypto: Crypto,
    readonly prover: Prover,
  ) {
    this.network = registerNetwork(parseNetwork(deployment.network, 'deployment.json network'));
    this.mintDollars = this.network.id === 'anvil';
    this.clients = makeClients(deployment.chainId, deployment.rpcUrl);
    this.core = deployment.core;
    this.bank = deployment.bank;
    this.chainId = BigInt(deployment.chainId);
    this.source = new ChainSource(this.clients.publicClient, this.core, BigInt(deployment.deployBlock ?? 0));
    this.rounds = new ShufflePrecomputer(prover);
  }

  private note(s: string) {
    this.log.push(s);
    if (process.env.E2E_VERBOSE) console.info(`[e2e] ${s}`);
  }

  /** A player; with `sessionKey` the session key signs game transactions (grant mode, §4.5). */
  async player(index: number, switches: Partial<Switches> = {}, sessionKey?: Hex): Promise<DriverPlayer> {
    const owner = identityFor(index);
    const id = sessionKey ? withSessionSigner(owner, sessionKey) : owner;
    const master = await deriveMasterSecret(id.owner, this.chainId, this.core);
    return {
      label: sessionKey ? `${id.label} (session)` : id.label,
      id,
      master,
      wallet: walletFor(this.clients, id.signer),
      ownerWallet: walletFor(this.clients, id.owner),
      switches: { ...DEFAULT_SWITCHES, autoSettle: false, ...switches },
    };
  }

  async send(
    p: DriverPlayer,
    functionName: string,
    args: readonly unknown[],
    address: Address = this.core,
    as: 'signer' | 'owner' = 'signer',
  ): Promise<TxResult> {
    const abi = address === this.core ? iTrustPokerAbi : tokenBankAbi;
    const wallet = as === 'owner' ? p.ownerWallet : p.wallet;
    const r = await sendContractTx(this.clients.publicClient, wallet, { address, abi, functionName, args } as never);
    if (r.status !== 'success') throw new Error(`${p.label} ${functionName}: reverted on chain`);
    this.gas.push({ label: functionName, gasUsed: r.gasUsed });
    this.note(`${p.label} ${functionName} gas ${r.gasUsed}`);
    return r;
  }

  /** Public heads-up (or n-seat) table; zero fields take the protocol defaults (mode: Resilient). */
  async createTable(p: DriverPlayer, over: Partial<TableParams> = {}): Promise<bigint> {
    const params: TableParams = {
      mode: TableMode.Resilient,
      dynamicPenalty: 0,
      maxSeats: 2,
      smallBlind: 5n,
      bigBlind: 10n,
      minBuyIn: 100n,
      maxBuyIn: 2000n,
      bond: 0n,
      timeouts: { keyGen: 0, shuffleRound: 0, dealHole: 0, action: 0, reveal: 0 },
      penalties: { pre: 0n, deal: 0n, mid: 0n },
      strikeLimit: 0,
      strikeDecayHands: 0,
      maxSitOutTime: 0,
      inviteSigner: '0x0000000000000000000000000000000000000000',
      maxMediumBots: 0,
      maxStrongBots: 0,
      chat: false,
      name: '',
      ...over,
    };
    // Direct mode (PROTOCOL §4.1): the sender is the host.
    const r = await this.send(p, 'createTable', [params, NO_GRANT, '0x']);
    const receipt = await this.clients.publicClient.getTransactionReceipt({ hash: r.hash });
    for (const l of receipt.logs) {
      try {
        const ev = decodeEventLog({ abi: iTrustPokerAbi, data: l.data, topics: l.topics });
        if (ev.eventName === 'TableCreated') return (ev.args as { tableId: bigint }).tableId;
      } catch {
        // other log
      }
    }
    throw new Error('TableCreated not found');
  }

  /** Free chips of an address in the bank. */
  async chips(address: Address): Promise<bigint> {
    return (await this.clients.publicClient.readContract({ address: this.bank, abi: tokenBankAbi, functionName: 'balanceOf', args: [address] })) as bigint;
  }

  /**
   * The owner deposits `chips` chips (`TokenBank.depositWithPermit`, or approve + deposit), 0.01 of
   * the dollar token each; with `mintDollars` it first mints the TestDollars it lacks (anyone may
   * mint the local token).
   */
  async deposit(p: DriverPlayer, chips: bigint): Promise<TxResult> {
    const money = this.network.money;
    const need = chipsToUnits(chips, money.decimals);
    const pc = this.clients.publicClient;
    const have = await pc.readContract({ address: money.token, abi: testDollarAbi, functionName: 'balanceOf', args: [p.id.owner.address] });
    if (have < need && this.mintDollars) await sendContractTx(pc, p.ownerWallet, { address: money.token, abi: testDollarAbi, functionName: 'mint', args: [p.id.owner.address, need - have] });
    const r = await depositChips({ publicClient: pc, wallet: p.ownerWallet, bank: this.bank, money, chips });
    this.gas.push({ label: r.usedPermit ? 'depositWithPermit' : 'deposit', gasUsed: r.deposit.gasUsed });
    this.note(`${p.label} deposit ${chips} chips (${r.usedPermit ? 'permit' : 'approve'}) gas ${r.deposit.gasUsed}`);
    return r.deposit;
  }

  /**
   * Deposits exactly the chips the owner lacks for buy-in + bond, if any, and joins with the owner's
   * seat key (PROTOCOL §4.2, §11). With `grant` the session key joins in grant mode; funds are
   * locked from the owner.
   */
  async join(p: DriverPlayer, tableId: bigint, seat: number, buyIn: bigint, grant?: { grant: SessionGrant; signature: Hex }): Promise<KeyPair> {
    const { table } = await this.source.readSnapshot(tableId);
    const need = buyIn + table.params.bond;
    const balance = await this.chips(p.id.owner.address);
    if (balance < need) await this.deposit(p, need - balance);
    const owner = p.id.owner.address;
    const seatKey = seatKeyPair(this.crypto, p.master, { chainId: this.chainId, core: this.core, tableId, seat, owner });
    const call = await buildJoinCall(
      { crypto: this.crypto, prover: this.prover },
      { tableId, seat, buyIn, seatKey, table: { chainId: this.chainId, core: this.core, owner }, inviteSig: '0x', ...(grant ? { grant } : {}) },
    );
    await this.send(p, call.functionName, call.args);
    return seatKey;
  }

  snapshot(tableId: bigint): Promise<Snapshot> {
    return this.source.readSnapshot(tableId);
  }

  async events(tableId: bigint, fromBlock: bigint): Promise<DecodedEvent[]> {
    const logs = await this.source.readHandEvents(tableId, fromBlock);
    return logs.flatMap((l) => {
      try {
        const ev = decodeEventLog({ abi: iTrustPokerAbi, data: l.data, topics: l.topics });
        return [{ name: ev.eventName, args: (ev.args ?? {}) as Record<string, unknown>, block: l.blockNumber ?? 0n }];
      } catch {
        return [];
      }
    });
  }

  /** Keys of `p` in the current hand (§6.1, §11). */
  handKeys(p: DriverPlayer, snap: Snapshot): HandKeySet | null {
    const seat = mySeat(snap.table, p.id.owner.address);
    if (seat === null || snap.hand.state === HandState.Idle || rosterIndexOf(snap.hand, seat) === null) return null;
    const params = { chainId: this.chainId, core: this.core, tableId: snap.tableId, handId: snap.hand.handId, seat, owner: p.id.owner.address };
    return currentHandKeys(this.crypto, p.master, params, snap.hand, snap.table);
  }

  /** Seat key of `p` at its seat of `snap`'s table (§4.2, §11). */
  seatKey(p: DriverPlayer, snap: Snapshot): KeyPair | null {
    const seat = mySeat(snap.table, p.id.owner.address);
    if (seat === null) return null;
    return seatKeyPair(this.crypto, p.master, { chainId: this.chainId, core: this.core, tableId: snap.tableId, seat, owner: p.id.owner.address });
  }

  /**
   * Escrow shares this player received in the current hand (§6.13), opened with its seat key, and
   * the escrows to it that fail the recipient check (current hand and open preparation).
   */
  escrowShares(p: DriverPlayer, snap: Snapshot, logs: Log[]): { shares: Map<number, ReceivedEscrowShare>; bad: BadEscrow[]; complete: boolean } {
    return receivedEscrowShares(this.crypto, {
      hand: snap.hand,
      ...(snap.next ? { next: snap.next } : {}),
      mySeat: mySeat(snap.table, p.id.owner.address),
      skEnc: this.seatKey(p, snap)?.sk ?? null,
      events: keySubmittedEvents(logs),
      ctx: { chainId: this.chainId, core: this.core, tableId: snap.tableId, table: snap.table },
    });
  }

  /** Keys of `p` for the next hand (§6.10), while the current one is in the preparation window. */
  nextHandKeys(p: DriverPlayer, snap: Snapshot): (HandKeySet & { fingerprint: Hex }) | null {
    const seat = mySeat(snap.table, p.id.owner.address);
    if (seat === null || !preparationWindow(snap.hand) || rosterIndexOf(snap.hand, seat) === null) return null;
    const params = { chainId: this.chainId, core: this.core, tableId: snap.tableId, handId: snap.hand.handId, seat, owner: p.id.owner.address };
    return nextHandKeys(this.crypto, p.master, params, snap.hand, snap.table);
  }

  private context(p: DriverPlayer, snap: Snapshot, logs: Log[]) {
    const handKeys = this.handKeys(p, snap);
    const seat = mySeat(snap.table, p.id.owner.address);
    const ri = seat === null ? null : rosterIndexOf(snap.hand, seat);
    const rounds = shuffleRoundEvents(logs);
    const prev = previousDeck(snap.hand, rounds, redealRoundEvents(logs));
    const prepared = preparedDeck(snap.next, rounds);
    const { shares: escrow, bad, complete } = this.escrowShares(p, snap, logs);
    const local: LocalSecrets = {
      masterReady: true,
      handKeyMatchesChain: handKeyCheck(snap.hand, ri, handKeys),
      previousDeck: prev.status,
      nextDeck: prepared.status,
      escrowSharesFor: new Set(escrow.keys()),
      badEscrows: bad.map((b) => ({ handId: b.handId, dealerSeat: b.dealerSeat, prepared: b.prepared })),
      escrowsChecked: complete,
      nextDiscarded: preparationDiscarded(logs, snap.hand.handId + 1n),
      pending: new Set(),
      paused: new Set(),
    };
    const next = this.nextHandKeys(p, snap);
    const ctx: ExecutorContext = {
      crypto: this.crypto,
      prover: this.prover,
      hand: snap.hand,
      previousDeck: prev.deck,
      ...(handKeys ? { handKeys } : {}),
      seatKey: this.seatKey(p, snap) ?? undefined,
      table: { chainId: this.chainId, core: this.core, owner: p.id.owner.address },
      readC1: async (i) => fromChainPoint((await this.source.readCard(snap.tableId, i)).c1),
      readCard: (i) => this.source.readCard(snap.tableId, i),
      ...(snap.redeal ? { redeal: snap.redeal } : {}),
      tableView: snap.table,
      escrow,
      badEscrows: bad,
      rounds: this.rounds,
      ...(snap.next ? { next: snap.next } : {}),
      ...(prepared.deck ? { nextDeck: prepared.deck } : {}),
      ...(next ? { nextHandKeys: next } : {}),
    };
    return { local, ctx };
  }

  /** Planner reasons of the last stalled step, per player (for diagnostics). */
  lastWaiting: string[] = [];

  /** One automated protocol action by the first player that has one (planner order). */
  async protocolStep(tableId: bigint, players: DriverPlayer[]): Promise<{ player: DriverPlayer; action: PlannedAction } | null> {
    const snap = await this.snapshot(tableId);
    const logs = await this.handLogs(snap);
    this.lastWaiting = [];
    const seats = players.map((p) => mySeat(snap.table, p.id.owner.address)).filter((x): x is number => x !== null);
    prepareRounds(this.rounds, snap.hand, tableId, seats, this.prepareNext ? snap.next : undefined);
    for (const p of players) {
      const { local, ctx } = this.context(p, snap, logs);
      const r = plan({ tableId, hand: snap.hand, table: snap.table, obligations: snap.obligations, identity: { owner: p.id.owner.address }, switches: p.switches, local });
      if (r.waiting.length) this.lastWaiting.push(`${p.label}: ${r.waiting.join('; ')}`);
      if (!r.action) continue;
      const call = await buildCall(ctx, r.action);
      try {
        await this.send(p, call.functionName, call.args);
      } catch (e) {
        if (e instanceof TxRevertedError && isBenignRace(r.action, e.errorName)) continue;
        throw new Error(`${p.label} ${r.action.reason}: ${(e as Error).message.split('\n')[0]}`);
      }
      if (call.note) this.note(`${p.label}: ${call.note}`);
      return { player: p, action: r.action };
    }
    return null;
  }

  /** Events of the current hand (and of a preparation of the next one, §6.10); none before a hand. */
  private async handLogs(snap: Snapshot): Promise<Log[]> {
    if (snap.hand.handId === 0n) return [];
    return this.source.readHandEvents(snap.tableId, snap.hand.startBlock);
  }

  /**
   * One preparation step of the next hand (PROTOCOL §6.10) by the first player that has one:
   * its key, or its prepared shuffle round. Asked only when no obligation and no bet is due.
   */
  async prepareStep(tableId: bigint, players: DriverPlayer[]): Promise<{ player: DriverPlayer; action: PlannedAction } | null> {
    const snap = await this.snapshot(tableId);
    if (!snap.next || !preparationWindow(snap.hand)) return null;
    const logs = await this.handLogs(snap);
    const seats = players.map((p) => mySeat(snap.table, p.id.owner.address)).filter((x): x is number => x !== null);
    prepareRounds(this.rounds, snap.hand, tableId, seats, snap.next);
    for (const p of players) {
      const { local, ctx } = this.context(p, snap, logs);
      const r = planNext({ tableId, hand: snap.hand, table: snap.table, obligations: snap.obligations, identity: { owner: p.id.owner.address }, switches: p.switches, local, next: snap.next });
      if (!r.action) continue;
      const call = await buildCall(ctx, r.action);
      await this.send(p, call.functionName, call.args);
      if (call.note) this.note(`${p.label}: ${call.note}`);
      return { player: p, action: r.action };
    }
    return null;
  }

  /** A betting action. A fold carries release shares for the unrevealed community cards (buildFoldCall). */
  async act(p: DriverPlayer, snap: Snapshot, d: BetDecision): Promise<void> {
    if (d.action === Action.Fold) {
      const { ctx } = this.context(p, snap, []);
      const seat = snap.hand.players[snap.hand.toAct]?.seat;
      const call = await buildFoldCall(ctx, snap.tableId, seat);
      await this.send(p, call.functionName, call.args);
      this.note(`${p.label} act Fold${(call.args[6] as unknown[]).length ? ' + release' : ''}`);
      return;
    }
    // PROTOCOL §7.2: the action names the turn it answers.
    await this.send(p, 'act', actArgs(snap.hand, snap.tableId, d.action, d.raiseTo ?? 0n));
    this.note(`${p.label} act ${enumName(Action, d.action)}${d.raiseTo ? ` ${d.raiseTo}` : ''}`);
  }

  playerToAct(snap: Snapshot, players: DriverPlayer[]): { p: DriverPlayer; me: HandPlayerView } | null {
    if (snap.hand.state !== HandState.Bet) return null;
    const me = snap.hand.players[snap.hand.toAct];
    if (!me) return null;
    const owner = snap.table.seats[me.seat]?.owner;
    const p = players.find((x) => x.id.owner.address.toLowerCase() === owner?.toLowerCase());
    return p ? { p, me } : null;
  }

  /**
   * Runs automation and betting until `until(snap)` holds, or nothing can move (then returns
   * the stalled snapshot; the caller decides whether that is expected, e.g. an offline seat).
   */
  async run(
    tableId: bigint,
    players: DriverPlayer[],
    opts: { until?: (s: Snapshot) => boolean; bet?: BetPolicy; maxSteps?: number } = {},
  ): Promise<Snapshot> {
    for (let step = 0; step < (opts.maxSteps ?? 200); step++) {
      const snap = await this.snapshot(tableId);
      if (opts.until?.(snap)) return snap;
      if (await this.protocolStep(tableId, players)) continue;
      const turn = this.playerToAct(snap, players);
      if (turn && opts.bet && !turn.p.switches.offline) {
        const d = opts.bet(snap, turn.p, turn.me);
        if (d) {
          await this.act(turn.p, snap, d);
          continue;
        }
      }
      if (this.prepareNext && (await this.prepareStep(tableId, players))) continue;
      // PROTOCOL §6.11: contenders wait for a block after `phaseBlock`; anvil mines only on
      // transactions, a live chain on its own.
      if (designationPending(snap.hand) && this.clients.testClient) {
        await this.clients.testClient.mine({ blocks: 1 });
        this.note(`mined a block after ${snap.hand.phaseBlock} for the designated contender`);
        continue;
      }
      if (this.lastWaiting.length) this.note(`stalled in state ${snap.hand.state}: ${this.lastWaiting.join(' | ')}`);
      return snap; // stalled
    }
    throw new Error('run: step limit reached');
  }

  /** evm_increaseTime past the current deadline and mine. */
  async passDeadline(tableId: bigint): Promise<void> {
    const snap = await this.snapshot(tableId);
    const wait = Number(snap.hand.deadline - snap.timestamp) + 1;
    await advanceTime(this.clients, Math.max(wait, 1));
    this.note(`time +${wait} s`);
  }

  /** Own hole cards from card() + the full key (what a reloaded tab recomputes). */
  async ownCards(p: DriverPlayer, snap: Snapshot): Promise<number[]> {
    this.table ??= new CardTable(this.crypto);
    const keys = this.handKeys(p, snap);
    const key = keys ? fullKey(this.crypto, keys) : null;
    const seat = mySeat(snap.table, p.id.owner.address);
    const ri = seat === null ? null : rosterIndexOf(snap.hand, seat);
    if (!key || ri === null) return [];
    const out: number[] = [];
    for (const idx of holeIndices(snap.hand.n, ri)) {
      const s = await this.source.readCard(snap.tableId, idx);
      if (!readyForOwner(s.mask, snap.hand.n, ri)) {
        out.push(0);
        continue;
      }
      const pt = fromChainPoint;
      out.push(recoverOwnCard(this.crypto, this.table, { c1: pt(s.c1), c2: pt(s.c2), acc: pt(s.acc), mask: s.mask }, key.sk).cardId);
    }
    return out;
  }
}
