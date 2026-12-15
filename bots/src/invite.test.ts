// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { privateKeyToAddress } from 'viem/accounts';
import { inviteSigner, parseInviteLink } from './invite';
import { isValidName, nameCandidates } from './names';
import { parseEnvFile } from './config';
import { parseArgs } from './cli';

const KEY = `0x${'ab'.repeat(32)}` as const;

describe('invite links', () => {
  it('parses the full link and the bare fragment', () => {
    expect(parseInviteLink(`https://example.github.io/trust-poker-beta/#/join/42/${KEY}`)).toEqual({ tableId: 42n, key: KEY });
    expect(parseInviteLink(`#/join/7/${KEY.toUpperCase().replace('0X', '0x')}`)).toEqual({ tableId: 7n, key: KEY });
    expect(parseInviteLink(`https://x/#/join/3?k=${KEY.slice(2)}`)).toBeNull();
    expect(parseInviteLink('https://x/#/join/3/0x1234')).toBeNull();
    expect(parseInviteLink(`https://x/#/join/3/${KEY}00`)).toBeNull();
    expect(parseInviteLink('nothing')).toBeNull();
  });

  it('the signer is the address of the key', () => {
    expect(inviteSigner(KEY)).toBe(privateKeyToAddress(KEY));
  });
});

describe('nicknames', () => {
  it('bot names follow the registry rules and skip taken ones', () => {
    for (const n of nameCandidates(new Set())) expect(isValidName(n)).toBe(true);
    expect(nameCandidates(new Set(['bot_ace']))[0]).toBe('bot_river');
    expect(nameCandidates(new Set())).toContain('bot_ace2');
    expect(isValidName('bot__x')).toBe(false);
    expect(isValidName('bot_')).toBe(false);
    expect(isValidName('trustbot')).toBe(false);
    expect(isValidName('1bot')).toBe(false);
  });
});

describe('config and CLI parsing', () => {
  it('env files: values without echoing anything', () => {
    const m = parseEnvFile('# c\nPLAYER1_ADDRESS=0xabc\nexport PLAYER1_PRIVATE_KEY="0x12"  # note\nRPC_URL=https://rpc.example/v2/key   # private\n');
    expect(m.get('PLAYER1_ADDRESS')).toBe('0xabc');
    expect(m.get('PLAYER1_PRIVATE_KEY')).toBe('0x12');
    expect(m.get('RPC_URL')).toBe('https://rpc.example/v2/key');
  });

  it('arguments', () => {
    expect(parseArgs(['join', '--table', '7', '--seat=1', '--verbose', '--invite', 'x'])).toEqual({ _: ['join'], table: '7', seat: '1', verbose: true, invite: 'x' });
  });
});
