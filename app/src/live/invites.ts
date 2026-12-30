// SPDX-License-Identifier: MIT OR Apache-2.0
// Private-table invites (docs/CLIENT.md §4, client decisions): the host derives a per-table
// invite key from its master secret (deriveInviteKey, `n` = rotation counter), sets its address as
// `inviteSigner`, and shares `…/?money=<test or real>#/join/<tableId>/<inviteKey>`. The key stays in
// the URL fragment (never sent to a server). Any holder signs `Invite(tableId, owner)` for their own
// owner address.
import { getAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { deriveInviteKey } from '@trust-poker/core';
import { modeInSearch, type MoneyMode } from '../config/moneyMode';
import { kvGet, kvSet } from '../storage/kv';

export interface InviteScope {
  chainId: bigint;
  core: Address;
}

/** Link to share: the page URL without fragment, plus `#/join/<tableId>/<key>`. */
export function inviteLink(pageUrl: string, tableId: bigint, key: Hex): string {
  const base = pageUrl.split('#')[0]!;
  return `${base}#/join/${tableId}/${key}`;
}

/**
 * Parses an invite link or bare fragment (`#/join/<id>/<key>`). `mode`: the network the link's address
 * names (CLIENT §1.1), test money when it names none, or null for a bare fragment (no address: the
 * network this window is on).
 */
export function parseInviteLink(text: string): { tableId: bigint; key: Hex; mode: MoneyMode | null } | null {
  const m = /^(.*?)#\/join\/(\d+)\/(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/s.exec(text.trim());
  if (!m) return null;
  // The address may stand in a message: only its query counts.
  const page = m[1]!.split(/\s/).pop()!;
  const mode = page === '' ? null : (modeInSearch(page.includes('?') ? page.slice(page.indexOf('?')) : '') ?? 'test');
  return { tableId: BigInt(m[2]!), key: m[3]!.toLowerCase() as Hex, mode };
}

/** Address that signs invites made with `key`. */
export const inviteSigner = (key: Hex): Address => getAddress(privateKeyToAddress(key));

/**
 * The link's key is the table's current invite key. After "rotate link" the old key no longer
 * matches `inviteSigner`: the client says so before any prompt, proof or transaction.
 */
export const inviteKeyMatches = (key: Hex, onChainSigner: Address): boolean => inviteSigner(key).toLowerCase() === onChainSigner.toLowerCase();

/** Joining with an invite link that was replaced by the host. */
export class InviteStaleError extends Error {
  constructor(readonly tableId: bigint) {
    super(`the invite link of table ${tableId} no longer works (the host replaced it): ask for the new link`);
  }
}

/**
 * Current rotation counter `n` of a table hosted by this owner: the derived key whose address is
 * the on-chain `inviteSigner` (scanning n = 0..maxN), or null if none matches.
 */
export function currentInviteKey(
  master: Uint8Array,
  scope: InviteScope,
  tableId: bigint,
  host: Address,
  onChainSigner: Address,
  maxN = 64,
): { privateKey: Hex; n: bigint } | null {
  for (let n = 0n; n <= BigInt(maxN); n++) {
    const k = deriveInviteKey(master, { ...scope, tableId, host }, n);
    if (k.address.toLowerCase() === onChainSigner.toLowerCase()) return { privateKey: k.privateKey, n };
  }
  return null;
}

/**
 * CLIENT §3 "Closing a private table": the invite signer that closes a table. The next derived key
 * after the current one, so a later "Rotate link" goes on from it; a random key when the current
 * signer is not a derived one, since rotating from n = 0 would bring the first link back.
 */
export function closingInviteSigner(master: Uint8Array, scope: InviteScope, tableId: bigint, host: Address, onChainSigner: Address): Address {
  const cur = currentInviteKey(master, scope, tableId, host, onChainSigner);
  return cur ? deriveInviteKey(master, { ...scope, tableId, host }, cur.n + 1n).address : privateKeyToAddress(generatePrivateKey());
}

const storeKey = (s: InviteScope) => `invites:${s.chainId}:${s.core.toLowerCase()}`;

/** Invite keys this device holds, by table id (decimal string). */
export async function loadInvites(s: InviteScope): Promise<Record<string, Hex>> {
  return (await kvGet<Record<string, Hex>>('state', storeKey(s))) ?? {};
}

export async function saveInvite(s: InviteScope, tableId: bigint, key: Hex): Promise<Record<string, Hex>> {
  const all = { ...(await loadInvites(s)), [tableId.toString()]: key };
  await kvSet('state', storeKey(s), all);
  return all;
}

/** Drops the invite key of a table (a closed or removed private table). */
export async function forgetInvite(s: InviteScope, tableId: bigint): Promise<Record<string, Hex>> {
  const all = { ...(await loadInvites(s)) };
  delete all[tableId.toString()];
  await kvSet('state', storeKey(s), all);
  return all;
}

const hiddenKey = (s: InviteScope) => `hiddenTables:${s.chainId}:${s.core.toLowerCase()}`;

/** Private tables this device does not list (CLIENT §3 "Closing a private table"), as decimal strings. */
export async function loadHiddenTables(s: InviteScope): Promise<string[]> {
  return (await kvGet<string[]>('state', hiddenKey(s))) ?? [];
}

/** Adds (`hidden`) or removes a table from the hidden list; returns the new list. */
export async function setTableHidden(s: InviteScope, tableId: bigint, hidden: boolean): Promise<string[]> {
  const id = tableId.toString();
  const now = await loadHiddenTables(s);
  if (now.includes(id) === hidden) return now;
  const next = hidden ? [...now, id] : now.filter((x) => x !== id);
  await kvSet('state', hiddenKey(s), next);
  return next;
}
