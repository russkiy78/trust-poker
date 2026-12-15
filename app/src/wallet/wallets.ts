// SPDX-License-Identifier: MIT OR Apache-2.0
// Owner wallets (docs/CLIENT.md §3.1): a browser wallet over EIP-1193 (discovered with EIP-6963,
// falling back to window.ethereum) or the built-in wallet (key encrypted with a password, kept in
// IndexedDB or, in the desktop shell, in the app data directory).
import {
  createWalletClient,
  custom,
  getAddress,
  numberToHex,
  type Account,
  type Address,
  type Chain,
  type EIP1193Provider,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { eip1193Owner, localOwner, policyFees, pollReceipt, walletFor, type Clients, type OwnerWallet } from '@trust-poker/core';
import type { AppConfig } from '../config/config';
import { kvDelete, kvGet, kvSet } from '../storage/kv';
import { loadDesktopAdapter } from './desktop';
import { decryptPrivateKey, encryptPrivateKey, normalizePrivateKey, parseBackup, type EncryptedKey } from './keystore';

export interface AppWallet {
  kind: 'browser' | 'builtin';
  name: string;
  address: Address;
  /** EIP-712 signing (master key, grant). */
  owner: OwnerWallet;
  /** Owner transactions: chips claim, gas transfer, setOperator, revokeGrant. */
  client: WalletClient<Transport, Chain, Account>;
  /** The browser wallet's EIP-1193 provider (chain id, chainChanged, network switch). */
  provider?: EIP1193Provider;
}

// ------------------------------------------------------------------ built-in wallet

const BUILTIN_ID = 'builtin';

// Desktop: the shell stores opaque bytes in its app data directory; they are the same encrypted
// keystore JSON (the shell never sees a plaintext key, desktop/README.md).
async function readKeystore(): Promise<EncryptedKey | null> {
  const desktop = await loadDesktopAdapter();
  if (desktop) {
    const raw = await desktop.walletStore.load();
    return raw ? parseBackup(new TextDecoder().decode(raw)) : null;
  }
  return (await kvGet<EncryptedKey>('wallets', BUILTIN_ID)) ?? null;
}

async function writeKeystore(k: EncryptedKey): Promise<void> {
  const desktop = await loadDesktopAdapter();
  if (desktop) return desktop.walletStore.save(new TextEncoder().encode(JSON.stringify(k)));
  await kvSet('wallets', BUILTIN_ID, k);
}

/** Address of the stored built-in wallet (locked), if any. */
export async function storedBuiltInWallet(): Promise<Address | null> {
  return (await readKeystore())?.address ?? null;
}

export async function forgetBuiltInWallet(): Promise<void> {
  const desktop = await loadDesktopAdapter();
  if (desktop) await desktop.walletStore.remove();
  await kvDelete('wallets', BUILTIN_ID);
}

function builtIn(clients: Clients, privateKey: Hex): AppWallet {
  const account = privateKeyToAccount(privateKey);
  return { kind: 'builtin', name: 'Built-in wallet', address: account.address, owner: localOwner(account), client: walletFor(clients, account) };
}

/** Creates a new key (or stores an imported one), encrypts it with the password and unlocks it. */
export async function createBuiltInWallet(clients: Clients, password: string, importKey?: string): Promise<AppWallet> {
  const pk = importKey ? normalizePrivateKey(importKey) : generatePrivateKey();
  await writeKeystore(await encryptPrivateKey(pk, password));
  return builtIn(clients, pk);
}

/** Restores a backup file (the exported keystore JSON) and unlocks it with its password. */
export async function restoreBuiltInWallet(clients: Clients, backupJson: string, password: string): Promise<AppWallet> {
  const k = parseBackup(backupJson);
  const pk = await decryptPrivateKey(k, password);
  await writeKeystore(k);
  return builtIn(clients, pk);
}

export async function unlockBuiltInWallet(clients: Clients, password: string): Promise<AppWallet> {
  const k = await readKeystore();
  if (!k) throw new Error('no built-in wallet on this device');
  return builtIn(clients, await decryptPrivateKey(k, password));
}

/** Export: the encrypted keystore (safe to store as a file) and, after the password check, the raw key. */
export async function exportBuiltInWallet(password: string): Promise<{ backup: string; privateKey: Hex; address: Address }> {
  const k = await readKeystore();
  if (!k) throw new Error('no built-in wallet on this device');
  const privateKey = await decryptPrivateKey(k, password);
  return { backup: JSON.stringify(k, null, 2), privateKey, address: k.address };
}

// ------------------------------------------------------------------ browser wallets (EIP-1193 / EIP-6963)

export interface BrowserWalletInfo {
  /** EIP-6963 rdns, or 'injected' for window.ethereum. */
  id: string;
  name: string;
  icon?: string;
  provider: EIP1193Provider;
}

interface AnnounceDetail {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: EIP1193Provider;
}

/** Wallets announced through EIP-6963 within `waitMs`, plus window.ethereum if nothing announced. */
export function discoverBrowserWallets(waitMs = 300): Promise<BrowserWalletInfo[]> {
  if (typeof window === 'undefined') return Promise.resolve([]);
  return new Promise((resolve) => {
    const found = new Map<string, BrowserWalletInfo>();
    const on = (ev: Event) => {
      const d = (ev as CustomEvent<AnnounceDetail>).detail;
      if (d?.info?.rdns && d.provider) found.set(d.info.rdns, { id: d.info.rdns, name: d.info.name, icon: d.info.icon, provider: d.provider });
    };
    window.addEventListener('eip6963:announceProvider', on);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    setTimeout(() => {
      window.removeEventListener('eip6963:announceProvider', on);
      const injected = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
      if (found.size === 0 && injected) found.set('injected', { id: 'injected', name: 'Browser wallet', provider: injected });
      resolve([...found.values()]);
    }, waitMs);
  });
}

/**
 * Switches the wallet to the configured chain; on 4902 (unknown chain) adds it from config.json:
 * chain id, name, the first RPC URL, native currency and explorer (docs/TESTER_GUIDE.md §2).
 */
/** The chain id the wallet is on now. */
export async function walletChainId(provider: EIP1193Provider): Promise<number> {
  return Number(BigInt((await provider.request({ method: 'eth_chainId' })) as string));
}

export async function ensureChain(provider: EIP1193Provider, cfg: AppConfig): Promise<void> {
  const want = numberToHex(cfg.network.chainId);
  const have = (await provider.request({ method: 'eth_chainId' })) as string;
  if (have?.toLowerCase() === want) return;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: want,
          chainName: cfg.network.name,
          nativeCurrency: cfg.network.nativeCurrency,
          rpcUrls: cfg.network.rpcUrls.slice(0, 1),
          ...(cfg.network.explorerUrl ? { blockExplorerUrls: [cfg.network.explorerUrl] } : {}),
        },
      ],
    } as never);
  }
}

/** Requests that are the reconnection itself (never retried by `reauthorizing`). */
const REAUTH_METHODS = new Set(['eth_requestAccounts', 'wallet_requestPermissions', 'wallet_switchEthereumChain', 'wallet_addEthereumChain']);

/**
 * The provider's `request`, asking the wallet once to reconnect this site when it answers 4100
 * ("the requested method and/or account has not been authorized by the user"; MetaMask docs:
 * eth_sendTransaction, wallet_switchEthereumChain). MetaMask keeps a site's permission per account
 * and per network, so a site connected while the beta ran on another network may be authorized for
 * the account but not for this network (seen 2026-12-01 after the move to Plasma: setName failed
 * with 4100). wallet_requestPermissions shows the wallet's connect dialog, wallet_switchEthereumChain
 * asks for this network if still needed, and the request is sent once more.
 */
export function reauthorizing(p: EIP1193Provider, chainId: number): EIP1193Provider['request'] {
  return (async (args: { method: string; params?: unknown }) => {
    try {
      return await p.request(args as never);
    } catch (e) {
      if ((e as { code?: number }).code !== 4100 || REAUTH_METHODS.has(args.method)) throw e;
      await p.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] } as never);
      await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: numberToHex(chainId) }] } as never).catch(() => {});
      return await p.request(args as never);
    }
  }) as EIP1193Provider['request'];
}

/**
 * Connects a browser wallet. `silent`: only use an already authorized account (eth_accounts, no
 * prompt) — used after a reload. Transactions and signatures go through `reauthorizing`.
 */
export async function connectBrowserWallet(info: BrowserWalletInfo, _cfg: AppConfig, clients: Clients, silent = false): Promise<AppWallet | null> {
  const p = info.provider;
  const accounts = (await p.request({ method: silent ? 'eth_accounts' : 'eth_requestAccounts' } as never)) as string[];
  if (!accounts?.length) {
    if (silent) return null;
    throw new Error('the wallet returned no account');
  }
  // No network switch here: it is a separate, explained step of the connection wizard (CLIENT §4.1).
  const address = getAddress(accounts[0]!);
  const request = reauthorizing(p, clients.chain.id);
  const client = createWalletClient({ account: address, chain: clients.chain, transport: custom({ request }) }) as unknown as WalletClient<Transport, Chain, Account>;
  return { kind: 'browser', name: info.name, address, owner: eip1193Owner({ request } as EIP1193Provider, address), client, provider: p };
}

// ------------------------------------------------------------------ native transfers

/**
 * Gas-token transfer with the network profile's fee policy (maxFeePerGas = max(floor, 2 × base) +
 * tip); waits for the receipt. A local account (built-in wallet) gets chain id, nonce, gas and fees
 * up front, so viem never calls `eth_fillTransaction` (some RPC endpoints refuse it, e.g. with HTTP 403).
 */
export async function sendNative(publicClient: PublicClient<Transport, Chain>, wallet: WalletClient<Transport, Chain, Account>, to: Address, value: bigint): Promise<Hash> {
  const chainId = publicClient.chain.id;
  const fees = policyFees(chainId, (await publicClient.getBlock({ blockTag: 'latest' })).baseFeePerGas) ?? {};
  const from = wallet.account.address;
  const explicit =
    wallet.account.type === 'local'
      ? {
          chainId,
          nonce: await publicClient.getTransactionCount({ address: from, blockTag: 'pending' }),
          gas: await publicClient.estimateGas({ account: from, to, value, prepare: false } as never),
        }
      : {};
  const hash = await wallet.sendTransaction({ account: wallet.account, chain: publicClient.chain, to, value, ...explicit, ...fees } as never);
  const r = await pollReceipt(publicClient, hash);
  if (r.status !== 'success') throw new Error('transfer reverted');
  return hash;
}
