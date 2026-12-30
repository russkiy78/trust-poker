// SPDX-License-Identifier: MIT OR Apache-2.0
// Desktop adapter: typed wrappers over the Tauri shell's commands (desktop/src-tauri/src/lib.rs)
// for the shared React app (docs/CLIENT.md sections 1, 3.1, 7): wallet storage, saving a file the
// app made (an encrypted backup) through a native dialog, the close guard and allow-listed external
// links. The app proves in the webview (client/core), so there is no prover here. Plain TypeScript,
// no framework. In a browser `isDesktop()` is false and nothing else here should be called.
//
// Usage from app/: desktop/README.md, "Using the adapter from app/".
import { invoke, isTauri, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';

// ------------------------------------------------------------------ errors

/** `kind` values of the shell's errors (src-tauri/src/error.rs). */
export type DesktopErrorKind = 'invalid' | 'notFound' | 'io' | 'unknown';

export class DesktopError extends Error {
  readonly kind: DesktopErrorKind;

  constructor(kind: DesktopErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = 'DesktopError';
  }
}

function toDesktopError(e: unknown): DesktopError {
  if (e && typeof e === 'object' && 'kind' in e && 'message' in e) {
    const { kind, message } = e as { kind: unknown; message: unknown };
    return new DesktopError(typeof kind === 'string' ? (kind as DesktopErrorKind) : 'unknown', String(message));
  }
  return new DesktopError('unknown', typeof e === 'string' ? e : String(e));
}

async function call<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await invoke<T>(cmd, args, options);
  } catch (e) {
    throw toDesktopError(e);
  }
}

const bytes = (b: ArrayBuffer | Uint8Array): Uint8Array => (b instanceof Uint8Array ? b : new Uint8Array(b));

// ------------------------------------------------------------------ shell

/** True inside the desktop app (Tauri webview), false in a browser. */
export function isDesktop(): boolean {
  return isTauri();
}

// ------------------------------------------------------------------ close guard

export interface CloseGuardOptions {
  /** Dialog text (the app's language); the shell has an English default. At most 600 characters. */
  message?: string;
  /** Button that closes anyway (default "Close anyway"), at most 40 characters. */
  closeLabel?: string;
  /** Button that keeps the window open (default "Stay"), at most 40 characters. */
  stayLabel?: string;
}

/**
 * While `active`, closing the window (or quitting) asks for confirmation in a native dialog shown
 * by the shell; "close" there quits the app. Set it while the seat must stay online (a hand in
 * progress, docs/CLIENT.md §4) and clear it afterwards. Tauri does not fire `beforeunload` on
 * window close, so this replaces it in the desktop app.
 */
export function setCloseGuard(active: boolean, options: CloseGuardOptions = {}): Promise<void> {
  return call<void>('set_close_guard', { active, message: options.message, closeLabel: options.closeLabel, stayLabel: options.stayLabel });
}

// ------------------------------------------------------------------ external links

/**
 * Links the desktop app may open in the system browser: these origins, and for entries with a
 * path that path and below. Must match the opener scope in src-tauri/capabilities/main.json (the
 * shell enforces that one; this copy gives a clear error early), and must cover the explorer and
 * the `faucets` (where to get the money and the gas token) of every profile in networks/. Checked by
 * adapter/index.test.ts.
 */
export const EXTERNAL_LINKS: readonly string[] = [
  'https://faucet.circle.com',
  'https://testnet.plasmascan.to',
  'https://openfaucet.org',
  'https://plasmascan.to',
  'https://stargate.finance',
  'https://www.coingecko.com/en/coins/plasma',
  'https://github.com/russkiy78/trust-poker-beta',
];

/** The normalized URL if `url` is an allow-listed https link, else null. */
export function allowedExternalUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  for (const entry of EXTERNAL_LINKS) {
    const e = new URL(entry);
    if (u.host !== e.host) continue;
    const base = e.pathname.replace(/\/$/, '');
    if (base === '' || u.pathname === base || u.pathname.startsWith(`${base}/`)) return u.href;
  }
  return null;
}

/**
 * Opens an allow-listed https link (faucet, explorer, the public beta repository) in the system
 * browser, through the opener plugin; anything else rejects with kind `invalid` (and the shell
 * would refuse it too). The app's own window never navigates away.
 */
export async function openExternal(url: string): Promise<void> {
  const href = allowedExternalUrl(url);
  if (!href) throw new DesktopError('invalid', `not an allowed external link: ${url}`);
  await call<void>('plugin:opener|open_url', { url: href });
}

// ------------------------------------------------------------------ saving a file

/**
 * Names `saveFile` may suggest: ASCII letters, digits, `.`, `_` and `-`, starting with a letter or
 * digit, ending in ".json", at most 64 characters. The shell checks the same (src-tauri/src/save.rs).
 */
export const SAVE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,58}\.json$/;

/**
 * Saves a file the app made (an encrypted backup): the shell asks where in a native "Save as"
 * dialog and writes `bytes` there. Resolves true once the file is written, false if the user
 * cancelled. The webview itself cannot download (a `blob:` link is a navigation, and the shell
 * admits only the app's own pages). `name` only fills the dialog's name field (SAVE_FILE_NAME).
 */
export function saveFile(name: string, bytes: Uint8Array): Promise<boolean> {
  if (!SAVE_FILE_NAME.test(name)) return Promise.reject(new DesktopError('invalid', `not an allowed file name: ${name}`));
  return call<boolean>('save_file', bytes, { headers: { 'x-file-name': name } });
}

// ------------------------------------------------------------------ wallet storage

/**
 * Storage for the built-in wallet: opaque bytes the app has already encrypted (WebCrypto,
 * password-derived key). The shell never sees a plaintext key. `slot` names: [a-z0-9_-]{1,32},
 * default "default".
 */
export const walletStore = {
  save(blob: Uint8Array, slot?: string): Promise<void> {
    return call<void>('wallet_save', blob, slot ? { headers: { 'x-wallet-slot': slot } } : undefined);
  },

  /** The stored bytes, or null if nothing is stored. */
  async load(slot?: string): Promise<Uint8Array | null> {
    try {
      return bytes(await call<ArrayBuffer>('wallet_load', { slot }));
    } catch (e) {
      if (e instanceof DesktopError && e.kind === 'notFound') return null;
      throw e;
    }
  },

  /** Returns whether a wallet was stored. */
  remove(slot?: string): Promise<boolean> {
    return call<boolean>('wallet_remove', { slot });
  },
};
