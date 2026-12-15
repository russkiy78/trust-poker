// SPDX-License-Identifier: MIT OR Apache-2.0
// PROTOCOL §11 fallback for wallets whose MasterKey signature is not deterministic (some contract
// wallets): a random master secret S with an encrypted backup. Such an S cannot be re-derived from
// the wallet, so losing every copy loses the player's own past cards and the session keys of this
// owner (chips are not at risk: releases always go to the owner).
//
// Backup format (JSON, version 1): PBKDF2-HMAC-SHA256 (600 000 iterations, 16-byte salt) derives an
// AES-256-GCM key from the password; the 32-byte S is encrypted with a 12-byte IV and the
// additional data "TrustPoker/v1/master-backup|<chainId>|<core>|<owner>" (lower-case addresses), so
// a backup only opens for the deployment and owner it was made for.
import type { Address } from 'viem';
import { bytesToHex, hexToBytes } from 'viem';
import { deriveMasterSecret, NonDeterministicSignerError, type TypedDataSigner } from './keys';

export const MASTER_BACKUP_VERSION = 1;
const ITERATIONS = 600_000;

export interface MasterBackup {
  v: typeof MASTER_BACKUP_VERSION;
  kind: 'TrustPoker master secret';
  chainId: string;
  core: Address;
  owner: Address;
  iterations: number;
  salt: `0x${string}`;
  iv: `0x${string}`;
  ct: `0x${string}`;
}

export interface MasterScope {
  chainId: bigint;
  core: Address;
  owner: Address;
}

const aad = (s: MasterScope) =>
  new TextEncoder().encode(`TrustPoker/v1/master-backup|${s.chainId}|${s.core.toLowerCase()}|${s.owner.toLowerCase()}`);

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto is unavailable');
  return s;
}

async function passwordKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** A fresh random S (32 bytes from the CSPRNG). */
export function randomMasterSecret(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

/** Encrypts S under `password` for one deployment and owner. */
export async function encryptMasterBackup(master: Uint8Array, password: string, scope: MasterScope): Promise<MasterBackup> {
  if (master.length !== 32) throw new Error('master secret must be 32 bytes');
  if (password.length < 8) throw new Error('backup password must have at least 8 characters');
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await passwordKey(password, salt, ITERATIONS);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad(scope) }, key, new Uint8Array(master)));
  return {
    v: MASTER_BACKUP_VERSION,
    kind: 'TrustPoker master secret',
    chainId: scope.chainId.toString(),
    core: scope.core,
    owner: scope.owner,
    iterations: ITERATIONS,
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    ct: bytesToHex(ct),
  };
}

/**
 * Opens a backup for `scope`; throws on a wrong password, another deployment or owner, or a
 * damaged file.
 */
export async function decryptMasterBackup(backup: MasterBackup, password: string, scope: MasterScope): Promise<Uint8Array> {
  if (backup.v !== MASTER_BACKUP_VERSION || backup.kind !== 'TrustPoker master secret') throw new Error('not a Trust Poker master-secret backup');
  if (
    BigInt(backup.chainId) !== scope.chainId ||
    backup.core.toLowerCase() !== scope.core.toLowerCase() ||
    backup.owner.toLowerCase() !== scope.owner.toLowerCase()
  ) {
    throw new Error('this backup belongs to another deployment or owner');
  }
  if (!Number.isInteger(backup.iterations) || backup.iterations < 100_000) throw new Error('backup iteration count too low');
  const key = await passwordKey(password, hexToBytes(backup.salt), backup.iterations);
  let plain: ArrayBuffer;
  try {
    plain = await subtle().decrypt({ name: 'AES-GCM', iv: new Uint8Array(hexToBytes(backup.iv)), additionalData: aad(scope) }, key, new Uint8Array(hexToBytes(backup.ct)));
  } catch {
    throw new Error('wrong password or damaged backup');
  }
  const out = new Uint8Array(plain);
  if (out.length !== 32) throw new Error('damaged backup');
  return out;
}

/**
 * §11 in full: S from two MasterKey signatures; if the wallet signs non-deterministically, a random
 * S that the caller must store and back up (`random = true`: show the backup step before any
 * deposit, and never delete the stored copy automatically).
 */
export async function masterSecretOrRandom(
  signer: TypedDataSigner,
  chainId: bigint,
  core: Address,
): Promise<{ master: Uint8Array; random: boolean }> {
  try {
    return { master: await deriveMasterSecret(signer, chainId, core), random: false };
  } catch (e) {
    if (e instanceof NonDeterministicSignerError) return { master: randomMasterSecret(), random: true };
    throw e;
  }
}
