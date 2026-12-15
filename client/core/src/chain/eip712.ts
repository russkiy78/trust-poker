// SPDX-License-Identifier: MIT OR Apache-2.0
// EIP-712 messages in the core contract's domain (PROTOCOL.md §4.3, §4.5, §11).
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { coreDomain } from '../protocol/keys';
import type { SessionGrant } from './types';

export const INVITE_TYPES = {
  Invite: [
    { name: 'tableId', type: 'uint256' },
    { name: 'player', type: 'address' },
  ],
} as const;

export const SESSION_GRANT_TYPES = {
  SessionGrant: [
    { name: 'owner', type: 'address' },
    { name: 'session', type: 'address' },
    { name: 'tableId', type: 'uint256' },
    { name: 'maxLock', type: 'uint128' },
    { name: 'expiry', type: 'uint64' },
    { name: 'salt', type: 'uint256' },
  ],
} as const;

/** Invite(uint256 tableId, address player), player = the seat owner (§4.3). */
export function inviteTypedData(chainId: bigint, core: Address, tableId: bigint, owner: Address) {
  return {
    domain: coreDomain(chainId, core),
    types: INVITE_TYPES,
    primaryType: 'Invite' as const,
    message: { tableId, player: owner },
  };
}

/** Signs an invite with the invite private key from the link (TEST_UI.md §4.1). */
export async function signInvite(inviteKey: Hex, chainId: bigint, core: Address, tableId: bigint, owner: Address): Promise<Hex> {
  return privateKeyToAccount(inviteKey).signTypedData(inviteTypedData(chainId, core, tableId, owner));
}

export function newInviteKey(): { privateKey: Hex; signer: Address } {
  const privateKey = generatePrivateKey();
  return { privateKey, signer: privateKeyToAccount(privateKey).address };
}

/** OperatorConsent(uint256 tableId, address owner, address operator): signed by the NEW operator for `setOperator` (§4.5). */
export const OPERATOR_CONSENT_TYPES = {
  OperatorConsent: [
    { name: 'tableId', type: 'uint256' },
    { name: 'owner', type: 'address' },
    { name: 'operator', type: 'address' },
  ],
} as const;

export function operatorConsentTypedData(chainId: bigint, core: Address, tableId: bigint, owner: Address, operator: Address) {
  return {
    domain: coreDomain(chainId, core),
    types: OPERATOR_CONSENT_TYPES,
    primaryType: 'OperatorConsent' as const,
    message: { tableId, owner, operator },
  };
}

/** SessionGrant typed data (§4.5). */
export function sessionGrantTypedData(chainId: bigint, core: Address, grant: SessionGrant) {
  return {
    domain: coreDomain(chainId, core),
    types: SESSION_GRANT_TYPES,
    primaryType: 'SessionGrant' as const,
    message: grant,
  };
}

export function inviteLink(tableId: bigint, inviteKey: Hex): string {
  return `${location.origin}${location.pathname}#/table/${tableId}?invite=${inviteKey}`;
}
