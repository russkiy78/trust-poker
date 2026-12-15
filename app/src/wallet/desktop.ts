// SPDX-License-Identifier: MIT OR Apache-2.0
// Desktop shell adapter (desktop/adapter/index.ts, docs/CLIENT.md §1, §7; desktop/README.md "Using
// the adapter from app/"). Loaded lazily through a glob, so the web build works without it and a
// browser never downloads more than a small chunk; it is used only when `isDesktop()` is true.
//
// The types below restate the parts of the adapter the app uses (the adapter itself stays the
// source of truth); keeping them local lets the app typecheck in a checkout without desktop/.

export interface DesktopAdapter {
  isDesktop(): boolean;
  walletStore: {
    save(blob: Uint8Array, slot?: string): Promise<void>;
    load(slot?: string): Promise<Uint8Array | null>;
    remove(slot?: string): Promise<boolean>;
  };
  saveFile(name: string, bytes: Uint8Array): Promise<boolean>;
  setCloseGuard(active: boolean, options?: { message?: string; closeLabel?: string; stayLabel?: string }): Promise<void>;
}

const loaders = import.meta.glob<DesktopAdapter>('../../../desktop/adapter/index.ts');

let cached: Promise<DesktopAdapter | null> | null = null;

/** The desktop adapter when running inside the desktop shell, else null (web). */
export function loadDesktopAdapter(): Promise<DesktopAdapter | null> {
  cached ??= (async () => {
    const load = Object.values(loaders)[0];
    // Tauri injects this global into its webview; a browser never loads the adapter chunk.
    if (!load || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return null;
    try {
      const m = await load();
      return typeof m.isDesktop === 'function' && m.isDesktop() ? m : null;
    } catch (e) {
      console.warn('desktop adapter failed to load; using the web paths', e);
      return null;
    }
  })();
  return cached;
}

/**
 * Desktop: while `active`, closing the window asks for confirmation in a native dialog (the shell
 * does it; Tauri fires no `beforeunload` on close). No-op on the web, where `beforeunload` is used.
 */
export async function syncDesktopCloseGuard(active: boolean, options?: { message?: string; closeLabel?: string; stayLabel?: string }): Promise<void> {
  const d = await loadDesktopAdapter();
  await d?.setCloseGuard(active, options).catch((e: unknown) => console.warn('close guard', e));
}

/**
 * Saves a JSON file the app made (an encrypted backup, docs/CLIENT.md §3.1). Desktop: the shell
 * asks where in a native "Save as" dialog (its webview cannot download: a `blob:` link is a
 * navigation, and the shell admits only the app's own pages); resolves false if the player
 * cancels. Web: the browser's download of an object URL; true once handed to the browser, which
 * does not tell whether the file was kept. Rejects if the file could not be written.
 */
export async function saveJsonFile(name: string, text: string): Promise<boolean> {
  const d = await loadDesktopAdapter();
  if (d) return d.saveFile(name, new TextEncoder().encode(text));
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  // The browser reads the object URL when the download starts, not at the click.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
