// SPDX-License-Identifier: MIT OR Apache-2.0
// Nicknames (docs/CLIENT.md §4.2): the client's syntax check mirrors NameRegistry (same vectors as
// contracts/test/names/NameRegistry.t.sol), and the cache resolves owners with namesOf once.
import { describe, expect, it } from 'vitest';
import { NameCache, isReservedName, isValidName, nameProblem, normalizeNameInput } from './names';

describe('nickname syntax (mirror of NameRegistry.isValid / isReserved)', () => {
  it('accepts and refuses exactly what the contract test does', () => {
    const ok = ['abc', 'a1_b2', 'poker_king_2026', 'z99', 'abcdefghijklmnop', 'a_b_c', 'q0', 'x_1'];
    const want = [true, true, true, true, true, true, false, true];
    ok.forEach((n, i) => expect(isValidName(n), n).toBe(want[i]));
    for (const n of ['ab', 'abcdefghijklmnopq', 'Alice', '1abc', '_abc', 'abc_', 'a__b', 'ab c', 'аbc', 'ab-c', '']) expect(isValidName(n), n).toBe(false);
  });

  it('reserves the operator-like prefixes, only as prefixes', () => {
    for (const n of ['trustpoker', 'admin1', 'dealer', 'support_team', 'staff', 'official', 'system_x', 'moderator9']) {
      expect(isReservedName(n), n).toBe(true);
      expect(nameProblem(n)).toEqual({ kind: 'reserved', prefix: expect.any(String) });
    }
    for (const n of ['trus', 'my_admin', 'staf']) expect(isReservedName(n), n).toBe(false);
    // Reserved names are still syntactically valid (isValid true, isReserved true), as in the contract.
    expect(isValidName('admin1')).toBe(true);
  });

  it('names the problem, and calls out Cyrillic and Greek look-alikes', () => {
    expect(nameProblem('')).toEqual({ kind: 'empty' });
    expect(nameProblem('ab')).toEqual({ kind: 'tooShort' });
    expect(nameProblem('abcdefghijklmnopq')).toEqual({ kind: 'tooLong' });
    expect(nameProblem('1abc')).toEqual({ kind: 'firstLetter' });
    expect(nameProblem('_abc')).toEqual({ kind: 'firstLetter' });
    expect(nameProblem('abc_')).toEqual({ kind: 'trailingUnderscore' });
    expect(nameProblem('a__b')).toEqual({ kind: 'doubleUnderscore' });
    expect(nameProblem('ab-c')).toEqual({ kind: 'char', char: '-', lookalike: false });
    // Cyrillic а (U+0430), о (U+043E), Greek ο (U+03BF): would look exactly like "alice", "bob".
    expect(nameProblem('аlice')).toEqual({ kind: 'char', char: 'а', lookalike: true });
    expect(nameProblem('bоb')).toEqual({ kind: 'char', char: 'о', lookalike: true });
    expect(nameProblem('bοb')).toEqual({ kind: 'char', char: 'ο', lookalike: true });
    expect(nameProblem('ж_player')).toEqual({ kind: 'char', char: 'ж', lookalike: false });
    expect(nameProblem('lucky_ace')).toBeNull();
  });

  it('typing lowers Latin capitals only (a Cyrillic capital stays visible as an error)', () => {
    expect(normalizeNameInput('  Lucky_Ace ')).toBe('lucky_ace');
    expect(normalizeNameInput('Аlice')).toBe('Аlice');
  });
});

const REGISTRY = '0xF5bb3474B682779AaaC77c7A083F45a8286134E4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';

describe('NameCache', () => {
  it('resolves unknown owners in one namesOf call and keeps the answers (no log reads)', async () => {
    const calls: { fn: string; args?: unknown }[] = [];
    const client = {
      readContract: async ({ functionName, args }: { functionName: string; args: [string[]] }) => {
        calls.push({ fn: functionName, args });
        return args[0].map((a) => (a === A.toLowerCase() ? 'alice' : ''));
      },
    };
    const cache = new NameCache(client as never, REGISTRY);
    expect(await cache.resolve([A, B, A, '0x0000000000000000000000000000000000000000'])).toBe(true);
    expect(calls).toEqual([{ fn: 'namesOf', args: [[A.toLowerCase(), B.toLowerCase()]] }]);
    expect(cache.get(A)).toBe('alice');
    expect(cache.get(B)).toBeUndefined();
    expect(cache.known(B)).toBe(true);
    expect(await cache.resolve([A, B])).toBe(false); // cached: no request
    expect(calls).toHaveLength(1);
    // The owner's own change is put in at once.
    cache.put(B, 'bob');
    expect(cache.snapshot()).toEqual({ [A.toLowerCase()]: 'alice', [B.toLowerCase()]: 'bob' });
  });
});
