// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { mergeTableChat, tableChatChars, tableChatFits, TABLE_CHAT_REACTIONS, type TableChatEvent } from './table';
import { tableChatAbi } from '../chain/abi/TableChat';

const ev = (id: string, block: bigint, logIndex: number, text: string | null = 'x'): TableChatEvent => ({
  id,
  owner: '0x00000000000000000000000000000000000000a1',
  seat: 0,
  text,
  reaction: text === null ? 1 : null,
  block,
  logIndex,
});

describe('table chat (CLIENT §4.4)', () => {
  it('counts characters as the contract does: code points, not bytes or UTF-16 units', () => {
    expect(tableChatChars('abc')).toBe(3);
    expect(tableChatChars('привет')).toBe(6);
    expect(tableChatChars('🂡🂡')).toBe(2);
    expect(tableChatChars('❤️')).toBe(2); // heart + variation selector
  });

  it('accepts 1..128 characters within 512 bytes', () => {
    expect(tableChatFits('')).toBe(false);
    expect(tableChatFits('a'.repeat(128))).toBe(true);
    expect(tableChatFits('a'.repeat(129))).toBe(false);
    expect(tableChatFits('🂡'.repeat(128))).toBe(true); // 512 bytes
  });

  it('has exactly the contract’s number of reactions', () => {
    const c = tableChatAbi.find((x) => x.type === 'function' && x.name === 'REACTIONS');
    expect(c).toBeDefined();
    expect(TABLE_CHAT_REACTIONS).toHaveLength(16);
  });

  it('merges by id, oldest first, keeping the newest lines', () => {
    const a = [ev('t1:0', 5n, 0), ev('t2:1', 6n, 1)];
    const merged = mergeTableChat(a, [ev('t2:1', 6n, 1), ev('t3:0', 6n, 0), ev('t4:0', 7n, 0, null)], 3);
    expect(merged.map((l) => l.id)).toEqual(['t3:0', 't2:1', 't4:0']);
  });
});
