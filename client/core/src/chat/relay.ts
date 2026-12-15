// SPDX-License-Identifier: MIT OR Apache-2.0
// A pool of Nostr relays (NIP-01 wire protocol over WebSocket) for the lobby chat (docs/CLIENT.md
// §4.3): one subscription per relay, events checked (id, signature) and de-duplicated across
// relays, publishing to every open relay, reconnects with backoff. No relay is trusted: any of
// them may drop, delay or refuse events, so the chat works while one of them does.
import { verifyEvent, type NostrEvent } from './nostr';

/** The part of the browser's WebSocket the pool uses (tests pass a fake). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

/** NIP-01 filter (the subset the chat uses). */
export interface NostrFilter {
  kinds?: number[];
  authors?: string[];
  '#t'?: string[];
  since?: number;
  limit?: number;
}

export type RelayState = 'connecting' | 'open' | 'closed';

export interface RelayStatus {
  url: string;
  state: RelayState;
  /** The relay's last NOTICE / CLOSED / OK-false message or connection error ('' = none). */
  note: string;
}

export interface PublishResult {
  /** Relays that answered OK true. */
  accepted: string[];
  /** Relays that refused, timed out or were not open, with the reason. */
  rejected: { url: string; reason: string }[];
}

export interface RelayPoolOptions {
  urls: readonly string[];
  /** The subscription's filter, asked for on every (re)connect (so `since` can move forward). */
  filter: () => NostrFilter;
  /** A new, valid event (each id once across all relays). */
  onEvent: (e: NostrEvent, relay: string) => void;
  /** Some relay's state or note changed. */
  onStatus?: () => void;
  /** Default: the global WebSocket. */
  socket?: SocketFactory;
  /** Reconnect delays in milliseconds; the last one repeats. */
  backoffMs?: readonly number[];
  /** How long publish waits for a relay's OK. */
  publishTimeoutMs?: number;
}

const OPEN = 1;
const SEEN_MAX = 4000;
const DEFAULT_BACKOFF = [1_000, 3_000, 10_000, 30_000, 60_000] as const;

const randomSubId = (): string => `tp${Math.random().toString(36).slice(2, 12)}`;

interface Relay {
  url: string;
  ws: SocketLike | null;
  state: RelayState;
  note: string;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  subId: string;
  /** Publishes waiting for this relay's OK, by event id. */
  pending: Map<string, (ok: boolean, reason: string) => void>;
}

export class RelayPool {
  private readonly relays: Relay[];
  private running = false;
  /** Event ids already delivered (or published by us), oldest first. */
  private readonly seen = new Set<string>();

  constructor(private readonly o: RelayPoolOptions) {
    this.relays = [...new Set(o.urls)].map((url) => ({ url, ws: null, state: 'closed', note: '', attempt: 0, timer: null, subId: randomSubId(), pending: new Map() }));
  }

  /** Connects to every relay (idempotent). */
  start(): void {
    if (this.running) return;
    this.running = true;
    for (const r of this.relays) this.connect(r);
  }

  /** Closes every connection and stops reconnecting; pending publishes fail. */
  stop(): void {
    this.running = false;
    for (const r of this.relays) {
      if (r.timer) clearTimeout(r.timer);
      r.timer = null;
      const ws = r.ws;
      r.ws = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close();
        } catch {
          // already closed
        }
      }
      this.fail(r, 'stopped');
      r.state = 'closed';
    }
    this.o.onStatus?.();
  }

  get started(): boolean {
    return this.running;
  }

  status(): RelayStatus[] {
    return this.relays.map((r) => ({ url: r.url, state: r.state, note: r.note }));
  }

  /** Sends `e` to every open relay and waits for their OKs (or the timeout). */
  async publish(e: NostrEvent): Promise<PublishResult> {
    this.markSeen(e.id);
    const timeout = this.o.publishTimeoutMs ?? 6_000;
    const results = await Promise.all(
      this.relays.map(
        (r) =>
          new Promise<{ url: string; ok: boolean; reason: string }>((resolve) => {
            const ws = r.ws;
            if (r.state !== 'open' || !ws || ws.readyState !== OPEN) return resolve({ url: r.url, ok: false, reason: 'not connected' });
            const timer = setTimeout(() => {
              r.pending.delete(e.id);
              resolve({ url: r.url, ok: false, reason: 'timeout' });
            }, timeout);
            r.pending.set(e.id, (ok, reason) => {
              clearTimeout(timer);
              r.pending.delete(e.id);
              resolve({ url: r.url, ok, reason });
            });
            try {
              ws.send(JSON.stringify(['EVENT', e]));
            } catch (err) {
              r.pending.get(e.id)?.(false, (err as Error).message || 'send failed');
            }
          }),
      ),
    );
    return {
      accepted: results.filter((x) => x.ok).map((x) => x.url),
      rejected: results.filter((x) => !x.ok).map((x) => ({ url: x.url, reason: x.reason })),
    };
  }

  // ------------------------------------------------------------------ internals

  private connect(r: Relay): void {
    r.timer = null;
    if (!this.running) return;
    let ws: SocketLike;
    try {
      ws = (this.o.socket ?? ((url) => new WebSocket(url) as unknown as SocketLike))(r.url);
    } catch (err) {
      r.note = (err as Error).message || 'cannot connect';
      return this.retry(r);
    }
    r.ws = ws;
    r.state = 'connecting';
    r.subId = randomSubId();
    ws.onopen = () => {
      if (r.ws !== ws) return;
      r.state = 'open';
      r.attempt = 0;
      r.note = '';
      ws.send(JSON.stringify(['REQ', r.subId, this.o.filter()]));
      this.o.onStatus?.();
    };
    ws.onmessage = (m) => {
      if (r.ws === ws) this.onMessage(r, m.data);
    };
    ws.onerror = () => {
      if (r.ws === ws && !r.note) r.note = 'connection error';
    };
    ws.onclose = () => {
      if (r.ws !== ws) return;
      r.ws = null;
      r.state = 'closed';
      this.fail(r, 'connection closed');
      this.retry(r);
    };
    this.o.onStatus?.();
  }

  private retry(r: Relay): void {
    r.state = 'closed';
    this.o.onStatus?.();
    if (!this.running || r.timer) return;
    const delays = this.o.backoffMs ?? DEFAULT_BACKOFF;
    const d = delays[Math.min(r.attempt, delays.length - 1)]!;
    r.attempt++;
    r.timer = setTimeout(() => this.connect(r), d);
  }

  private fail(r: Relay, reason: string): void {
    for (const done of [...r.pending.values()]) done(false, reason);
    r.pending.clear();
  }

  private onMessage(r: Relay, data: unknown): void {
    if (typeof data !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(msg) || typeof msg[0] !== 'string') return;
    switch (msg[0]) {
      case 'EVENT': {
        if (msg[1] !== r.subId || !verifyEvent(msg[2])) return;
        const e = msg[2];
        if (this.seen.has(e.id)) return;
        this.markSeen(e.id);
        this.o.onEvent(e, r.url);
        return;
      }
      case 'OK': {
        if (typeof msg[1] !== 'string') return;
        const reason = typeof msg[3] === 'string' ? msg[3] : '';
        if (msg[2] !== true && reason) r.note = reason;
        r.pending.get(msg[1])?.(msg[2] === true, reason);
        return;
      }
      case 'CLOSED': {
        // The relay ended our subscription: reconnect later (a new socket subscribes again).
        if (msg[1] !== r.subId) return;
        r.note = typeof msg[2] === 'string' ? msg[2] : 'subscription closed';
        r.ws?.close();
        return;
      }
      case 'NOTICE':
        if (typeof msg[1] === 'string') {
          r.note = msg[1];
          this.o.onStatus?.();
        }
        return;
      default:
        return; // EOSE, AUTH, …: nothing to do
    }
  }

  private markSeen(id: string): void {
    this.seen.add(id);
    if (this.seen.size > SEEN_MAX) {
      const first = this.seen.values().next().value;
      if (first !== undefined) this.seen.delete(first);
    }
  }
}
