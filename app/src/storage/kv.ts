// SPDX-License-Identifier: MIT OR Apache-2.0
// Minimal key-value store on IndexedDB (docs/CLIENT.md §3.1: the built-in wallet lives in
// IndexedDB on the web). Values use structured clone, so CryptoKey objects (non-extractable
// device key) and bigints can be stored as they are. Without IndexedDB (tests, private modes
// that block it) an in-memory map keeps the app working for the session.

export type StoreName = 'wallets' | 'secrets' | 'state';
const STORES: readonly StoreName[] = ['wallets', 'secrets', 'state'];
const DB_NAME = 'trust-poker';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase | null> | null = null;
const memory = new Map<string, unknown>();

function open(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function run<T>(store: StoreName, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return open().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        if (!db) return resolve(undefined);
        const tx = db.transaction(store, mode);
        const req = f(tx.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
      }),
  );
}

export async function kvGet<T>(store: StoreName, key: string): Promise<T | undefined> {
  const db = await open();
  if (!db) return memory.get(`${store}/${key}`) as T | undefined;
  return (await run<T>(store, 'readonly', (s) => s.get(key) as IDBRequest<T>)) ?? undefined;
}

export async function kvSet<T>(store: StoreName, key: string, value: T): Promise<void> {
  const db = await open();
  if (!db) {
    memory.set(`${store}/${key}`, value);
    return;
  }
  await run(store, 'readwrite', (s) => s.put(value, key));
}

export async function kvDelete(store: StoreName, key: string): Promise<void> {
  const db = await open();
  if (!db) {
    memory.delete(`${store}/${key}`);
    return;
  }
  await run(store, 'readwrite', (s) => s.delete(key));
}
