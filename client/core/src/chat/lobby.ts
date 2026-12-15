// SPDX-License-Identifier: MIT OR Apache-2.0
// The lobby chat's message format (docs/CLIENT.md §4.3): ephemeral Nostr events of one kind on one
// channel tag, signed by a chat key derived from the owner's master secret and bound to the owner
// wallet by an EIP-712 signature, so other clients show the owner's nickname. Client-only
// convention (not part of PROTOCOL §11, like the invite key); the chain is never involved.
import { getAddress, isAddress, isHex, recoverTypedDataAddress, zeroAddress, type Address, type Hex } from 'viem';
import { deriveScalar, SECP256K1_N } from '../protocol/keys';
import { nostrPublicKey, signEvent, type NostrEvent } from './nostr';
import type { NostrFilter } from './relay';

/** Ephemeral (NIP-01: 20000–29999), not in the NIPs' registry of kinds on 2026-12-02. */
export const CHAT_KIND = 25787;
/** HKDF salt of the chat key (client-only, like the invite key's). */
export const CHAT_SALT = 'TrustPoker/v1/chat';
/** Longest message in characters (Unicode code points). */
export const CHAT_MAX_CHARS = 140;
/** How far back a (re)connect asks relays for messages: strfry, most relays' software, drops ephemeral events after 5 minutes. */
export const CHAT_BACKLOG_SECONDS = 300;
/** Tag carrying the binding: ["tp-owner", owner, chainId, signature]. */
export const CHAT_OWNER_TAG = 'tp-owner';

export interface ChatKey {
  secretKey: Uint8Array;
  /** x-only public key (64 hex). */
  pubkey: string;
}

/**
 * The chat key of `owner`: secp256k1 scalar from S with the §11 HKDF and `info` layout, salt
 * "TrustPoker/v1/chat", chainId 0, core 0, tableId 0, handId 0, seat 0 — the same key on every
 * network and deployment, and never one of the game's keys (other salt).
 */
export function deriveChatKey(master: Uint8Array, owner: Address): ChatKey {
  const { key } = deriveScalar(master, CHAT_SALT, { chainId: 0n, core: zeroAddress, tableId: 0n, handId: 0n, seat: 0, owner }, SECP256K1_N);
  const secretKey = new Uint8Array(32);
  let x = key;
  for (let i = 31; i >= 0; i--) {
    secretKey[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return { secretKey, pubkey: nostrPublicKey(secretKey) };
}

export const CHAT_KEY_TYPES = {
  ChatKey: [
    { name: 'owner', type: 'address' },
    { name: 'chatKey', type: 'bytes32' },
  ],
} as const;

/**
 * What the owner wallet signs once per device: "this Nostr key writes for me". The domain names
 * the chain the wallet is on (wallets expect a chain id); the chain id travels with the binding,
 * so any client on any network can check it.
 */
export function chatKeyTypedData(chainId: bigint, owner: Address, pubkey: string) {
  return {
    domain: { name: 'Trust Poker chat', version: '1', chainId },
    types: CHAT_KEY_TYPES,
    primaryType: 'ChatKey' as const,
    message: { owner, chatKey: `0x${pubkey}` as Hex },
  };
}

export interface ChatBinding {
  owner: Address;
  chainId: bigint;
  signature: Hex;
}

/** True if `b.signature` is the owner's ChatKey signature over `pubkey`. */
export async function verifyChatBinding(pubkey: string, b: ChatBinding): Promise<boolean> {
  try {
    const signer = await recoverTypedDataAddress({ ...chatKeyTypedData(b.chainId, b.owner, pubkey), signature: b.signature });
    return signer.toLowerCase() === b.owner.toLowerCase();
  } catch {
    return false;
  }
}

// Invisible or layout-changing characters: C0/C1 controls (whitespace among them becomes a space
// below), bidirectional overrides and isolates (they can reverse a link or a name), zero-width
// spaces (ZWJ and ZWNJ stay: emoji sequences and some scripts need them), the BOM.
const STRIP = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g;

/** Message length in characters (code points), as the limit counts it. */
export const chatLength = (s: string): number => Array.from(s).length;

/**
 * The text as the chat sends and shows it: NFC, without invisible and direction-changing
 * characters and lone surrogates, every run of whitespace (line breaks included) one space,
 * trimmed, cut to CHAT_MAX_CHARS characters.
 */
export function sanitizeChatText(raw: string): string {
  let out = '';
  for (const ch of raw.normalize('NFC')) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) continue; // lone surrogate
    out += ch;
  }
  out = out
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, ' ')
    .replace(STRIP, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(out).slice(0, CHAT_MAX_CHARS).join('').trim();
}

/** The subscription filter of `channel`: our kind, the channel tag, the last few minutes. */
export function chatFilter(channel: string, nowSeconds: number): NostrFilter {
  return { kinds: [CHAT_KIND], '#t': [channel], since: Math.max(0, nowSeconds - CHAT_BACKLOG_SECONDS) };
}

/** A signed chat message for `channel` (throws on an empty text). */
export function makeChatEvent(a: { key: ChatKey; binding: ChatBinding | null; channel: string; text: string; createdAt: number; auxRand?: Uint8Array }): NostrEvent {
  const content = sanitizeChatText(a.text);
  if (!content) throw new Error('empty message');
  const tags: string[][] = [['t', a.channel]];
  if (a.binding) tags.push([CHAT_OWNER_TAG, a.binding.owner.toLowerCase(), a.binding.chainId.toString(), a.binding.signature.toLowerCase()]);
  return signEvent(a.key.secretKey, { kind: CHAT_KIND, created_at: a.createdAt, tags, content }, a.auxRand);
}

export interface ChatMessage {
  id: string;
  pubkey: string;
  /** Unix seconds (the sender's clock). */
  createdAt: number;
  text: string;
  /** The owner wallet, if the event carries a valid binding; null: an unverified sender. */
  owner: Address | null;
}

/** Results of binding checks by (pubkey, owner, chain, signature): each is checked once. */
export class BindingCache {
  private readonly m = new Map<string, Promise<boolean>>();
  constructor(private readonly max = 1000) {}

  check(pubkey: string, b: ChatBinding): Promise<boolean> {
    const k = `${pubkey}|${b.owner.toLowerCase()}|${b.chainId}|${b.signature.toLowerCase()}`;
    let p = this.m.get(k);
    if (!p) {
      p = verifyChatBinding(pubkey, b);
      this.m.set(k, p);
      if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
    }
    return p;
  }
}

function bindingOf(e: NostrEvent): ChatBinding | null {
  const t = e.tags.find((x) => x[0] === CHAT_OWNER_TAG);
  if (!t || t.length < 4) return null;
  const [, owner, chain, sig] = t as [string, string, string, string];
  if (!isAddress(owner, { strict: false }) || !/^[0-9]{1,20}$/.test(chain) || !isHex(sig) || sig.length !== 132) return null;
  return { owner: getAddress(owner), chainId: BigInt(chain), signature: sig as Hex };
}

/**
 * A chat message from a verified event (RelayPool checks id and signature), or null when it is
 * not one of ours: another kind, another channel, empty, or longer than the limit allows.
 */
export async function readChatEvent(e: NostrEvent, channel: string, cache: BindingCache): Promise<ChatMessage | null> {
  if (e.kind !== CHAT_KIND || !e.tags.some((t) => t[0] === 't' && t[1] === channel)) return null;
  if (chatLength(e.content) > CHAT_MAX_CHARS) return null;
  const text = sanitizeChatText(e.content);
  if (!text) return null;
  const b = bindingOf(e);
  const owner = b && (await cache.check(e.pubkey, b)) ? b.owner : null;
  return { id: e.id, pubkey: e.pubkey, createdAt: e.created_at, text, owner };
}
