// SPDX-License-Identifier: MIT OR Apache-2.0
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bytesToHex, type Log } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { deriveInviteKey, deriveSessionKey } from '@trust-poker/core';
import { ConfigError, parseConfig } from '../config/config';
import { ClientLog, buildDiagnostics, maskLongHex, maskUrls } from './diagnostics';
import { handResult, revealedHoles, roundActions, toPokerEvents } from './decode';
import {
  closingInviteSigner,
  currentInviteKey,
  forgetInvite,
  inviteKeyMatches,
  inviteLink,
  inviteSigner,
  loadHiddenTables,
  parseInviteLink,
  saveInvite,
  setTableHidden,
} from './invites';
import { decryptPrivateKey, encryptPrivateKey, normalizePrivateKey, parseBackup, WrongPasswordError } from '../wallet/keystore';
import { ensureChain } from '../wallet/wallets';

// @ts-expect-error -- plain ESM module of the build scripts (no types): the config.json publish-beta.sh writes.
import { loadNetwork, makeConfig, readChat } from '../../../scripts/lib/networks.mjs';
// @ts-expect-error -- plain ESM module of the build scripts (no types): publish-release.sh's choice of run.
import { runProblems, VERSION_JOB } from '../../../scripts/lib/release-runs.mjs';

const CORE = '0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE';
/** config.json exactly as scripts/publish-beta.sh builds it, for a deployment on profile `id` (or a profile object). */
const partFor = (id: string | Record<string, any>) => {
  const profile = typeof id === 'string' ? loadNetwork(id) : id;
  const deployment = {
    chainId: profile.chainId,
    core: CORE,
    bank: '0x959922bE3CAee4b8Cd9a407cc3ac1C251C2007B1',
    token: profile.money.token,
    startBlock: 123,
    eip712Name: 'TrustPoker',
    eip712Version: '1',
    verifiers: { sigma: '0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6', shuffle: '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318' },
    tableChat: '0x0165878A594ca255338adfa4d48449f69242Eb8F',
  };
  return { profile, deployment, names: undefined, chat };
};
const configFor = (id: string | Record<string, any>) => makeConfig({ ...partFor(id), build: { commit: 'abc123' } }) as Record<string, any>;
/** The same with the network of real money beside the default one (CLIENT §1.1). */
const bothConfig = () => JSON.parse(JSON.stringify(makeConfig({ ...partFor('plasma-testnet'), real: partFor('plasma'), build: { commit: 'abc123', version: '1.2.3' } }))) as Record<string, any>;
let chat: unknown = undefined;
const goodConfig = () => configFor('plasma-testnet');

describe('config.json (CLIENT §1)', () => {
  it('accepts the published shape', () => {
    const c = parseConfig(goodConfig());
    expect(c.network.chainId).toBe(9746);
    expect(c.network.nativeCurrency.symbol).toBe('XPL');
    expect(c.network.money).toMatchObject({ symbol: 'USDC', decimals: 6, sharesNativeBalance: false });
    expect(c.deployment.token).toBe('0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D');
    expect(c.deployment.startBlock).toBe(123);
    expect(c.deployment.verifiers.shuffle).toBe('0x8A791620dd6260079BF849Dc5567aDC3F2FdC318');
  });

  it('reads the optional network with real money (CLIENT §1.1): same shape, same checks, the same build', () => {
    expect(parseConfig(goodConfig()).real).toBeUndefined();
    const c = parseConfig(bothConfig());
    expect(c.network).toMatchObject({ id: 'plasma-testnet', chainId: 9746, testnet: true });
    expect(c.real!.network).toMatchObject({ id: 'plasma', chainId: 9745, testnet: false, money: { symbol: 'USDT0', token: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb' } });
    expect(c.real!.deployment.chainId).toBe(9745);
    expect(c.real!.build).toEqual({ commit: 'abc123', version: '1.2.3' });
    const bad = (f: (c: Record<string, any>) => void) => () => {
      const x = bothConfig();
      f(x);
      return parseConfig(x);
    };
    expect(bad((x) => (x.real.deployment.chainId = 9746))).toThrow(/config\.json: real: deployment\.chainId/);
    expect(bad((x) => (x.real.deployment.token = x.deployment.token))).toThrow(/real: deployment\.token/);
    expect(bad((x) => (x.real = 'plasma'))).toThrow(/real: must be an object/);
    // Test money and real money can never be mixed up: the flags and the chains must differ.
    expect(bad((x) => (x.real.network.testnet = true))).toThrow(/real: network\.testnet must be false/);
    expect(bad((x) => (x.network.testnet = false))).toThrow(/network\.testnet must be true/);
    expect(bad((x) => ((x.real.network.chainId = 9746), (x.real.deployment.chainId = 9746)))).toThrow(/same chain id/);
  });

  it('the build scripts refuse a mix-up of the two networks too', () => {
    const make = (a: string, b: string) => () => makeConfig({ ...partFor(a), real: partFor(b), build: { commit: 'x' } });
    expect(make('plasma', 'plasma-testnet')).toThrow(/plasma is not a test network/);
    expect(make('plasma-testnet', 'plasma-testnet')).toThrow(/plasma-testnet is a test network/);
  });

  it('reads the optional nickname registry (CLIENT §4.2; written by publish-beta.sh)', () => {
    expect(parseConfig(goodConfig()).names).toBeUndefined();
    const c = parseConfig({ ...goodConfig(), names: { registry: '0xf5bb3474b682779aaac77c7a083f45a8286134e4', startBlock: 74947788 } });
    expect(c.names).toEqual({ registry: '0xF5bb3474B682779AaaC77c7A083F45a8286134E4', startBlock: 74947788 });
    expect(() => parseConfig({ ...goodConfig(), names: { registry: 'nope', startBlock: 1 } })).toThrow(/names.registry/);
  });

  it('reads the optional lobby chat block (CLIENT §4.3): wss relays and a channel tag', () => {
    expect(parseConfig(goodConfig()).chat).toBeUndefined();
    const chat = { relays: ['wss://relay.example', 'wss://relay.example', 'wss://other.example/path'], channel: 'trust-poker-lobby' };
    expect(parseConfig({ ...goodConfig(), chat }).chat).toEqual({ relays: ['wss://relay.example', 'wss://other.example/path'], channel: 'trust-poker-lobby' });
    const bad = (c: unknown) => () => parseConfig({ ...goodConfig(), chat: c });
    expect(bad({ ...chat, relays: ['ws://plain.example'] })).toThrow(/wss:/);
    expect(bad({ ...chat, relays: ['https://relay.example'] })).toThrow(/wss:/);
    expect(bad({ ...chat, relays: [] })).toThrow(/chat.relays/);
    expect(bad({ ...chat, channel: 'Trust Poker' })).toThrow(/chat.channel/);
    expect(bad('wss://relay.example')).toThrow(/chat must be an object/);
  });

  it('refuses a chain id mismatch, a wrong EIP-712 domain and malformed fields', () => {
    const bad = (patch: (c: ReturnType<typeof goodConfig>) => unknown) => () => parseConfig(patch(goodConfig()));
    expect(bad((c) => ({ ...c, deployment: { ...c.deployment, chainId: 31337 } }))).toThrow(/differs from network.chainId/);
    expect(bad((c) => ({ ...c, deployment: { ...c.deployment, eip712Name: 'Other' } }))).toThrow(ConfigError);
    expect(bad((c) => ({ ...c, version: 1 }))).toThrow(/version/);
    expect(bad((c) => ({ ...c, deployment: { ...c.deployment, token: '0x0000000000000000000000000000000000000001' } }))).toThrow(/differs from network.money.token/);
    expect(bad((c) => ({ ...c, network: { ...c.network, money: { ...c.network.money, decimals: 1 } } }))).toThrow(/money.decimals/);
    expect(bad((c) => ({ ...c, version: 2 }))).toThrow(/version/);
    expect(bad((c) => ({ ...c, deployment: { ...c.deployment, verifiers: undefined } }))).toThrow(/verifiers/);
    expect(bad((c) => ({ ...c, deployment: { ...c.deployment, verifiers: { sigma: c.deployment.verifiers.sigma } } }))).toThrow(/verifiers.shuffle/);
    expect(bad((c) => ({ ...c, network: { ...c.network, rpcUrls: [] } }))).toThrow(/rpcUrls/);
    expect(bad((c) => ({ ...c, deployment: { ...c.deployment, core: '0x1234' } }))).toThrow(/deployment.core/);
  });
});

describe('built-in wallet keystore (PBKDF2-HMAC-SHA256 + AES-256-GCM)', () => {
  it('round-trips, rejects a wrong password and a modified backup', async () => {
    const pk = generatePrivateKey();
    const k = await encryptPrivateKey(pk, 'password-123', 1000);
    expect(k.address).toBe(privateKeyToAddress(pk));
    expect(JSON.stringify(k)).not.toContain(pk.slice(2));
    expect(await decryptPrivateKey(k, 'password-123')).toBe(pk);
    await expect(decryptPrivateKey(k, 'password-124')).rejects.toBeInstanceOf(WrongPasswordError);
    // The address is authenticated data: pairing the ciphertext with another address fails.
    await expect(decryptPrivateKey({ ...k, address: privateKeyToAddress(generatePrivateKey()) }, 'password-123')).rejects.toBeInstanceOf(WrongPasswordError);
    const restored = parseBackup(JSON.stringify(k));
    expect(await decryptPrivateKey(restored, 'password-123')).toBe(pk);
  });

  it('defaults to 1,000,000 iterations and validates keys', async () => {
    expect((await import('../wallet/keystore')).KDF_ITERATIONS).toBe(1_000_000);
    expect(() => normalizePrivateKey('0x' + '0'.repeat(64))).toThrow();
    expect(() => normalizePrivateKey('abc')).toThrow();
    expect(normalizePrivateKey('AB'.repeat(32))).toBe(`0x${'ab'.repeat(32)}`);
    await expect(encryptPrivateKey(generatePrivateKey(), 'short')).rejects.toThrow(/8 characters/);
  });
});

describe('invite links (CLIENT §4 decisions)', () => {
  const master = new Uint8Array(32).fill(7);
  const scope = { chainId: 5042002n, core: CORE as `0x${string}` };
  const host = privateKeyToAddress(generatePrivateKey());

  it('link ↔ (tableId, key) in the URL fragment; nothing else parses', () => {
    const key = deriveInviteKey(master, { ...scope, tableId: 9n, host }, 0n).privateKey;
    const link = inviteLink('https://russkiy78.github.io/trust-poker-beta/#/lobby', 9n, key);
    expect(link).toBe(`https://russkiy78.github.io/trust-poker-beta/#/join/9/${key}`);
    expect(parseInviteLink(link)).toEqual({ tableId: 9n, key, mode: 'test' });
    expect(parseInviteLink(`x#/join/9?k=${key.slice(2)}`)).toBeNull();
    expect(parseInviteLink(`x#/join/9/${key.slice(2)}`)).toBeNull();
    expect(parseInviteLink('https://example.com/#/lobby')).toBeNull();
  });

  it('an invite link names its money (CLIENT §1.1); one without it is for test money', () => {
    const key = deriveInviteKey(master, { ...scope, tableId: 9n, host }, 0n).privateKey;
    const link = (page: string) => inviteLink(page, 9n, key);
    expect(link('https://beta.test/app/?money=real#/lobby')).toBe(`https://beta.test/app/?money=real#/join/9/${key}`);
    const mode = (text: string) => parseInviteLink(text)?.mode;
    expect(mode(link('https://beta.test/app/?money=real#/lobby'))).toBe('real');
    expect(mode(link('https://beta.test/app/?lang=ru&money=real'))).toBe('real');
    expect(mode(link('https://beta.test/app/?money=test'))).toBe('test');
    expect(mode(link('https://beta.test/app/'))).toBe('test');
    expect(mode(`Join us (?money=real): ${link('https://beta.test/app/')}`)).toBe('test');
    expect(mode(`Join us: ${link('https://beta.test/app/?money=real')} see you`)).toBe('real');
    // The bare fragment names no page: the network this window is on.
    expect(mode(`#/join/9/${key}`)).toBeNull();
  });

  it('the host finds the current rotation counter from the on-chain inviteSigner', () => {
    const k3 = deriveInviteKey(master, { ...scope, tableId: 4n, host }, 3n);
    expect(inviteSigner(k3.privateKey)).toBe(k3.address);
    expect(currentInviteKey(master, scope, 4n, host, k3.address)).toEqual({ privateKey: k3.privateKey, n: 3n });
    expect(currentInviteKey(master, scope, 5n, host, k3.address, 8)).toBeNull();
  });

  // Regression (live lobby run): after "rotate link" an old link still started a join — grant,
  // gas, chips and the key proof — and only the contract refused it. Now it is refused up front.
  it('an old link no longer matches the rotated inviteSigner', () => {
    const k0 = deriveInviteKey(master, { ...scope, tableId: 4n, host }, 0n);
    const k1 = deriveInviteKey(master, { ...scope, tableId: 4n, host }, 1n);
    expect(inviteKeyMatches(k0.privateKey, k0.address)).toBe(true);
    expect(inviteKeyMatches(k0.privateKey, k0.address.toLowerCase() as `0x${string}`)).toBe(true);
    expect(inviteKeyMatches(k0.privateKey, k1.address)).toBe(false);
  });

  it('closing a table moves the invite signer past every link given out (CLIENT §3)', () => {
    const k0 = deriveInviteKey(master, { ...scope, tableId: 4n, host }, 0n);
    const k2 = deriveInviteKey(master, { ...scope, tableId: 4n, host }, 2n);
    const k3 = deriveInviteKey(master, { ...scope, tableId: 4n, host }, 3n);
    // The next derived key: a later "Rotate link" goes on from n = 3, never back to an old link.
    expect(closingInviteSigner(master, scope, 4n, host, k2.address)).toBe(k3.address);
    expect(currentInviteKey(master, scope, 4n, host, closingInviteSigner(master, scope, 4n, host, k2.address))?.n).toBe(3n);
    // A signer that is not a derived one (another device's scheme): a random key, not n = 0.
    const foreign = privateKeyToAddress(generatePrivateKey());
    const closed = closingInviteSigner(master, scope, 4n, host, foreign);
    expect(closed).not.toBe(k0.address);
    expect(closed).not.toBe(foreign);
    expect(currentInviteKey(master, scope, 4n, host, closed)).toBeNull();
  });

  it('a closed or removed table: its invite is forgotten and it is hidden until listed again (CLIENT §3)', async () => {
    const s = { chainId: 77n, core: CORE as `0x${string}` };
    const key = deriveInviteKey(master, { ...s, tableId: 6n, host }, 0n).privateKey;
    await saveInvite(s, 6n, key);
    await saveInvite(s, 7n, key);
    expect(Object.keys(await forgetInvite(s, 6n))).toEqual(['7']);
    expect(await setTableHidden(s, 6n, true)).toEqual(['6']);
    expect(await setTableHidden(s, 6n, true)).toEqual(['6']);
    expect(await loadHiddenTables(s)).toEqual(['6']);
    // Another core or chain has its own lists.
    expect(await loadHiddenTables({ ...s, chainId: 78n })).toEqual([]);
    expect(await setTableHidden(s, 6n, false)).toEqual([]);
    expect(await loadHiddenTables(s)).toEqual([]);
  });
});

describe('diagnostics (TESTER_GUIDE §8)', () => {
  it('never contains keys, the master secret, grant signatures or invite keys', () => {
    const ownerKey = generatePrivateKey();
    const master = crypto.getRandomValues(new Uint8Array(32));
    const session = deriveSessionKey(master, { chainId: 5042002n, core: CORE, owner: privateKeyToAddress(ownerKey) }, 0n);
    const invite = deriveInviteKey(master, { chainId: 5042002n, core: CORE, tableId: 1n, host: privateKeyToAddress(ownerKey) }, 0n);
    const grantSig = `0x${'cd'.repeat(65)}`;
    const log = new ClientLog();
    // Even if a secret slipped into a log line, the 64-hex mask catches it.
    log.add('info', `debug ${ownerKey}`);
    log.add('error', `join failed`);
    const txHash = `0x${'ef'.repeat(32)}`;
    log.tx(txHash, 'join', 'success');
    const text = buildDiagnostics({
      config: parseConfig(goodConfig()),
      userAgent: 'test',
      shell: 'web',
      proverMode: 'web worker',
      rpcInUse: ['https://testnet-rpc.plasma.to'],
      owner: privateKeyToAddress(ownerKey),
      session: session.address,
      walletKind: 'builtin',
      openTable: '1',
      tables: ['table 1: state 4'],
      log,
    });
    for (const secret of [ownerKey, session.privateKey, bytesToHex(master), invite.privateKey]) {
      expect(text.toLowerCase()).not.toContain(secret.slice(2).toLowerCase());
    }
    expect(text).not.toContain(grantSig.slice(2, 40));
    expect(text).toContain(txHash);
    // No other private-key-like 64-hex strings remain.
    expect(text.replace(txHash, '').match(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)).toBeNull();
    expect(maskLongHex(`a ${ownerKey} b`, new Set())).toBe('a 0x<64 hex masked> b');
  });

  // A custom RPC URL may carry an API key in its path or query.
  it('masks path and query of custom RPC URLs, keeps config URLs', () => {
    const cfg = parseConfig(goodConfig());
    const custom = 'https://testnet.example-rpc.com/v2/sk_live_ABCDEF123456';
    const log = new ClientLog();
    log.rpcError(`quorum: ${custom}: values differ`);
    log.add('error', `${custom}?apikey=XYZ987 failed`);
    log.add('info', 'creds https://user:pa55@node.example.org/ and wss://ws.example.org/key/abc');
    const text = buildDiagnostics({
      config: cfg,
      userAgent: 'test',
      shell: 'web',
      proverMode: 'web worker',
      rpcInUse: [cfg.network.rpcUrls[0]!, custom],
      owner: null,
      session: null,
      walletKind: null,
      openTable: null,
      log,
    });
    for (const secret of ['sk_live_ABCDEF123456', 'XYZ987', 'pa55', 'key/abc']) expect(text).not.toContain(secret);
    expect(text).toContain('https://testnet.example-rpc.com/<masked>: values differ');
    expect(text).toContain(`in use: ${cfg.network.rpcUrls[0]} → https://testnet.example-rpc.com/<masked>`);
    expect(text).toContain(`rpc list: ${cfg.network.rpcUrls.join(', ')}`);
    expect(text).toContain(`verifiers: sigma ${cfg.deployment.verifiers.sigma}`);
    // Unit cases: public prefixes, a look-alike host, a bare origin.
    const pub = ['https://rpc.example.org', 'https://cdn.example.org/beta/'];
    expect(maskUrls('https://rpc.example.org', pub)).toBe('https://rpc.example.org');
    expect(maskUrls('a https://cdn.example.org/beta/assets/app.js b', pub)).toBe('a https://cdn.example.org/beta/assets/app.js b');
    expect(maskUrls('https://rpc.example.org.evil.com/key', pub)).toBe('https://rpc.example.org.evil.com/<masked>');
    expect(maskUrls('see https://node.example.org.', pub)).toBe('see https://node.example.org.');
    expect(maskUrls('http://127.0.0.1:8545/?token=1', pub)).toBe('http://127.0.0.1:8545/<masked>');
  });
});

describe('event decoding', () => {
  const ev = (eventName: string, args: Record<string, unknown>) => ({ eventName, args: { tableId: 1n, ...args } }) as unknown as Log;
  const logs = [
    ev('HandStarted', { handId: 5n, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 }),
    ev('StateChanged', { handId: 5n, state: 4, street: 0, deadline: 10n }),
    ev('ActionTaken', { handId: 5n, seat: 0, action: 3, streetTotal: 30n, timedOut: false }),
    ev('StateChanged', { handId: 5n, state: 4, street: 1, deadline: 20n }),
    ev('ActionTaken', { handId: 5n, seat: 1, action: 1, streetTotal: 0n, timedOut: false }),
    ev('CardRevealed', { handId: 5n, deckIndex: 5, cardId: 52 }),
    ev('CardRevealed', { handId: 5n, deckIndex: 0, cardId: 13 }),
    ev('CardRevealed', { handId: 5n, deckIndex: 2, cardId: 26 }),
    ev('PotAwarded', { handId: 5n, level: 0, amount: 60n, winners: [0] }),
    ev('HandEnded', { handId: 5n, outcome: 0 }),
  ];
  it('maps logs to the UI events and derives the result, shown hands and round actions', () => {
    const events = toPokerEvents(logs);
    expect(events).toHaveLength(10);
    expect(roundActions(events)).toEqual({ 1: { action: 1, total: 0n, timedOut: false } });
    expect(revealedHoles(events)).toEqual({ 0: [13, 26] });
    const r = handResult(events)!;
    expect(r.board).toEqual([52, 0, 0, 0, 0]);
    expect(r.awards).toEqual([{ level: 0, amount: 60n, winners: [0] }]);
    expect(r.shown).toEqual({ 0: [13, 26] });
    expect(handResult(events.slice(0, 5))).toBeNull();
  });

  it('PenaltiesShared becomes per-seat shares in the hand result', () => {
    const cancelled = [
      ev('HandStarted', { handId: 7n, roster: [0, 1, 2], buttonSeat: 0, sbSeat: 1, bbSeat: 2 }),
      ev('OffenderPenalized', { handId: 7n, seat: 2, penalty: 11n, strikes: 1, folded: false }),
      ev('PenaltiesShared', { handId: 7n, amount: 11n, seats: [1n, 0n] }),
      ev('HandEnded', { handId: 7n, outcome: 2 }),
    ];
    const events = toPokerEvents(cancelled);
    expect(events[2]).toEqual({ type: 'PenaltiesShared', handId: 7n, amount: 11n, seats: [1, 0] });
    const r = handResult(events)!;
    expect(r.shares).toEqual([
      { seat: 1, amount: 6n },
      { seat: 0, amount: 5n },
    ]);
    expect(r.penaltiesReturned).toBe(0n);
  });

  it('PenaltiesReturned and a burned FrozenSettled reach the hand result (PROTOCOL §10.4, §8.12)', () => {
    const voided = [
      ev('HandStarted', { handId: 8n, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 }),
      ev('OffenderPenalized', { handId: 8n, seat: 0, penalty: 50n, strikes: 1, folded: true }),
      ev('OffenderPenalized', { handId: 8n, seat: 1, penalty: 50n, strikes: 1, folded: true }),
      ev('FrozenSettled', { handId: 8n, seat: 1, amount: 30n, burned: true }),
      ev('PenaltiesReturned', { handId: 8n, amount: 100n, seats: [0n, 1n] }),
      ev('HandEnded', { handId: 8n, outcome: 4 }),
    ];
    const events = toPokerEvents(voided);
    expect(events[4]).toEqual({ type: 'PenaltiesReturned', handId: 8n, amount: 100n, seats: [0, 1] });
    const r = handResult(events)!;
    expect(r.penaltiesReturned).toBe(100n);
    expect(r.shares).toEqual([]);
    expect(r.frozen).toEqual([{ seat: 1, amount: 30n, burned: true }]);
  });

  it('HandStarted.posters (roster bits) become seats; no bits, no posters', () => {
    const [e] = toPokerEvents([ev('HandStarted', { handId: 6n, roster: [1, 3, 4, 5], buttonSeat: 3, sbSeat: 5, bbSeat: 1, posters: 0b0100 })]);
    expect(e).toMatchObject({ type: 'HandStarted', posters: [4] });
    expect(toPokerEvents(logs)[0]).toMatchObject({ type: 'HandStarted', posters: [] });
  });
});

describe('repeated StateChanged(Bet, street) (the core re-arms the deadline per player to act)', () => {
  const ev = (eventName: string, args: Record<string, unknown>) => ({ eventName, args: { tableId: 1n, handId: 7n, ...args } }) as unknown as Log;
  const logs = [
    ev('HandStarted', { roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 }),
    ev('StateChanged', { state: 4, street: 1, deadline: 10n }),
    ev('ActionTaken', { seat: 1, action: 3, streetTotal: 40n, timedOut: false }),
    ev('StateChanged', { state: 4, street: 1, deadline: 20n }),
    ev('ActionTaken', { seat: 0, action: 3, streetTotal: 120n, timedOut: false }),
    ev('StateChanged', { state: 4, street: 1, deadline: 30n }),
  ];
  it('keeps every action of the round and prints one street header; the first raise is a bet', async () => {
    const events = toPokerEvents(logs);
    expect(roundActions(events)).toEqual({ 1: { action: 3, total: 40n, timedOut: false }, 0: { action: 3, total: 120n, timedOut: false } });
    const { logEntries } = await import('../ui/table/SidePanel');
    const entries = logEntries(events, { sb: 5n, bb: 10n });
    expect(entries.filter((e) => e.key === 'log.state.bet')).toHaveLength(1);
    expect(entries.filter((e) => e.key === 'log.bet').map((e) => e.who)).toEqual([1]);
    expect(entries.filter((e) => e.key === 'log.raise').map((e) => e.who)).toEqual([0]);
  });
});

describe('a new deck with a folded holder (PROTOCOL §9)', () => {
  const ev = (eventName: string, args: Record<string, unknown>) => ({ eventName, args: { tableId: 1n, handId: 8n, ...args } }) as unknown as Log;
  // Seat 3 folds on the flop; seat 2 misses the turn; seats 0, 1 and the folded 3 hold the new deck.
  const logs = [
    ev('HandStarted', { roster: [0, 1, 2, 3], buttonSeat: 0, sbSeat: 1, bbSeat: 2 }),
    ev('StateChanged', { state: 4, street: 1, deadline: 10n }),
    ev('ActionTaken', { seat: 3, action: 0, streetTotal: 0n, timedOut: false }),
    ev('StateChanged', { state: 5, street: 2, deadline: 20n }),
    ev('OffenderPenalized', { seat: 2, penalty: 50n, strikes: 1, folded: true }),
    ev('RedealStarted', { deckGen: 1, holders: [0, 1, 3], J: {} }),
    ev('StateChanged', { state: 9, street: 2, deadline: 30n }),
    ev('HolesReencrypted', { seat: 3, deckGen: 1, holeH1: [], holeH2: [] }),
    ev('HolesReencrypted', { seat: 0, deckGen: 1, holeH1: [], holeH2: [] }),
    ev('HolesReencrypted', { seat: 1, deckGen: 1, holeH1: [], holeH2: [] }),
    ev('RedealRound', { round: 0, deckGen: 1, deck: [] }),
    ev('RedealRound', { round: 1, deckGen: 1, deck: [] }),
    ev('RedealRound', { round: 2, deckGen: 1, deck: [] }),
    ev('Blinded', { seat: 3, candidates: [0, 1] }),
    ev('Opened', { seat: 3, candidates: [0, 1] }),
  ];
  it('decodes the re-encryptions and logs them per holder; the shuffle rounds name every holder in roster order', async () => {
    const events = toPokerEvents(logs);
    expect(events.filter((e) => e.type === 'HolesReencrypted')).toEqual([
      { type: 'HolesReencrypted', handId: 8n, deckGen: 1, seat: 3 },
      { type: 'HolesReencrypted', handId: 8n, deckGen: 1, seat: 0 },
      { type: 'HolesReencrypted', handId: 8n, deckGen: 1, seat: 1 },
    ]);
    const { logEntries } = await import('../ui/table/SidePanel');
    const entries = logEntries(events, { sb: 5n, bb: 10n });
    expect(entries.find((e) => e.key === 'log.redealFolded')?.vars).toEqual({ n: 3, k: 2 });
    expect(entries.filter((e) => e.key === 'log.redeal')).toHaveLength(0);
    expect(entries.filter((e) => e.key === 'log.reencrypted').map((e) => e.who)).toEqual([3, 0, 1]);
    // Every holder shuffles, the folded seat 3 too (PROTOCOL §9.2).
    expect(entries.filter((e) => e.key === 'log.redealRound').map((e) => e.who)).toEqual([0, 1, 3]);
    expect(entries.filter((e) => e.key === 'log.blinded' || e.key === 'log.opened').map((e) => e.who)).toEqual([3, 3]);
  });
  it('without a folded holder the plain line', async () => {
    const { logEntries } = await import('../ui/table/SidePanel');
    const plain = toPokerEvents(logs.filter((l) => !((l as unknown as { args: { seat?: number } }).args.seat === 3)));
    const fixed = plain.map((e) => (e.type === 'RedealStarted' ? { ...e, holders: [0, 1] } : e));
    expect(logEntries(fixed, { sb: 5n, bb: 10n }).find((e) => e.key === 'log.redeal')?.vars).toEqual({ n: 2 });
  });
});

describe('browser wallet chain switch (TESTER_GUIDE §2)', () => {
  it('switches, and on 4902 adds the network from config.json (first RPC URL, gas token, explorer)', async () => {
    const calls: { method: string; params?: unknown }[] = [];
    const provider = {
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        calls.push({ method, params });
        if (method === 'eth_chainId') return '0x1';
        if (method === 'wallet_switchEthereumChain') throw Object.assign(new Error('unknown chain'), { code: 4902 });
        return null;
      },
    };
    await ensureChain(provider as never, parseConfig(goodConfig()));
    const add = calls.find((c) => c.method === 'wallet_addEthereumChain')!;
    expect(add.params).toEqual([
      {
        chainId: '0x2612',
        chainName: 'Plasma Testnet',
        nativeCurrency: { name: 'XPL', symbol: 'XPL', decimals: 18 },
        rpcUrls: ['https://testnet-rpc.plasma.to'],
        blockExplorerUrls: ['https://testnet.plasmascan.to'],
      },
    ]);
  });
});

describe('production config.json from scripts/publish-beta.sh', () => {
  // The same object publish-beta.sh writes (scripts/lib/networks.mjs makeConfig).
  it('parses the config of a network profile, also one whose gas token is the dollar token', () => {
    const plasma = loadNetwork('plasma-testnet');
    // A synthetic chain whose gas token is its dollar token (money.sharesNativeBalance).
    const shared = { ...plasma, id: 'dollar-gas-testnet', chainId: 424242, nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 }, money: { ...plasma.money, sharesNativeBalance: true } };
    for (const profile of [plasma, shared]) {
      const c = parseConfig(JSON.parse(JSON.stringify(configFor(profile))));
      expect(c.network.id).toBe(profile.id);
      expect(c.deployment.verifiers.sigma).toBe('0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6');
    }
    expect(parseConfig(configFor('plasma-testnet')).network.money.sharesNativeBalance).toBe(false);
    expect(parseConfig(configFor(shared)).network.money.sharesNativeBalance).toBe(true);
  });

  it('the published config carries the lobby chat of networks/shared/chat.json', () => {
    chat = readChat();
    try {
      const c = parseConfig(JSON.parse(JSON.stringify(configFor('plasma-testnet'))));
      expect(c.chat?.channel).toBe('trust-poker-lobby');
      expect(c.chat?.relays.length).toBeGreaterThanOrEqual(2);
      expect(c.chat?.relays.every((r) => r.startsWith('wss://'))).toBe(true);
      // The lobby of real money talks on a channel of its own, over the same relays.
      expect(readChat({ real: true })).toEqual({ relays: c.chat?.relays, channel: 'trust-poker-lobby-real' });
    } finally {
      chat = undefined;
    }
  });

  it('the table chat address is required; a record without it is refused', () => {
    expect(parseConfig(goodConfig()).deployment.tableChat).toBe('0x0165878A594ca255338adfa4d48449f69242Eb8F');
    const c = goodConfig();
    delete c.deployment.tableChat;
    expect(() => parseConfig(c)).toThrow(/tableChat missing/);
    const profile = loadNetwork('plasma-testnet');
    expect(() => makeConfig({ profile, deployment: { chainId: profile.chainId, token: profile.money.token, verifiers: { sigma: CORE, shuffle: CORE } }, build: { commit: 'x' } })).toThrow(/tableChat/);
  });
});

describe('scripts/verify-deployment.sh (docs/DEPLOYMENT.md A8)', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const tools = ['node', 'forge'].every((b) => fs.existsSync(path.join(root, '.tools/bin', b)));

  // Regression: `$([ "$NAMES" = true ] && echo -names)` in an assignment gave it exit status 1
  // without --names, so `set -e` ended the core's source verification silently (deploy-network.sh
  // --rehearse failed after all its checks had passed).
  it.skipIf(!tools)('without --names it reaches the record check instead of ending silently', () => {
    const record = path.join(root, 'contracts/deployments/no-such-record.json');
    const r = spawnSync('bash', [path.join(root, 'scripts/verify-deployment.sh'), 'plasma-testnet', '--record', record, '--check-only'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no-such-record.json not found');
  });
});

describe('scripts/lib/release-runs.mjs: the Release run a desktop release takes (docs/DEPLOYMENT.md A9)', () => {
  const job = (name: string, conclusion: string) => ({ name, conclusion });
  const ok = [job(VERSION_JOB, 'success'), job('Windows x64', 'success'), job('Linux x86-64', 'success')];

  // Regression (v0.5.16): re-pushing the tag started a second run, cancelled before its jobs ran.
  // publish-release.sh took the newest finished run, that one, and found no installers in it.
  it('a run cancelled before its jobs started cannot supply a release', () => {
    expect(runProblems({ status: 'completed', jobs: [] })).toEqual([`${VERSION_JOB}: missing`, 'no build job succeeded']);
  });

  it('a finished run whose version check and builds succeeded can', () => {
    expect(runProblems({ status: 'completed', jobs: ok })).toEqual([]);
    // a platform cancelled by hand only leaves its installers out
    expect(runProblems({ status: 'completed', jobs: [...ok, job('macOS arm64', 'cancelled')] })).toEqual([]);
  });

  it('a failed job, a version check that did not succeed or an unfinished run cannot', () => {
    expect(runProblems({ status: 'completed', jobs: [...ok, job('macOS arm64', 'failure')] })).toEqual(['macOS arm64: failure']);
    expect(runProblems({ status: 'completed', jobs: [job(VERSION_JOB, 'cancelled'), ...ok.slice(1)] })).toEqual([`${VERSION_JOB}: cancelled`]);
    expect(runProblems({ status: 'in_progress', jobs: [ok[0]!, job('Windows x64', '')] })).toEqual([
      'not finished (in_progress)',
      'Windows x64: not finished',
      'no build job succeeded',
    ]);
  });
});
