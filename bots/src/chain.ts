// SPDX-License-Identifier: MIT OR Apache-2.0
// Chain reads of the bots: table snapshots (one Multicall3 eth_call where the chain has it, else
// core's ChainSource), the lobby (PROTOCOL §4.6 `openTables`, plus tableView of the tables the
// bots may act on), balances.
import { erc20Abi, type Address, type Chain, type PublicClient, type Transport } from 'viem';
import {
  ChainSource,
  HandState,
  iTrustPokerAbi,
  normalizeHandView,
  normalizeNextHandView,
  normalizeObligations,
  normalizeRedealView,
  normalizeTableView,
  readOpenTables,
  SeatStatus,
  tokenBankAbi,
  type OpenTable,
  type Snapshot,
  type TableView,
} from '@trust-poker/core';
import { MULTICALL3 } from './rpc';

type Raw = Record<string, unknown>;

const MULTICALL3_ABI = [
  { type: 'function', name: 'getBlockNumber', stateMutability: 'view', inputs: [], outputs: [{ name: 'blockNumber', type: 'uint256' }] },
  { type: 'function', name: 'getCurrentBlockTimestamp', stateMutability: 'view', inputs: [], outputs: [{ name: 'timestamp', type: 'uint256' }] },
] as const;

export interface LobbyTable {
  tableId: bigint;
  table: TableView;
  handState: number;
}

export class ChainReader {
  readonly source: ChainSource;
  /** Multicall3 has code on this chain (checked once by init()). */
  multicall = false;

  constructor(
    readonly client: PublicClient<Transport, Chain>,
    readonly core: Address,
    readonly bank: Address,
    readonly startBlock: bigint,
    /** The dollar token of the bank (owners' money in their wallets). */
    readonly token?: Address,
  ) {
    this.source = new ChainSource(client, core, startBlock);
  }

  async init(): Promise<void> {
    const code = await this.client.getCode({ address: MULTICALL3 });
    this.multicall = !!code && code !== '0x';
  }

  /**
   * tableView, handView, obligations, the next hand's preparation (PROTOCOL §6.10), block
   * number and timestamp, and in `Redeal` the new deck's hole re-encryptions and exclusion
   * (PROTOCOL §9.2, §9.3, `redealView`; small outside it), all from one block.
   */
  async snapshot(tableId: bigint): Promise<Snapshot> {
    if (!this.multicall) return this.source.readSnapshot(tableId);
    const res = (await this.client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: true,
      contracts: [
        { address: this.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [tableId] },
        { address: this.core, abi: iTrustPokerAbi, functionName: 'handView', args: [tableId] },
        { address: this.core, abi: iTrustPokerAbi, functionName: 'obligations', args: [tableId] },
        { address: MULTICALL3, abi: MULTICALL3_ABI, functionName: 'getBlockNumber' },
        { address: MULTICALL3, abi: MULTICALL3_ABI, functionName: 'getCurrentBlockTimestamp' },
        { address: this.core, abi: iTrustPokerAbi, functionName: 'nextHand', args: [tableId] },
        { address: this.core, abi: iTrustPokerAbi, functionName: 'redealView', args: [tableId] },
      ],
    } as never)) as unknown as { status: 'success' | 'failure'; result?: unknown; error?: Error }[];
    const must = (i: number): unknown => {
      const r = res[i]!;
      if (r.status !== 'success') throw r.error ?? new Error('snapshot read failed');
      return r.result;
    };
    const snap: Snapshot = {
      tableId,
      table: normalizeTableView(must(0) as Raw),
      hand: normalizeHandView(must(1) as Raw),
      obligations: normalizeObligations(must(2) as Raw[]),
      blockNumber: must(3) as bigint,
      timestamp: must(4) as bigint,
    };
    const next = res[5];
    if (next?.status === 'success' && next.result) snap.next = normalizeNextHandView(next.result as Raw);
    if (snap.hand.state === HandState.Redeal) snap.redeal = normalizeRedealView(must(6) as Raw);
    return snap;
  }

  /** tableView and hand state of several tables (one eth_call per ~25 tables with Multicall3). */
  async tables(ids: readonly bigint[]): Promise<LobbyTable[]> {
    if (!ids.length) return [];
    if (this.multicall) {
      const res = (await this.client.multicall({
        multicallAddress: MULTICALL3,
        allowFailure: false,
        contracts: ids.flatMap((id) => [
          { address: this.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [id] },
          { address: this.core, abi: iTrustPokerAbi, functionName: 'handView', args: [id] },
        ]),
      } as never)) as unknown[];
      return ids.map((tableId, i) => ({
        tableId,
        table: normalizeTableView(res[2 * i] as Raw),
        handState: (res[2 * i + 1] as { state: number }).state,
      }));
    }
    return Promise.all(
      ids.map(async (tableId) => {
        const [t, h] = await Promise.all([
          this.client.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'tableView', args: [tableId] } as never),
          this.client.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'handView', args: [tableId] } as never),
        ]);
        return { tableId, table: normalizeTableView(t as Raw), handState: (h as { state: number }).state };
      }),
    );
  }

  async chips(owner: Address): Promise<bigint> {
    return (await this.client.readContract({ address: this.bank, abi: tokenBankAbi, functionName: 'balanceOf', args: [owner] })) as bigint;
  }

  async native(a: Address): Promise<bigint> {
    return this.client.getBalance({ address: a });
  }

  /** The owner's dollar tokens (token units). */
  async money(a: Address): Promise<bigint> {
    if (!this.token) throw new Error('no dollar token configured');
    return this.client.readContract({ address: this.token, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
  }
}

/**
 * The bots' lobby (PROTOCOL §4.6): one `openTables` call lists the tables where someone sits;
 * full views are read (one multicall) only for the tables the bots may act on: where a bot of this
 * roster sits (resume, `status`), and public tables that admit bots with a ready seat of someone
 * else (fill.ts decides with the full view: declared bot seats, stacks, leave requests).
 */
export class Lobby {
  /** Every open table at the last scan, including the ones not read in full. */
  open: readonly OpenTable[] = [];

  constructor(
    private readonly r: ChainReader,
    /** Lower-case owners of this roster's bots (read at each scan). */
    private readonly botOwners: ReadonlySet<string>,
  ) {}

  async scan(): Promise<LobbyTable[]> {
    const { tables } = await readOpenTables(this.r.client, this.r.core);
    this.open = tables;
    return this.r.tables(tables.filter((t) => lobbyWants(t, this.botOwners)).map((t) => t.tableId));
  }
}

/** A table the bots read in full: a roster bot sits there, or it may be filled (see `Lobby`). */
export function lobbyWants(t: OpenTable, botOwners: ReadonlySet<string>): boolean {
  const seated = t.seats.filter((s) => s.status !== SeatStatus.Empty);
  if (seated.some((s) => botOwners.has(s.owner.toLowerCase()))) return true;
  return !t.isPrivate && t.maxMediumBots + t.maxStrongBots > 0 && seated.some((s) => s.status === SeatStatus.Ready && !botOwners.has(s.owner.toLowerCase()));
}
