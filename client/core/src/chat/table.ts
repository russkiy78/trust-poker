// SPDX-License-Identifier: MIT OR Apache-2.0
// Table chat (docs/CLIENT.md §4.4; PROTOCOL §4.1 `chat`): messages and quick reactions of the
// players seated at a table, as events of the TableChat contract. Only seated players can write and
// only while the table's chat switch is on; the contract checks that and the length, nothing else.
import type { Address, Chain, Hex, PublicClient, Transport } from 'viem';
import { tableChatAbi } from '../chain/abi/TableChat';
import { logsBlockRange } from '../chain/network';

/** TableChat.MAX_CHARS and MAX_BYTES: characters are bytes that are not UTF-8 continuation bytes. */
export const TABLE_CHAT_MAX_CHARS = 128;
export const TABLE_CHAT_MAX_BYTES = 512;

/**
 * The quick reactions, by code (TableChat.REACTIONS = 16). Clients show these pictures; the chain
 * stores only the code, so the order is part of the client convention and must not change.
 */
export const TABLE_CHAT_REACTIONS = ['👍', '👏', '😂', '😮', '😢', '😡', '🔥', '🤔', '😎', '🙏', '👋', '🍀', '💪', '🎉', '🤝', '❤️'] as const;

/** Characters as TableChat counts them (code points of valid UTF-8). */
export function tableChatChars(text: string): number {
  let n = 0;
  for (const b of new TextEncoder().encode(text)) if ((b & 0xc0) !== 0x80) n++;
  return n;
}

/** True if TableChat accepts `text`: not empty, at most 128 characters and 512 bytes. */
export function tableChatFits(text: string): boolean {
  const bytes = new TextEncoder().encode(text).length;
  return bytes > 0 && bytes <= TABLE_CHAT_MAX_BYTES && tableChatChars(text) <= TABLE_CHAT_MAX_CHARS;
}

/** One chat event: a message (`text`) or a quick reaction (`reaction`). */
export interface TableChatEvent {
  /** `<txHash>:<logIndex>`. */
  id: string;
  owner: Address;
  seat: number;
  text: string | null;
  reaction: number | null;
  block: bigint;
  logIndex: number;
}

/** The table's chat events in [fromBlock, toBlock], oldest first (pages of the profile's log range). */
export async function readTableChat(
  client: PublicClient<Transport, Chain>,
  args: { address: Address; tableId: bigint; fromBlock: bigint; toBlock: bigint },
): Promise<TableChatEvent[]> {
  const step = logsBlockRange(client.chain?.id ?? 0);
  const out: TableChatEvent[] = [];
  for (let from = args.fromBlock; from <= args.toBlock; from += step + 1n) {
    const end = from + step > args.toBlock ? args.toBlock : from + step;
    const logs = await client.getContractEvents({ address: args.address, abi: tableChatAbi, args: { tableId: args.tableId }, fromBlock: from, toBlock: end } as never);
    for (const l of logs as unknown as { eventName: string; args: Record<string, unknown>; transactionHash: Hex; logIndex: number; blockNumber: bigint }[]) {
      if (l.args.tableId !== args.tableId) continue;
      const base = { id: `${l.transactionHash}:${l.logIndex}`, owner: l.args.owner as Address, seat: Number(l.args.seat), block: l.blockNumber, logIndex: l.logIndex };
      if (l.eventName === 'Message') out.push({ ...base, text: String(l.args.text), reaction: null });
      else if (l.eventName === 'Reaction') out.push({ ...base, text: null, reaction: Number(l.args.reaction) });
    }
  }
  return out.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
}

/** Merges new events into `lines` (de-duplicated by id, oldest first) and keeps the last `max`. */
export function mergeTableChat(lines: readonly TableChatEvent[], fresh: readonly TableChatEvent[], max = 200): TableChatEvent[] {
  const byId = new Map(lines.map((l) => [l.id, l]));
  for (const l of fresh) byId.set(l.id, l);
  const all = [...byId.values()].sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
  return all.slice(-max);
}
