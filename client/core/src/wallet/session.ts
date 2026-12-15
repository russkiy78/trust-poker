// SPDX-License-Identifier: MIT OR Apache-2.0
// Wallet and session flow (docs/CLIENT.md §3.2; PROTOCOL.md §4.5, §11):
//   1. master secret S: the owner signs MasterKey twice, the signatures are compared, S = keccak(sig)
//   2. session key number k derived from S (secp256k1); the client shows its address
//   3. the owner signs one SessionGrant (default: the table being joined, budget = buy-in + bond +
//      top-up headroom, expiry 24 h)
//   4. gas: a native transfer owner → session is *proposed* (the network profile's session budget in
//      the gas token, raised when fees are high; chain/network.ts sessionGasBudget), the owner's
//      wallet sends it
//   5. every game transaction is then signed by the session key without prompts
//   6. recovery on a new device: re-sign MasterKey → same S → the same session key (found by
//      matching the seat's operator), hand keys and cards from chain data
//   7. rotation: setOperator(tableId, session(k + 1)), revokeGrant(grantId) — owner transactions
import {
  createWalletClient,
  custom,
  hashTypedData,
  recoverTypedDataAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
  type LocalAccount,
  type TypedDataDomain,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { operatorConsentTypedData, sessionGrantTypedData } from '../chain/eip712';
import type { SessionGrant } from '../chain/types';
import { deriveMasterSecret, deriveSessionKey, type SessionKey } from '../protocol/keys';
import { bytesToBigInt, cryptoRandom, type RandomSource } from '../protocol/random';

/** EIP-712 payload as the wallet signs it. */
export interface TypedDataPayload {
  domain: TypedDataDomain;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** The owner's wallet as the session flow needs it: an address and EIP-712 signing. */
export interface OwnerWallet {
  address: Address;
  signTypedData(data: TypedDataPayload): Promise<Hex>;
}

/** Owner wallet backed by an EIP-1193 provider (browser wallets: MetaMask, Rabby, …). */
export function eip1193Owner(provider: EIP1193Provider, address: Address): OwnerWallet {
  const client = createWalletClient({ account: address, transport: custom(provider) });
  return {
    address,
    signTypedData: (data) => client.signTypedData({ account: address, ...(data as object) } as never),
  };
}

/** Owner wallet from a local account (built-in wallet; dev accounts of the test UI). */
export function localOwner(account: LocalAccount): OwnerWallet {
  return { address: account.address, signTypedData: (data) => account.signTypedData(data as never) };
}

export interface SessionScope {
  chainId: bigint;
  core: Address;
  owner: Address;
}

/** Step 1: S from two MasterKey signatures, compared (throws NonDeterministicSignerError). */
export function masterSecretFrom(owner: OwnerWallet, chainId: bigint, core: Address): Promise<Uint8Array> {
  return deriveMasterSecret(owner as never, chainId, core);
}

/** Step 2: session key number k (k + 1 replaces it, §11). */
export function sessionKey(master: Uint8Array, scope: SessionScope, k = 0n): SessionKey {
  return deriveSessionKey(master, scope, k);
}

/** Default grant lifetime (CLIENT §3.2). */
export const GRANT_TTL_SECONDS = 24n * 60n * 60n;

/** Minimum default grant budget in play chips (CLIENT §3.2). */
export const MIN_GRANT_BUDGET = 10_000n;

/**
 * Step 3: the default grant (CLIENT §3.2): one per device per day, `tableId = 0` (any
 * table), `maxLock` = the owner's choice, default max(5 × the largest buy-in used, 10 000), expiry
 * 24 h from `now` (seconds, chain time), random salt.
 */
export function defaultGrant(args: {
  owner: Address;
  session: Address;
  now: bigint;
  /** Owner-chosen budget; overrides the default. */
  maxLock?: bigint;
  /** Largest buy-in the owner has used (for the default budget). */
  largestBuyIn?: bigint;
  /** 0 = any table (default). */
  tableId?: bigint;
  ttlSeconds?: bigint;
  rng?: RandomSource;
}): SessionGrant {
  const byHistory = 5n * (args.largestBuyIn ?? 0n);
  return {
    owner: args.owner,
    session: args.session,
    tableId: args.tableId ?? 0n,
    maxLock: args.maxLock ?? (byHistory > MIN_GRANT_BUDGET ? byHistory : MIN_GRANT_BUDGET),
    expiry: args.now + (args.ttlSeconds ?? GRANT_TTL_SECONDS),
    salt: bytesToBigInt((args.rng ?? cryptoRandom).bytes(32)),
  };
}

export interface SignedGrant {
  grant: SessionGrant;
  /** Owner's EIP-712 signature (the `grantSig` of `join`). */
  signature: Hex;
  /** EIP-712 hash of the grant in the core's domain = the core's `grantId(grant)`. */
  grantId: Hex;
}

/** Signs a SessionGrant with the owner wallet and checks the signature recovers to the owner. */
export async function signGrant(owner: OwnerWallet, chainId: bigint, core: Address, grant: SessionGrant): Promise<SignedGrant> {
  if (grant.owner.toLowerCase() !== owner.address.toLowerCase()) throw new Error('signGrant: grant.owner is not the signing wallet');
  const typed = sessionGrantTypedData(chainId, core, grant);
  const signature = await owner.signTypedData(typed as unknown as TypedDataPayload);
  const signer = await recoverTypedDataAddress({ ...typed, signature });
  if (signer.toLowerCase() !== owner.address.toLowerCase()) {
    // A contract wallet (ERC-1271) signs differently; the core accepts it, but it cannot be checked here.
    console.warn('signGrant: signature does not recover to the owner (contract wallet?)');
  }
  return { grant, signature, grantId: hashTypedData(typed) };
}

export interface TransferProposal {
  from: Address;
  to: Address;
  /** Gas-token amount in its smallest units. */
  value: bigint;
  reason: string;
}

/**
 * Step 4: a native transfer owner → session that tops the session up to `budget.target`, or null
 * when the balance is still at least `budget.min` (chain/network.ts sessionGasBudget). The
 * owner's wallet sends it (one prompt).
 */
export function gasFundingProposal(args: {
  owner: Address;
  session: Address;
  sessionBalance: bigint;
  budget: { min: bigint; target: bigint };
}): TransferProposal | null {
  if (args.sessionBalance >= args.budget.min) return null;
  return {
    from: args.owner,
    to: args.session,
    value: args.budget.target - args.sessionBalance,
    reason: `gas for the session key ${args.session}`,
  };
}

/**
 * Step 6 (recovery on a new device): the session key number k whose address is one of the
 * given operators (e.g. the operator of the owner's seat from tableView), scanning k = 0..maxK.
 */
export function findSessionKey(master: Uint8Array, scope: SessionScope, operators: readonly Address[], maxK = 32): SessionKey | null {
  const wanted = new Set(operators.map((a) => a.toLowerCase()));
  for (let k = 0n; k <= BigInt(maxK); k++) {
    const key = sessionKey(master, scope, k);
    if (wanted.has(key.address.toLowerCase())) return key;
  }
  return null;
}

/**
 * Step 7 (rotation, e.g. a lost session device): the next session key k + 1 and its
 * OperatorConsent signature for `setOperator(tableId, next.address, consent)` (announced: the
 * new operator must consent). The owner then sends setOperator.
 */
export async function rotateSession(
  master: Uint8Array,
  scope: SessionScope,
  tableId: bigint,
  currentK: bigint,
): Promise<{ next: SessionKey; consent: Hex }> {
  const next = sessionKey(master, scope, currentK + 1n);
  const consent = await privateKeyToAccount(next.privateKey).signTypedData(
    operatorConsentTypedData(scope.chainId, scope.core, tableId, scope.owner, next.address),
  );
  return { next, consent };
}

/** Steps 1 + 6 together: re-derive S with the owner wallet and find the active session key. */
export async function recoverSession(
  owner: OwnerWallet,
  scope: Omit<SessionScope, 'owner'>,
  operators: readonly Address[],
): Promise<{ master: Uint8Array; session: SessionKey | null }> {
  const master = await masterSecretFrom(owner, scope.chainId, scope.core);
  return { master, session: findSessionKey(master, { ...scope, owner: owner.address }, operators) };
}
