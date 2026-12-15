// SPDX-License-Identifier: MIT OR Apache-2.0
// Device-bound storage for the master secret S (PROTOCOL §11). The owner signs MasterKey once per
// device (CLIENT §3.2); S is then kept encrypted with a non-extractable AES-GCM key that lives in
// IndexedDB as a CryptoKey object, so its raw bytes cannot be read out through the Web Crypto API.
// This is NOT protection at rest: the key is stored in the same browser profile, so a copy of the
// profile directory yields S (THREAT_MODEL residual risk 14), and script running in this origin
// can use the key (the app ships no third-party scripts). S re-derives on any device from the
// wallet, except a random S (a wallet that signs non-deterministically, core masterBackup.ts):
// that one exists only here and in its encrypted backup file, so it is never deleted on its own.
import { kvDelete, kvGet, kvSet } from '../storage/kv';

const DEVICE_KEY = 'device-key';

interface Sealed {
  iv: Uint8Array<ArrayBuffer>;
  ct: ArrayBuffer;
}

async function deviceKey(): Promise<CryptoKey> {
  const existing = await kvGet<CryptoKey>('secrets', DEVICE_KEY);
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await kvSet('secrets', DEVICE_KEY, key);
  return key;
}

/** Storage key of S for one owner on one deployment. */
export const masterScope = (chainId: number | bigint, core: string, owner: string): string => `master:${chainId}:${core.toLowerCase()}:${owner.toLowerCase()}`;

export async function saveMaster(scope: string, master: Uint8Array): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await deviceKey(), new Uint8Array(master));
  await kvSet<Sealed>('secrets', scope, { iv, ct });
}

export async function loadMaster(scope: string): Promise<Uint8Array | null> {
  const sealed = await kvGet<Sealed>('secrets', scope);
  if (!sealed) return null;
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.iv }, await deviceKey(), sealed.ct));
  } catch {
    // Not deleted: it may be a random S with no other copy (a later save under the same scope
    // replaces it; only an explicit sign-out removes it).
    return null;
  }
}

export async function forgetMaster(scope: string): Promise<void> {
  await kvDelete('secrets', scope);
}
