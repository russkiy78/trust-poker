// SPDX-License-Identifier: MIT OR Apache-2.0
// Built-in wallet key encryption (docs/CLIENT.md §3.1) with WebCrypto only.
//
// KDF: PBKDF2-HMAC-SHA-256 — the only password-based KDF WebCrypto implements (scrypt and
// Argon2id are not available natively). Work factor 1,000,000 iterations, above the OWASP
// Password Storage Cheat Sheet recommendation of 600,000 for PBKDF2-HMAC-SHA256 (checked
// 2026-11-30, https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html).
// The iteration count is stored with every keystore so it can be raised later.
// Cipher: AES-256-GCM, random 16-byte salt and 12-byte IV per encryption; the address is the
// additional authenticated data, so a ciphertext cannot be paired with another address.
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

export const KDF_ITERATIONS = 1_000_000;
export const KDF_NAME = 'PBKDF2-HMAC-SHA256';

export interface EncryptedKey {
  version: 1;
  kdf: typeof KDF_NAME;
  iterations: number;
  /** Hex. */
  salt: string;
  iv: string;
  ciphertext: string;
  address: Address;
  createdAt: number;
}

export class WrongPasswordError extends Error {
  constructor() {
    super('wrong password (or the backup was modified)');
  }
}

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
function fromHex(h: string): Uint8Array<ArrayBuffer> {
  const s = h.replace(/^0x/, '');
  if (s.length % 2 || !/^[0-9a-f]*$/i.test(s)) throw new Error('bad hex');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

async function deriveAesKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Normalizes and checks a private key (0x + 64 hex, non-zero, below the curve order). */
export function normalizePrivateKey(input: string): Hex {
  const s = input.trim().toLowerCase();
  const hex = (s.startsWith('0x') ? s : `0x${s}`) as Hex;
  if (!/^0x[0-9a-f]{64}$/.test(hex)) throw new Error('a private key is 64 hexadecimal characters');
  const n = BigInt(hex);
  const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  if (n === 0n || n >= order) throw new Error('not a valid secp256k1 private key');
  return hex;
}

export async function encryptPrivateKey(privateKey: Hex, password: string, iterations = KDF_ITERATIONS): Promise<EncryptedKey> {
  if (password.length < 8) throw new Error('password must have at least 8 characters');
  const pk = normalizePrivateKey(privateKey);
  const address = getAddress(privateKeyToAddress(pk));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt, iterations);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(address) }, key, fromHex(pk));
  return { version: 1, kdf: KDF_NAME, iterations, salt: toHex(salt), iv: toHex(iv), ciphertext: toHex(new Uint8Array(ct)), address, createdAt: Date.now() };
}

export async function decryptPrivateKey(k: EncryptedKey, password: string): Promise<Hex> {
  if (k.version !== 1 || k.kdf !== KDF_NAME) throw new Error(`unsupported keystore (${k.kdf} v${k.version})`);
  const key = await deriveAesKey(password, fromHex(k.salt), k.iterations);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromHex(k.iv), additionalData: new TextEncoder().encode(getAddress(k.address)) }, key, fromHex(k.ciphertext));
  } catch {
    throw new WrongPasswordError();
  }
  const pk = `0x${toHex(new Uint8Array(plain))}` as Hex;
  if (getAddress(privateKeyToAddress(pk)) !== getAddress(k.address)) throw new WrongPasswordError();
  return pk;
}

/** Parses a backup file (the keystore JSON as exported). */
export function parseBackup(text: string): EncryptedKey {
  const j = JSON.parse(text) as Partial<EncryptedKey>;
  if (j.version !== 1 || j.kdf !== KDF_NAME || !j.salt || !j.iv || !j.ciphertext || !j.address || !Number.isInteger(j.iterations)) {
    throw new Error('not a Trust Poker wallet backup');
  }
  return { ...(j as EncryptedKey), address: getAddress(j.address) };
}
