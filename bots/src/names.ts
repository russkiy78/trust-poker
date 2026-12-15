// SPDX-License-Identifier: MIT OR Apache-2.0
// Nicknames (docs/CLIENT.md §4.2): NameRegistry (contracts/src/NameRegistry.sol) maps an owner
// address to one unique name; setName is sent by the owner. Bots use names starting with "bot_".
// Syntax (checked here before any transaction, as the contract does): 3–16 characters from
// [a-z0-9_], a letter first, no "__", no trailing "_"; reserved prefixes are refused.
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, type Address } from 'viem';
import { REPO_ROOT } from './config';

export const nameRegistryAbi = [
  { type: 'function', name: 'nameOf', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'namesOf', stateMutability: 'view', inputs: [{ name: 'owners', type: 'address[]' }], outputs: [{ name: 'out', type: 'string[]' }] },
  { type: 'function', name: 'isAvailable', stateMutability: 'view', inputs: [{ name: 'name', type: 'string' }, { name: 'who', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'setName', stateMutability: 'nonpayable', inputs: [{ name: 'name', type: 'string' }], outputs: [] },
  { type: 'error', name: 'InvalidName', inputs: [] },
  { type: 'error', name: 'ReservedName', inputs: [] },
  { type: 'error', name: 'NameTaken', inputs: [] },
] as const;

const RESERVED = ['trust', 'admin', 'dealer', 'system', 'support', 'moderator', 'official', 'staff'];

export function isValidName(n: string): boolean {
  return /^[a-z][a-z0-9_]{2,15}$/.test(n) && !n.includes('__') && !n.endsWith('_') && !RESERVED.some((p) => n.startsWith(p));
}

/** Friendly bot names, tried in order; a digit is appended when all are taken. */
export const BOT_NAMES = ['bot_ace', 'bot_river', 'bot_lucky', 'bot_bluff', 'bot_nuts', 'bot_flop', 'bot_turn', 'bot_chip', 'bot_kicker', 'bot_shark'];

/** Candidates for one bot: the friendly names, then the same with a digit (bot_ace2, …). */
export function nameCandidates(taken: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let d = 0; d <= 9; d++) for (const n of BOT_NAMES) out.push(d === 0 ? n : `${n}${d + 1}`);
  return out.filter((n) => isValidName(n) && !taken.has(n));
}

/**
 * Registry address: `--names <address>`, else the record next to the network's deployment
 * (contracts/deployments/<network>-names.json, for that chain id). None on the local anvil.
 */
export function registryAddress(network: { id: string; local: boolean; chainId: number }, override?: string): Address | null {
  if (override) return getAddress(override);
  if (network.local) return null;
  const file = path.join(REPO_ROOT, 'contracts/deployments', `${network.id}-names.json`);
  if (!fs.existsSync(file)) return null;
  const d = JSON.parse(fs.readFileSync(file, 'utf8')) as { chainId: number; registry: string };
  return d.chainId === network.chainId ? getAddress(d.registry) : null;
}
