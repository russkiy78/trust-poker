// SPDX-License-Identifier: MIT OR Apache-2.0
// Snapshot sources. The UI has no local source of truth (TEST_UI.md §7): it polls a
// snapshot (tableView, handView, obligations) every second. `ChainSource` reads the
// deployed core; `MockSource` (./mock.ts) serves synthetic data.
import { getAbiItem, parseEventLogs, type AbiEvent, type Address, type Chain, type Log, type PublicClient, type Transport } from 'viem';
import { iTrustPokerAbi } from './abi/ITrustPoker';
import { logsBlockRange } from './network';
import { normalizeHandView, normalizeNextHandView, normalizeObligations, normalizeRedealView, normalizeTableView } from './normalize';
import { HandState, type HandView, type NextHandView, type Obligation, type RedealView, type TableView } from './types';
import type { ChainPoint } from './types';

export interface Snapshot {
  tableId: bigint;
  table: TableView;
  hand: HandView;
  obligations: Obligation[];
  blockNumber: bigint;
  /** Latest block timestamp (deadline countdown uses chain time, not the wall clock). */
  timestamp: bigint;
  /** PROTOCOL §6.10: the preparation of the next hand at the same block (absent from a mock source). */
  next?: NextHandView;
  /**
   * PROTOCOL §9.3: the exclusion of the new deck at the same block, read only while the hand is in
   * `Redeal`.
   */
  redeal?: RedealView;
}

export interface TableSummary {
  tableId: bigint;
  table: TableView;
  handState: number;
}

export interface CardSnapshot {
  c1: ChainPoint;
  c2: ChainPoint;
  acc: ChainPoint;
  mask: number;
  cardId: number;
}

export interface SnapshotSource {
  readonly kind: 'chain' | 'mock';
  listTables(): Promise<TableSummary[]>;
  readSnapshot(tableId: bigint): Promise<Snapshot>;
  readCard(tableId: bigint, deckIndex: number): Promise<CardSnapshot>;
  /** Contract events of the current hand, from `handView().startBlock` (TEST_UI.md §7). */
  readHandEvents(tableId: bigint, fromBlock: bigint): Promise<Log[]>;
}

type Raw = Record<string, unknown>;

/**
 * Contract events in pages of at most the network profile's rpc.logsBlockRange blocks (public
 * RPCs reject larger ranges, e.g. Plasma Testnet with HTTP 413). `toBlock` defaults to the latest
 * block.
 *
 * Without `eventName` or `eventNames` the request filters by address only and the logs are decoded
 * here: viem's getContractEvents would send every event selector of the ABI as a topic-0 OR-list
 * (24 for ITrustPoker), and some public RPCs refuse long topic lists even for a single block.
 * `eventNames` asks for a few events in one request per page (a topic-0 OR-list; keep it short).
 */
export async function pagedContractEvents(
  client: PublicClient<Transport, Chain>,
  args: { address: Address; eventName?: string; eventNames?: readonly string[]; fromBlock: bigint; toBlock?: bigint; pageBlocks?: bigint },
): Promise<Log[]> {
  // cacheTime 0: viem caches eth_blockNumber for the polling interval, which would cut off the newest block.
  const to = args.toBlock ?? (await client.getBlockNumber({ cacheTime: 0 }));
  const step = args.pageBlocks ?? logsBlockRange(client.chain?.id ?? 0);
  const events = args.eventNames?.map((name) => getAbiItem({ abi: iTrustPokerAbi, name } as never) as AbiEvent);
  const out: Log[] = [];
  for (let from = args.fromBlock; from <= to; from += step + 1n) {
    const end = from + step > to ? to : from + step;
    const logs = events
      ? await client.getLogs({ address: args.address, events, fromBlock: from, toBlock: end, strict: false })
      : args.eventName
        ? await client.getContractEvents({ address: args.address, abi: iTrustPokerAbi, eventName: args.eventName, fromBlock: from, toBlock: end } as never)
        : parseEventLogs({ abi: iTrustPokerAbi, logs: await client.getLogs({ address: args.address, fromBlock: from, toBlock: end }), strict: false });
    out.push(...(logs as Log[]));
  }
  return out;
}

export class ChainSource implements SnapshotSource {
  readonly kind = 'chain' as const;

  constructor(
    private readonly client: PublicClient<Transport, Chain>,
    private readonly core: Address,
    private readonly deployBlock: bigint,
  ) {}

  private read(functionName: string, args: readonly unknown[], blockNumber?: bigint): Promise<unknown> {
    return this.client.readContract({ address: this.core, abi: iTrustPokerAbi, functionName, args, blockNumber } as never);
  }

  async listTables(): Promise<TableSummary[]> {
    const logs = await pagedContractEvents(this.client, { address: this.core, eventName: 'TableCreated', fromBlock: this.deployBlock });
    const ids = logs.map((l) => (l as unknown as { args: { tableId: bigint } }).args.tableId);
    return Promise.all(
      ids.map(async (tableId) => {
        const [table, hand] = await Promise.all([
          this.read('tableView', [tableId]),
          this.read('handView', [tableId]),
        ]);
        return {
          tableId,
          table: normalizeTableView(table as Raw),
          handState: (hand as { state: number }).state,
        };
      }),
    );
  }

  async readSnapshot(tableId: bigint): Promise<Snapshot> {
    // All views at one block, so table, hand and obligations are mutually consistent.
    const block = await this.client.getBlock({ blockTag: 'latest' });
    const [table, hand, obligations, next] = await Promise.all([
      this.read('tableView', [tableId], block.number),
      this.read('handView', [tableId], block.number),
      this.read('obligations', [tableId], block.number),
      this.read('nextHand', [tableId], block.number),
    ]);
    const handView = normalizeHandView(hand as Raw);
    return {
      tableId,
      table: normalizeTableView(table as Raw),
      hand: handView,
      obligations: normalizeObligations(obligations as Raw[]),
      blockNumber: block.number,
      timestamp: block.timestamp,
      next: normalizeNextHandView(next as Raw),
      // §9.3: one more read at the same block, only while a new deck is made.
      ...(handView.state === HandState.Redeal ? { redeal: await this.readRedealView(tableId, block.number) } : {}),
    };
  }

  /** PROTOCOL §9.3: the exclusion of the hand's new deck (empty arrays outside `Redeal`). */
  async readRedealView(tableId: bigint, blockNumber?: bigint): Promise<RedealView> {
    return normalizeRedealView((await this.read('redealView', [tableId], blockNumber)) as Raw);
  }

  async readCard(tableId: bigint, deckIndex: number): Promise<CardSnapshot> {
    const [c1, c2, acc, mask, cardId] = (await this.read('card', [tableId, deckIndex])) as [
      ChainPoint,
      ChainPoint,
      ChainPoint,
      number,
      number,
    ];
    return { c1, c2, acc, mask, cardId };
  }

  async readHandEvents(tableId: bigint, fromBlock: bigint): Promise<Log[]> {
    const logs = await pagedContractEvents(this.client, { address: this.core, fromBlock });
    // Every ITrustPoker event except GrantRevoked has `tableId` as its first indexed argument.
    return logs.filter((l) => (l as unknown as { args: { tableId?: bigint } }).args.tableId === tableId);
  }
}
