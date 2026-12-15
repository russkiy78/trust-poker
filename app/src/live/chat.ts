// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby chat (docs/CLIENT.md §4.3): a RelayPool on the channel of config.json, the messages of the
// last minutes (nothing is stored: relays drop them, this page keeps them only while it is open),
// sending with the owner's chat key. Connected while a lobby is shown, plus a minute.
import {
  BindingCache,
  chatFilter,
  makeChatEvent,
  readChatEvent,
  RelayPool,
  type ChatBinding,
  type ChatKey,
  type NostrEvent,
  type SocketFactory,
} from '@trust-poker/core';
import type { Address } from 'viem';
import type { ChatLine, ChatState } from '../port/port';

export type { ChatLine, ChatState };

export const CHAT_OFF: ChatState = { enabled: false, connected: 0, relays: 0, lines: [] };

/** The sender: chat key and, on demand, the owner wallet's binding of it. */
export interface ChatIdentity {
  owner: Address;
  key: ChatKey;
  binding(): Promise<ChatBinding>;
}

/** Thrown by `send` when the previous message left less than SEND_GAP_MS ago. */
export class ChatTooFastError extends Error {
  constructor() {
    super('wait a moment before the next message');
  }
}

const MAX_LINES = 200;
/** Connections stay this long after the last lobby closed (switching screens does not reconnect). */
const LINGER_MS = 60_000;
/** At most one message per this interval from this client (relays rate-limit, too). */
export const SEND_GAP_MS = 2_000;

export interface ChatHooks {
  changed(): void;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  now?: () => number;
  socket?: SocketFactory;
}

export class LobbyChat {
  private readonly pool: RelayPool;
  private readonly cache = new BindingCache();
  private lines: ChatLine[] = [];
  private readonly ids = new Set<string>();
  private watchers = 0;
  private linger: ReturnType<typeof setTimeout> | null = null;
  private lastSend = 0;
  /** Chat keys of this account (lines with them are "mine"). */
  private readonly myKeys = new Set<string>();

  constructor(
    readonly cfg: { relays: readonly string[]; channel: string },
    private readonly hooks: ChatHooks,
  ) {
    this.pool = new RelayPool({
      urls: cfg.relays,
      filter: () => chatFilter(cfg.channel, Math.floor(this.now() / 1000)),
      onEvent: (e) => void this.receive(e),
      onStatus: () => hooks.changed(),
      ...(hooks.socket ? { socket: hooks.socket } : {}),
    });
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  /** A lobby is shown (true) or closed (false); counted, so two lobbies keep one connection. */
  watch(on: boolean): void {
    this.watchers = Math.max(0, this.watchers + (on ? 1 : -1));
    if (this.watchers > 0) {
      if (this.linger) clearTimeout(this.linger);
      this.linger = null;
      if (!this.pool.started) {
        this.pool.start();
        this.hooks.log('info', `chat: connecting to ${this.cfg.relays.length} relays`);
      }
    } else if (this.pool.started && !this.linger) {
      this.linger = setTimeout(() => {
        this.linger = null;
        if (this.watchers === 0) this.pool.stop();
      }, LINGER_MS);
    }
  }

  /** Closes the connections now (the port shuts down). */
  close(): void {
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    this.watchers = 0;
    this.pool.stop();
  }

  /** Marks a chat key as this account's (after sign-in on this device). */
  addMyKey(pubkey: string): void {
    if (this.myKeys.has(pubkey)) return;
    this.myKeys.add(pubkey);
    if (this.lines.some((l) => l.pubkey === pubkey && !l.mine)) this.lines = this.lines.map((l) => (l.pubkey === pubkey ? { ...l, mine: true } : l));
  }

  snapshot(): ChatState {
    const st = this.pool.status();
    return { enabled: true, connected: st.filter((s) => s.state === 'open').length, relays: st.length, lines: this.lines };
  }

  /** Relays and their state, for diagnostics (no keys, no messages). */
  diagnostics(): string {
    return this.pool
      .status()
      .map((s) => `${s.url} ${s.state}${s.note ? ` (${s.note})` : ''}`)
      .join('; ');
  }

  /** Sends `text` as `id`'s owner. Resolves when relays answered; the line shows the outcome. */
  async send(text: string, id: ChatIdentity): Promise<void> {
    const now = this.now();
    if (now - this.lastSend < SEND_GAP_MS) throw new ChatTooFastError();
    const binding = await id.binding();
    const e = makeChatEvent({ key: id.key, binding, channel: this.cfg.channel, text, createdAt: Math.floor(now / 1000) });
    this.lastSend = now;
    this.addMyKey(id.key.pubkey);
    const line: ChatLine = { id: e.id, at: now, text: e.content, owner: id.owner.toLowerCase(), pubkey: e.pubkey, mine: true, state: 'sending' };
    this.add(line);
    const r = await this.pool.publish(e);
    this.update(e.id, r.accepted.length > 0 ? 'sent' : 'failed');
    if (!r.accepted.length) this.hooks.log('warn', `chat: no relay accepted the message (${r.rejected.map((x) => `${x.url}: ${x.reason}`).join('; ')})`);
    else if (r.rejected.length) this.hooks.log('info', `chat: ${r.accepted.length}/${r.accepted.length + r.rejected.length} relays accepted (${r.rejected.map((x) => `${x.url}: ${x.reason}`).join('; ')})`);
  }

  private async receive(e: NostrEvent): Promise<void> {
    const m = await readChatEvent(e, this.cfg.channel, this.cache);
    if (!m || this.ids.has(m.id)) return;
    this.add({
      id: m.id,
      at: Math.min(m.createdAt * 1000, this.now()),
      text: m.text,
      owner: m.owner?.toLowerCase() ?? null,
      pubkey: m.pubkey,
      mine: this.myKeys.has(m.pubkey),
      state: 'sent',
    });
  }

  private add(l: ChatLine): void {
    this.ids.add(l.id);
    const lines = [...this.lines, l].sort((a, b) => a.at - b.at);
    while (lines.length > MAX_LINES) this.ids.delete(lines.shift()!.id);
    this.lines = lines;
    this.hooks.changed();
  }

  private update(id: string, state: ChatLine['state']): void {
    this.lines = this.lines.map((l) => (l.id === id ? { ...l, state } : l));
    this.hooks.changed();
  }
}
