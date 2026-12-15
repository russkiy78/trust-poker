// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby chat of the app (docs/CLIENT.md §4.3) against fake relay sockets: receiving, the owner's
// binding, sending and its outcome, rate limit, connecting only while a lobby is shown.
import { chatKeyTypedData, deriveChatKey, localOwner, makeChatEvent, type ChatBinding, type SocketLike } from '@trust-poker/core';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatTooFastError, LobbyChat, SEND_GAP_MS, type ChatIdentity } from './chat';

const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const CHANNEL = 'test-lobby';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[][] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  send(d: string) {
    this.sent.push(JSON.parse(d) as unknown[]);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  get subId() {
    return this.sent.find((m) => m[0] === 'REQ')![1] as string;
  }
}

async function identity(acc = account, chainId = 9746n) {
  const master = new Uint8Array(32).fill(acc === account ? 7 : 9);
  const key = deriveChatKey(master, acc.address);
  const signature = await localOwner(acc).signTypedData(chatKeyTypedData(chainId, acc.address, key.pubkey));
  const binding: ChatBinding = { owner: acc.address, chainId, signature };
  const asked = { n: 0 };
  const id: ChatIdentity = {
    owner: acc.address,
    key,
    binding: async () => {
      asked.n++;
      return binding;
    },
  };
  return { id, key, binding, asked };
}

function setup() {
  let now = 1_800_000_000_000;
  const sockets: FakeSocket[] = [];
  const changed = vi.fn();
  const logs: string[] = [];
  const chat = new LobbyChat(
    { relays: ['wss://a.example', 'wss://b.example'], channel: CHANNEL },
    {
      changed,
      log: (_l, m) => logs.push(m),
      now: () => now,
      socket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    },
  );
  return { chat, sockets, changed, logs, tick: (ms: number) => (now += ms), now: () => now };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('lobby chat (CLIENT §4.3)', () => {
  afterEach(() => vi.useRealTimers());

  it('connects while a lobby is shown and asks for the last five minutes of the channel', () => {
    const { chat, sockets, now } = setup();
    expect(chat.snapshot()).toMatchObject({ enabled: true, connected: 0, relays: 2, lines: [] });
    expect(sockets).toHaveLength(0);
    chat.watch(true);
    sockets.forEach((s) => s.open());
    expect(sockets[0]!.sent[0]).toEqual(['REQ', sockets[0]!.subId, { kinds: [25787], '#t': [CHANNEL], since: Math.floor(now() / 1000) - 300 }]);
    expect(chat.snapshot().connected).toBe(2);
    chat.close();
  });

  it('shows messages with the verified owner, strangers without one, oldest first, each once', async () => {
    const { chat, sockets } = setup();
    chat.watch(true);
    sockets.forEach((s) => s.open());
    const me = await identity();
    const other = await identity(stranger);
    const later = makeChatEvent({ key: me.key, binding: me.binding, channel: CHANNEL, text: 'second', createdAt: 1_799_999_990 });
    const earlier = makeChatEvent({ key: other.key, binding: null, channel: CHANNEL, text: 'first', createdAt: 1_799_999_900 });
    // A message copying our binding onto another key loses the owner.
    const forged = makeChatEvent({ key: other.key, binding: me.binding, channel: CHANNEL, text: 'I am him', createdAt: 1_799_999_950 });
    for (const e of [later, earlier, forged]) {
      sockets[0]!.receive(['EVENT', sockets[0]!.subId, e]);
      sockets[1]!.receive(['EVENT', sockets[1]!.subId, e]);
    }
    await flush();
    const lines = chat.snapshot().lines;
    expect(lines.map((l) => [l.text, l.owner])).toEqual([
      ['first', null],
      ['I am him', null],
      ['second', account.address.toLowerCase()],
    ]);
    expect(lines.every((l) => !l.mine && l.state === 'sent')).toBe(true);
    // After sign-in on this device, the account's own lines are marked.
    chat.addMyKey(me.key.pubkey);
    expect(chat.snapshot().lines.map((l) => l.mine)).toEqual([false, false, true]);
    chat.close();
  });

  it('sends with the binding, shows the line at once and its outcome; one message per two seconds', async () => {
    const { chat, sockets, tick, logs } = setup();
    chat.watch(true);
    sockets.forEach((s) => s.open());
    const me = await identity();
    const p = chat.send('  hello\nlobby ', me.id);
    await flush();
    expect(me.asked.n).toBe(1);
    const sent = sockets[0]!.sent.at(-1)!;
    expect(sent[0]).toBe('EVENT');
    const e = sent[1] as { id: string; content: string; tags: string[][] };
    expect(e.content).toBe('hello lobby');
    expect(e.tags).toContainEqual(['tp-owner', account.address.toLowerCase(), '9746', me.binding.signature.toLowerCase()]);
    expect(chat.snapshot().lines).toMatchObject([{ text: 'hello lobby', mine: true, state: 'sending', owner: account.address.toLowerCase() }]);
    sockets[0]!.receive(['OK', e.id, true, '']);
    sockets[1]!.receive(['OK', e.id, false, 'rate-limited: slow down']);
    await p;
    expect(chat.snapshot().lines[0]!.state).toBe('sent');
    expect(logs.at(-1)).toContain('1/2 relays accepted');
    // Echo from a relay does not duplicate it.
    sockets[1]!.receive(['EVENT', sockets[1]!.subId, e]);
    await flush();
    expect(chat.snapshot().lines).toHaveLength(1);

    tick(SEND_GAP_MS - 1);
    await expect(chat.send('again', me.id)).rejects.toBeInstanceOf(ChatTooFastError);
    tick(1);
    const p2 = chat.send('refused everywhere', me.id);
    await flush();
    const e2 = sockets[0]!.sent.at(-1)![1] as { id: string };
    sockets[0]!.receive(['OK', e2.id, false, 'blocked: no']);
    sockets[1]!.receive(['OK', e2.id, false, 'blocked: no']);
    await p2;
    expect(chat.snapshot().lines.at(-1)).toMatchObject({ text: 'refused everywhere', state: 'failed' });
    expect(logs.at(-1)).toContain('no relay accepted');
    chat.close();
  });

  it('stays connected for a minute after the last lobby closed, then disconnects', async () => {
    vi.useFakeTimers();
    const { chat, sockets } = setup();
    chat.watch(true);
    chat.watch(true);
    sockets.forEach((s) => s.open());
    chat.watch(false);
    chat.watch(false);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(sockets.some((s) => s.closed)).toBe(false);
    chat.watch(true); // back to the lobby in time: nothing reconnects
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(2);
    chat.watch(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets.every((s) => s.closed)).toBe(true);
    expect(chat.snapshot().connected).toBe(0);
  });
});
