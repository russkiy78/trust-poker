// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby chat (docs/CLIENT.md §4.3): Nostr events (NIP-01, BIP-340), the relay pool against fake
// sockets, the chat key, its wallet binding and the message format.
import { createHash } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveSessionKey } from '../protocol/keys';
import { localOwner, masterSecretFrom } from '../wallet/session';
import {
  BindingCache,
  CHAT_KIND,
  CHAT_MAX_CHARS,
  chatFilter,
  chatKeyTypedData,
  deriveChatKey,
  makeChatEvent,
  readChatEvent,
  sanitizeChatText,
  verifyChatBinding,
  type ChatBinding,
} from './lobby';
import { eventId, nostrPublicKey, serializeEvent, signEvent, verifyEvent, type NostrEvent } from './nostr';
import { RelayPool, type SocketLike } from './relay';

const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const ZERO32 = new Uint8Array(32);
const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const other = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const core = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;

describe('Nostr events (NIP-01)', () => {
  it('signs with BIP-340: test vector 0 of the BIP (secret key 3, aux 0, message 0)', async () => {
    const { schnorr } = await import('@noble/curves/secp256k1.js');
    const sk = hex('0000000000000000000000000000000000000000000000000000000000000003');
    expect(nostrPublicKey(sk)).toBe('f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9');
    expect(Buffer.from(schnorr.sign(ZERO32, sk, ZERO32)).toString('hex')).toBe(
      'e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1cE2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0'.toLowerCase(),
    );
  });

  it('the id is sha256 of the compact JSON array; escapes as NIP-01 lists them', () => {
    const e = { pubkey: 'ab'.repeat(32), created_at: 1_700_000_000, kind: 1, tags: [['t', 'x']], content: 'a "quoted"\nline\\ и 🂡' };
    const s = serializeEvent(e);
    expect(s).toBe(`[0,"${'ab'.repeat(32)}",1700000000,1,[["t","x"]],"a \\"quoted\\"\\nline\\\\ и 🂡"]`);
    expect(eventId(e)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
  });

  it('a signed event verifies; any change to it does not', () => {
    const e = signEvent(hex('11'.repeat(32)), { created_at: 1_700_000_000, kind: 25787, tags: [['t', 'c']], content: 'hello' }, ZERO32);
    expect(verifyEvent(e)).toBe(true);
    expect(verifyEvent({ ...e, content: 'hellO' })).toBe(false);
    expect(verifyEvent({ ...e, created_at: e.created_at + 1 })).toBe(false);
    expect(verifyEvent({ ...e, tags: [['t', 'd']] })).toBe(false);
    expect(verifyEvent({ ...e, sig: e.sig.slice(0, -2) + (e.sig.endsWith('00') ? '01' : '00') })).toBe(false);
    const other = signEvent(hex('22'.repeat(32)), { created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content }, ZERO32);
    expect(verifyEvent({ ...e, pubkey: other.pubkey })).toBe(false);
    expect(verifyEvent({ ...e, id: other.id })).toBe(false);
    for (const bad of [null, 'x', { ...e, id: e.id.toUpperCase() }, { ...e, kind: -1 }, { ...e, tags: [[1]] }, { ...e, created_at: 1.5 }]) expect(verifyEvent(bad)).toBe(false);
  });

  it('the chat uses an ephemeral kind (NIP-01: 20000–29999)', () => {
    expect(CHAT_KIND >= 20000 && CHAT_KIND < 30000).toBe(true);
  });
});

describe('chat key and binding', () => {
  it('derives one chat key per owner from S, the same on every network, never the session key', async () => {
    const S = await masterSecretFrom(localOwner(account), 31337n, core);
    const k = deriveChatKey(S, account.address);
    expect(k.pubkey).toBe(nostrPublicKey(k.secretKey));
    expect(deriveChatKey(S, account.address).pubkey).toBe(k.pubkey);
    expect(deriveChatKey(S, other.address).pubkey).not.toBe(k.pubkey);
    expect(Buffer.from(k.secretKey).toString('hex')).not.toBe(deriveSessionKey(S, { chainId: 0n, core: '0x0000000000000000000000000000000000000000', owner: account.address }).privateKey.slice(2));
    // Golden value: the chat key of the anvil dev account (S as in the session golden vectors).
    expect(k.pubkey).toBe(CHAT_PUBKEY_GOLDEN);
  });

  it('the owner signature binds the key; another key, owner or chain does not verify', async () => {
    const S = await masterSecretFrom(localOwner(account), 31337n, core);
    const k = deriveChatKey(S, account.address);
    const signature = await localOwner(account).signTypedData(chatKeyTypedData(9746n, account.address, k.pubkey));
    const b: ChatBinding = { owner: account.address, chainId: 9746n, signature };
    expect(await verifyChatBinding(k.pubkey, b)).toBe(true);
    expect(await verifyChatBinding('ab'.repeat(32), b)).toBe(false);
    expect(await verifyChatBinding(k.pubkey, { ...b, owner: other.address })).toBe(false);
    expect(await verifyChatBinding(k.pubkey, { ...b, chainId: 1n })).toBe(false);
    expect(await verifyChatBinding(k.pubkey, { ...b, signature: '0x1234' })).toBe(false);
  });
});

describe('chat messages', () => {
  const channel = 'trust-poker-test';

  async function keyAndBinding() {
    const S = await masterSecretFrom(localOwner(account), 31337n, core);
    const key = deriveChatKey(S, account.address);
    const signature = await localOwner(account).signTypedData(chatKeyTypedData(31337n, account.address, key.pubkey));
    return { key, binding: { owner: account.address, chainId: 31337n, signature } as ChatBinding };
  }

  it('a bound message names its owner', async () => {
    const { key, binding } = await keyAndBinding();
    const e = makeChatEvent({ key, binding, channel, text: '  Привет,\n лобби!  ', createdAt: 1_700_000_000 });
    expect(verifyEvent(e)).toBe(true);
    expect(e.kind).toBe(CHAT_KIND);
    const m = await readChatEvent(e, channel, new BindingCache());
    expect(m).toEqual({ id: e.id, pubkey: key.pubkey, createdAt: 1_700_000_000, text: 'Привет, лобби!', owner: account.address });
  });

  it('a message without a valid binding is shown without an owner', async () => {
    const { key, binding } = await keyAndBinding();
    const cache = new BindingCache();
    const plain = makeChatEvent({ key, binding: null, channel, text: 'hi', createdAt: 1 });
    expect((await readChatEvent(plain, channel, cache))?.owner).toBeNull();
    // Someone else's binding copied onto another key.
    const thief = { secretKey: hex('33'.repeat(32)), pubkey: nostrPublicKey(hex('33'.repeat(32))) };
    const stolen = makeChatEvent({ key: thief, binding, channel, text: 'I am the owner', createdAt: 1 });
    expect((await readChatEvent(stolen, channel, cache))?.owner).toBeNull();
  });

  it('ignores other channels, other kinds, empty and over-long messages', async () => {
    const { key, binding } = await keyAndBinding();
    const cache = new BindingCache();
    expect(await readChatEvent(makeChatEvent({ key, binding, channel: 'elsewhere', text: 'x', createdAt: 1 }), channel, cache)).toBeNull();
    const other: NostrEvent = signEvent(key.secretKey, { kind: 1, created_at: 1, tags: [['t', channel]], content: 'x' });
    expect(await readChatEvent(other, channel, cache)).toBeNull();
    const empty = signEvent(key.secretKey, { kind: CHAT_KIND, created_at: 1, tags: [['t', channel]], content: ' \u200B ' });
    expect(await readChatEvent(empty, channel, cache)).toBeNull();
    const long = signEvent(key.secretKey, { kind: CHAT_KIND, created_at: 1, tags: [['t', channel]], content: 'a'.repeat(CHAT_MAX_CHARS + 1) });
    expect(await readChatEvent(long, channel, cache)).toBeNull();
    expect(() => makeChatEvent({ key, binding, channel, text: '\n\t ', createdAt: 1 })).toThrow('empty');
  });

  it('cleans text: invisible and direction characters, line breaks, length', () => {
    expect(sanitizeChatText('a\u202Egnp.exe\u202C b')).toBe('agnp.exe b');
    expect(sanitizeChatText('x\u200By\uFEFFz\u2066w\u2069')).toBe('xyzw');
    expect(sanitizeChatText('line1\r\nline2\t\tend')).toBe('line1 line2 end');
    expect(sanitizeChatText('ctrl\u0007\u009bchars')).toBe('ctrlchars');
    expect(sanitizeChatText('family 👨\u200D👩\u200D👧 ok')).toBe('family 👨\u200D👩\u200D👧 ok');
    expect(sanitizeChatText('lone \uD800 surrogate')).toBe('lone surrogate');
    expect(sanitizeChatText('e\u0301')).toBe('\u00E9');
    const long = sanitizeChatText('я'.repeat(500));
    expect(Array.from(long).length).toBe(CHAT_MAX_CHARS);
  });

  it('subscribes to our kind and channel for the last five minutes', () => {
    expect(chatFilter('c', 1_000_000)).toEqual({ kinds: [CHAT_KIND], '#t': ['c'], since: 1_000_000 - 300 });
  });
});

// ------------------------------------------------------------------ relay pool

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  get subId(): string {
    const req = this.sent.find((m) => Array.isArray(m) && m[0] === 'REQ') as unknown[];
    return req[1] as string;
  }
}

function makePool(urls = ['wss://a.example', 'wss://b.example']) {
  const sockets: FakeSocket[] = [];
  const events: [NostrEvent, string][] = [];
  const pool = new RelayPool({
    urls,
    filter: () => ({ kinds: [CHAT_KIND], '#t': ['c'], since: 5 }),
    onEvent: (e, r) => events.push([e, r]),
    socket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    backoffMs: [100, 1000],
    publishTimeoutMs: 500,
  });
  return { pool, sockets, events };
}

const ev = (content: string, sk = '44'.repeat(32)) => signEvent(hex(sk), { kind: CHAT_KIND, created_at: 10, tags: [['t', 'c']], content }, ZERO32);

describe('relay pool', () => {
  afterEach(() => vi.useRealTimers());

  it('subscribes on open and delivers each valid event once across relays', () => {
    const { pool, sockets, events } = makePool();
    pool.start();
    expect(sockets.map((s) => s.url)).toEqual(['wss://a.example', 'wss://b.example']);
    sockets.forEach((s) => s.open());
    expect(sockets[0]!.sent[0]).toEqual(['REQ', sockets[0]!.subId, { kinds: [CHAT_KIND], '#t': ['c'], since: 5 }]);
    const e = ev('hi');
    sockets[0]!.receive(['EVENT', sockets[0]!.subId, e]);
    sockets[1]!.receive(['EVENT', sockets[1]!.subId, e]);
    sockets[0]!.receive(['EVENT', 'someone-else', ev('other sub')]);
    sockets[0]!.receive(['EVENT', sockets[0]!.subId, { ...ev('forged'), content: 'changed' }]);
    sockets[0]!.receive(['EOSE', sockets[0]!.subId]);
    sockets[0]!.onmessage?.({ data: 'not json' });
    expect(events.map(([x, r]) => [x.content, r])).toEqual([['hi', 'wss://a.example']]);
    expect(pool.status().map((s) => s.state)).toEqual(['open', 'open']);
    pool.stop();
  });

  it('publishes to open relays and reports OKs, refusals and silence', async () => {
    vi.useFakeTimers();
    const { pool, sockets, events } = makePool(['wss://a.example', 'wss://b.example', 'wss://c.example']);
    pool.start();
    sockets[0]!.open();
    sockets[1]!.open(); // c stays connecting
    const e = ev('mine');
    const p = pool.publish(e);
    expect(sockets[0]!.sent.at(-1)).toEqual(['EVENT', e]);
    sockets[0]!.receive(['OK', e.id, true, '']);
    sockets[1]!.receive(['OK', e.id, false, 'rate-limited: slow down']);
    const r = await p;
    expect(r.accepted).toEqual(['wss://a.example']);
    expect(r.rejected).toEqual([
      { url: 'wss://b.example', reason: 'rate-limited: slow down' },
      { url: 'wss://c.example', reason: 'not connected' },
    ]);
    expect(pool.status()[1]!.note).toBe('rate-limited: slow down');
    // Our own event coming back from a relay is not delivered again.
    sockets[0]!.receive(['EVENT', sockets[0]!.subId, e]);
    expect(events).toEqual([]);
    const p2 = pool.publish(ev('nobody answers'));
    await vi.advanceTimersByTimeAsync(600);
    expect((await p2).rejected.map((x) => x.reason)).toEqual(['timeout', 'timeout', 'not connected']);
    pool.stop();
  });

  it('reconnects with backoff and subscribes again; stop ends it', async () => {
    vi.useFakeTimers();
    const { pool, sockets } = makePool(['wss://a.example']);
    pool.start();
    sockets[0]!.open();
    const pending = pool.publish(ev('in flight'));
    sockets[0]!.drop();
    expect((await pending).rejected[0]!.reason).toBe('connection closed');
    expect(pool.status()[0]!.state).toBe('closed');
    await vi.advanceTimersByTimeAsync(99);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]).toEqual(['REQ', sockets[1]!.subId, { kinds: [CHAT_KIND], '#t': ['c'], since: 5 }]);
    // A relay that ends the subscription is left and joined again later.
    sockets[1]!.receive(['CLOSED', sockets[1]!.subId, 'error: shutting down']);
    expect(sockets[1]!.closed).toBe(true);
    sockets[1]!.drop();
    await vi.advanceTimersByTimeAsync(100);
    expect(sockets).toHaveLength(3);
    pool.stop();
    expect(sockets[2]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(3);
  });
});

/** Golden value: a change means the chat key derivation changed. */
const CHAT_PUBKEY_GOLDEN = '7f92906443682725ca0376ad0f7cd980e50fb69248c27043248f8e39e2427d98';
