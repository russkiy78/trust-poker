// SPDX-License-Identifier: MIT OR Apache-2.0
// Client key derivation, PROTOCOL.md §11 (interoperability norm). The exact
// byte encoding is restated in ./README.md and frozen by golden vectors in keys.test.ts.
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  encodeAbiParameters,
  hexToBytes,
  keccak256,
  numberToHex,
  toBytes,
  type Address,
  type Hex,
  type TypedDataDomain,
} from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { R, type Point } from './constants';
import { toChainPoint, type Crypto } from './crypto';
import { bytesToBigInt } from './random';

// The curve keys (hand, board, prepared, seat) live in Z_r of BLS12-381, session keys are secp256k1
// (PROTOCOL §11). A salt names the derivation it belongs to, so keys of different derivations never
// coincide.
export const HAND_SALT = 'TrustPoker/v2/hand';
/** Board keys of a resilient hand (§6.1, §11). */
export const BOARD_SALT = 'TrustPoker/v2/board';
export const SEAT_SALT = 'TrustPoker/v2/seat';
/** Prepared hand keys (§6.10, §11): this prefix, then the participants' fingerprint F as 0x-hex. */
export const PREPARED_SALT_PREFIX = 'TrustPoker/v2/prepared/';
/** Prepared board keys (§6.10, §11): this prefix, then F as 0x-hex. */
export const PREPARED_BOARD_SALT_PREFIX = 'TrustPoker/v2/prepared-board/';
export const SESSION_SALT = 'TrustPoker/v1/session';
/** Client-only (docs/CLIENT.md §4, invite links); not part of PROTOCOL §11. */
export const INVITE_SALT = 'TrustPoker/v1/invite';
/** HKDF output length in bytes before the reduction (§11). */
export const OKM_BYTES = 64;
/** secp256k1 group order n (session keys). */
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// ------------------------------------------------------------------ master secret

/**
 * The purpose string is what the wallet shows. It warns the user, because the signature is the
 * master secret: a phishing page that obtains it can read the player's cards and use the
 * session keys (PROTOCOL §11).
 */
export const MASTER_KEY_PURPOSE =
  'Trust Poker master key v1. Sign this only in the Trust Poker app: the signature unlocks your cards and your session keys.';

/**
 * EIP-712 domain of the core contract: name "TrustPoker", version "1", as the core's EIP-712
 * domain (also used for Invite, SessionGrant and OperatorConsent).
 */
export function coreDomain(chainId: bigint, core: Address): TypedDataDomain {
  return { name: 'TrustPoker', version: '1', chainId, verifyingContract: core };
}

export const MASTER_KEY_TYPES = { MasterKey: [{ name: 'purpose', type: 'string' }] } as const;

/** Typed data the owner wallet signs: MasterKey(string purpose). */
export function masterKeyTypedData(chainId: bigint, core: Address) {
  return {
    domain: coreDomain(chainId, core),
    types: MASTER_KEY_TYPES,
    primaryType: 'MasterKey' as const,
    message: { purpose: MASTER_KEY_PURPOSE },
  };
}

/**
 * The 65-byte r ‖ s ‖ v form with v ∈ {27, 28} that §11 hashes: v ∈ {0, 1} is shifted
 * by 27 and a 64-byte EIP-2098 compact signature (r ‖ yParity·2^255 + s) is expanded.
 */
export function normalizeSignature(sig: Hex): Uint8Array {
  const b = hexToBytes(sig);
  if (b.length === 65) {
    const out = new Uint8Array(b);
    const v = out[64]!;
    if (v === 0 || v === 1) out[64] = v + 27;
    else if (v !== 27 && v !== 28) throw new Error(`signature v = ${v}, expected 0, 1, 27 or 28`);
    return out;
  }
  if (b.length === 64) {
    const out = new Uint8Array(65);
    out.set(b.subarray(0, 32), 0);
    const yParity = b[32]! >> 7;
    out.set(b.subarray(32, 64), 32);
    out[32] = b[32]! & 0x7f;
    out[64] = 27 + yParity;
    return out;
  }
  throw new Error(`signature has ${b.length} bytes, expected 65 or 64`);
}

/** S = keccak256(sig) over the normalized 65-byte signature (§11). */
export function masterSecretFromSignature(sig: Hex): Uint8Array {
  return hexToBytes(keccak256(normalizeSignature(sig)));
}

/** Anything that can sign EIP-712 typed data (a viem LocalAccount or WalletClient). */
export interface TypedDataSigner {
  signTypedData(args: ReturnType<typeof masterKeyTypedData>): Promise<Hex>;
}

export class NonDeterministicSignerError extends Error {
  constructor() {
    super('master-key signature differs between two requests (§11): use a random S with an encrypted backup');
  }
}

/**
 * Derives S per §11: requests the signature twice and compares (deterministic ECDSA,
 * RFC 6979). The test UI calls this with the embedded dev account.
 */
export async function deriveMasterSecret(signer: TypedDataSigner, chainId: bigint, core: Address): Promise<Uint8Array> {
  const data = masterKeyTypedData(chainId, core);
  const a = normalizeSignature(await signer.signTypedData(data));
  const b = normalizeSignature(await signer.signTypedData(data));
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) throw new NonDeterministicSignerError();
  return hexToBytes(keccak256(a));
}

// ------------------------------------------------------------------ derived keys

/** The fields of `info` (§11). For session keys the `handId` slot carries the key number k. */
export interface KeyInfoFields {
  chainId: bigint;
  core: Address;
  tableId: bigint;
  handId: bigint;
  /** Seat index 0..8 (not the roster index). */
  seat: number;
  /** Seat owner (§4.5), never the session/operator address. */
  owner: Address;
}

/**
 * info = abi.encode(uint256 chainId, address core, uint256 tableId, uint64 handId,
 *                   uint8 seat, address owner, uint32 counter)  — 7 × 32 = 224 bytes.
 */
export function keyInfo(f: KeyInfoFields, counter: number): Uint8Array {
  return hexToBytes(
    encodeAbiParameters(
      [
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint64' },
        { type: 'uint8' },
        { type: 'address' },
        { type: 'uint32' },
      ],
      [f.chainId, f.core, f.tableId, f.handId, f.seat, f.owner, counter],
    ),
  );
}

/**
 * key = OS2IP(HKDF-SHA256(ikm = S, salt = UTF-8(salt), info(counter), 64 bytes)) mod order
 * (big-endian); counter starts at 0 and is incremented only while the result is 0.
 */
export function deriveScalar(
  master: Uint8Array,
  salt: string,
  fields: KeyInfoFields,
  order: bigint,
): { key: bigint; counter: number } {
  if (master.length !== 32) throw new Error('master secret must be 32 bytes');
  for (let counter = 0; counter < 2 ** 32; counter++) {
    const okm = hkdf(sha256, master, toBytes(salt), keyInfo(fields, counter), OKM_BYTES);
    const key = bytesToBigInt(okm) % order;
    if (key !== 0n) return { key, counter };
  }
  throw new Error('deriveScalar: counter exhausted');
}

export interface TableRef {
  chainId: bigint;
  core: Address;
  tableId: bigint;
}

export interface HandKeyParams extends TableRef {
  handId: bigint;
  seat: number;
  owner: Address;
}

export interface SeatKeyParams extends TableRef {
  seat: number;
  owner: Address;
}

export interface SessionKeyParams {
  chainId: bigint;
  core: Address;
  owner: Address;
}

/** Hand key sk (order r): info = (chainId, core, tableId, handId, seat, owner, counter). */
export function deriveHandKey(master: Uint8Array, p: HandKeyParams): bigint {
  return deriveScalar(master, HAND_SALT, p, R).key;
}

/** Board key bk of a resilient hand (order r, §6.1): info as for the hand key. */
export function deriveBoardKey(master: Uint8Array, p: HandKeyParams): bigint {
  return deriveScalar(master, BOARD_SALT, p, R).key;
}

/** Seat key sk_enc (order r, §4.2): info with handId = 0. */
export function deriveSeatKey(master: Uint8Array, p: SeatKeyParams): bigint {
  return deriveScalar(master, SEAT_SALT, { ...p, handId: 0n }, R).key;
}

export interface SessionKey {
  privateKey: Hex;
  address: Address;
  /** Key number k; a replacement key (setOperator) uses k + 1 (§11). */
  k: bigint;
}

/**
 * Session key number k (secp256k1, order n): info = (chainId, core, 0, k, 0, owner, counter),
 * i.e. the handId slot carries k (§11).
 */
export function deriveSessionKey(master: Uint8Array, p: SessionKeyParams, k = 0n): SessionKey {
  const { key } = deriveScalar(
    master,
    SESSION_SALT,
    { chainId: p.chainId, core: p.core, tableId: 0n, handId: k, seat: 0, owner: p.owner },
    SECP256K1_N,
  );
  const privateKey = numberToHex(key, { size: 32 });
  return { privateKey, address: privateKeyToAddress(privateKey), k };
}

export interface KeyPair {
  sk: bigint;
  pk: Point;
}

export function handKeyPair(c: Crypto, master: Uint8Array, p: HandKeyParams): KeyPair {
  const sk = deriveHandKey(master, p);
  return { sk, pk: c.mulG(sk) };
}

export function boardKeyPair(c: Crypto, master: Uint8Array, p: HandKeyParams): KeyPair {
  const sk = deriveBoardKey(master, p);
  return { sk, pk: c.mulG(sk) };
}

/**
 * The keys of a seat in a hand (PROTOCOL §6.1): the hand key `sk`, and in a resilient hand the board
 * key `bk` (escrowed, §6.13); `board` is null in a strict hand.
 */
export interface HandKeySet {
  hand: KeyPair;
  board: KeyPair | null;
}

/**
 * The full key `q = sk + bk`, `Q = pk + bpk` of a resilient hand, the hand key of a strict one
 * (PROTOCOL §1): the key of the seat's hole-card shares, of a new deck's cards, of the re-encryption
 * and of the exclusion's openings, and the key its own hole cards are decoded with.
 */
export function fullKey(c: Crypto, k: HandKeySet): KeyPair {
  if (!k.board) return k.hand;
  return { sk: (k.hand.sk + k.board.sk) % R, pk: c.add(k.hand.pk, k.board.pk) };
}

export function seatKeyPair(c: Crypto, master: Uint8Array, p: SeatKeyParams): KeyPair {
  const sk = deriveSeatKey(master, p);
  return { sk, pk: c.mulG(sk) };
}

/**
 * Fingerprint F of the participants of a preparation (PROTOCOL §6.10), as the core computes it:
 * `f = keccak256(abi.encode(bytes32 f, uint8 seat, address owner, Point encPk))` over the seats in
 * ascending order, starting from zero (`Point` = four uint256 words, §1).
 */
export function participantsFingerprint(seats: readonly { seat: number; owner: Address; encPk: Point }[]): Hex {
  let f: Hex = `0x${'0'.repeat(64)}`;
  for (const s of seats) {
    const e = toChainPoint(s.encPk);
    f = keccak256(
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'uint8' },
          { type: 'address' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
        ],
        [f, s.seat, s.owner, e.xHi, e.xLo, e.yHi, e.yLo],
      ),
    );
  }
  return f;
}

/**
 * Prepared hand key (§6.10, §11): the key of hand `handId` prepared for the participants with
 * fingerprint F; salt "TrustPoker/v2/prepared/" ‖ F (lowercase 0x-hex), `info` as for the hand key.
 * It differs from the key the seat submits in that hand's KeyGen and from a key prepared for other
 * participants, so one key never serves two participant sets.
 */
export function derivePreparedHandKey(master: Uint8Array, p: HandKeyParams & { fingerprint: Hex }): bigint {
  return deriveScalar(master, PREPARED_SALT_PREFIX + p.fingerprint.toLowerCase(), p, R).key;
}

export function preparedHandKeyPair(c: Crypto, master: Uint8Array, p: HandKeyParams & { fingerprint: Hex }): KeyPair {
  const sk = derivePreparedHandKey(master, p);
  return { sk, pk: c.mulG(sk) };
}

/**
 * Prepared board key (§6.10, §11): salt "TrustPoker/v2/prepared-board/" ‖ F, `info` as for the hand
 * key. One board key is escrowed to one set of recipients only.
 */
export function derivePreparedBoardKey(master: Uint8Array, p: HandKeyParams & { fingerprint: Hex }): bigint {
  return deriveScalar(master, PREPARED_BOARD_SALT_PREFIX + p.fingerprint.toLowerCase(), p, R).key;
}

export function preparedBoardKeyPair(c: Crypto, master: Uint8Array, p: HandKeyParams & { fingerprint: Hex }): KeyPair {
  const sk = derivePreparedBoardKey(master, p);
  return { sk, pk: c.mulG(sk) };
}

export interface InviteKey {
  privateKey: Hex;
  /** The table's `inviteSigner`. */
  address: Address;
  /** Rotation number n (0 = first link). */
  n: bigint;
}

/**
 * Per-table invite key of a host (docs/CLIENT.md §4, invite links): secp256k1, derived from the host's S with
 * the §11 HKDF and info layout — salt "TrustPoker/v1/invite", tableId = the table, handId slot =
 * rotation number n, seat 0, owner = the host. Client-only convention (the contract only sees
 * the address as inviteSigner); "rotate link" = n + 1.
 */
export function deriveInviteKey(master: Uint8Array, p: { chainId: bigint; core: Address; tableId: bigint; host: Address }, n = 0n): InviteKey {
  const { key } = deriveScalar(
    master,
    INVITE_SALT,
    { chainId: p.chainId, core: p.core, tableId: p.tableId, handId: n, seat: 0, owner: p.host },
    SECP256K1_N,
  );
  const privateKey = numberToHex(key, { size: 32 });
  return { privateKey, address: privateKeyToAddress(privateKey), n };
}
