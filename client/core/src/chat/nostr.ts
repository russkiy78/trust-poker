// SPDX-License-Identifier: MIT OR Apache-2.0
// Nostr events (NIP-01) for the lobby chat (docs/CLIENT.md §4.3): serialization, id, BIP-340
// Schnorr signatures over secp256k1. Own implementation on @noble/curves and @noble/hashes;
// relays and the wire protocol are in ./relay.ts, the chat's message format in ./lobby.ts.
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

/** A signed event as relays carry it (NIP-01). Hex fields are lower-case, without `0x`. */
export interface NostrEvent {
  /** sha256 of the serialized event (64 hex). */
  id: string;
  /** x-only public key (64 hex). */
  pubkey: string;
  /** Unix time in seconds. */
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  /** BIP-340 signature of the id (128 hex). */
  sig: string;
}

export type UnsignedEvent = Pick<NostrEvent, 'created_at' | 'kind' | 'tags' | 'content'>;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/**
 * The string whose sha256 is the event id: `[0,pubkey,created_at,kind,tags,content]` as compact
 * JSON. NIP-01 escapes only \n \" \\ \r \t \b \f in the content and keeps every other character
 * verbatim; JSON.stringify agrees on all of these and also writes U+0000–U+001F as \u00XX, which
 * the common clients do as well. Our own messages never contain such characters (lobby.ts strips
 * them), so both readings give the same id for them.
 */
export function serializeEvent(e: { pubkey: string; created_at: number; kind: number; tags: string[][]; content: string }): string {
  return JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);
}

/** The event id (64 hex). */
export function eventId(e: { pubkey: string; created_at: number; kind: number; tags: string[][]; content: string }): string {
  return bytesToHex(sha256(utf8ToBytes(serializeEvent(e))));
}

/** The x-only public key of a 32-byte secret key (64 hex). */
export function nostrPublicKey(secretKey: Uint8Array): string {
  return bytesToHex(schnorr.getPublicKey(secretKey));
}

/**
 * Signs an event. `auxRand` (32 bytes) is BIP-340's auxiliary randomness: fresh random bytes by
 * default; tests pass fixed bytes for golden vectors.
 */
export function signEvent(secretKey: Uint8Array, e: UnsignedEvent, auxRand?: Uint8Array): NostrEvent {
  const pubkey = nostrPublicKey(secretKey);
  const body = { pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content };
  const id = eventId(body);
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), secretKey, auxRand));
  return { id, ...body, sig };
}

/** Shape of an event as received (anything can arrive from a relay). */
export function isEventShape(v: unknown): v is NostrEvent {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    HEX64.test(e.id) &&
    typeof e.pubkey === 'string' &&
    HEX64.test(e.pubkey) &&
    typeof e.sig === 'string' &&
    HEX128.test(e.sig) &&
    Number.isSafeInteger(e.created_at) &&
    (e.created_at as number) >= 0 &&
    Number.isSafeInteger(e.kind) &&
    (e.kind as number) >= 0 &&
    typeof e.content === 'string' &&
    Array.isArray(e.tags) &&
    e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))
  );
}

/** True if `v` is a well-formed event whose id matches its content and whose signature verifies. */
export function verifyEvent(v: unknown): v is NostrEvent {
  if (!isEventShape(v)) return false;
  if (eventId(v) !== v.id) return false;
  try {
    return schnorr.verify(hexToBytes(v.sig), hexToBytes(v.id), hexToBytes(v.pubkey));
  } catch {
    return false;
  }
}
