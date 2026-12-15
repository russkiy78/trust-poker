// SPDX-License-Identifier: MIT OR Apache-2.0
// Private-table invite links (docs/CLIENT.md §4, decisions table): the host shares
// `…/#/join/<tableId>/<inviteKey>`; the key stays in the URL fragment. Any holder signs
// `Invite(tableId, owner)` with it for their own owner address (core's signInvite). The link's key
// must still be the table's inviteSigner (a rotated link is refused before any transaction).
import { getAddress, isHex, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

export interface InviteLink {
  tableId: bigint;
  /** Invite private key from the fragment: in memory only, never logged. */
  key: Hex;
}

/** Parses a full invite link or a bare fragment (`#/join/<id>/<key>`). */
export function parseInviteLink(text: string): InviteLink | null {
  const m = /#\/join\/(\d+)\/(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/.exec(text.trim());
  if (!m) return null;
  const key = m[2]!.toLowerCase() as Hex;
  return isHex(key) ? { tableId: BigInt(m[1]!), key } : null;
}

/** Address that signs invites made with `key` (compared with the table's inviteSigner). */
export const inviteSigner = (key: Hex): Address => getAddress(privateKeyToAddress(key));
