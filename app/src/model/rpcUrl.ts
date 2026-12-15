// SPDX-License-Identifier: MIT OR Apache-2.0
// An RPC endpoint the player types (Settings → Network, the start-up error screen; CLIENT §5).

/** An http(s) URL without spaces that the browser can parse. */
export function isRpcUrl(text: string): boolean {
  const s = text.trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return false;
  try {
    new URL(s);
    return true;
  } catch {
    return false;
  }
}

/** Shown in the RPC list instead of a key the URL may carry ("plasma-testnet.g.alchemy.com"). */
export const rpcHost = (url: string): string => new URL(url.trim()).hostname;
