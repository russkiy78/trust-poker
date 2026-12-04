// SPDX-License-Identifier: UNLICENSED
// Private-table invites (docs/CLIENT.md §4, client decisions): the host derives a per-table
// invite key from its master secret (deriveInviteKey, `n` = rotation counter), sets its address as
// `inviteSigner`, and shares `…/#/join/<tableId>/<inviteKey>`. The key stays in the URL fragment
// (never sent to a server). Any holder signs `Invite(tableId, owner)` for their own owner address.
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { deriveInviteKey } from '@trust-poker/core';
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

/** Parses an invite link or bare fragment (`#/join/<id>/<key>`). */
export function parseInviteLink(text: string): { tableId: bigint; key: Hex } | null {
  const m = /#\/join\/(\d+)\/(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/.exec(text.trim());
  return m ? { tableId: BigInt(m[1]!), key: m[2]!.toLowerCase() as Hex } : null;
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
