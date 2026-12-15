// SPDX-License-Identifier: MIT OR Apache-2.0
// Nicknames (docs/CLIENT.md §4.2): NameRegistry maps a wallet (the seat OWNER, never the session
// key) to a unique name. The client resolves the owners it shows with one `namesOf(address[])`
// call and keeps the answers for the session: no log reads, so the lobby's requests do not grow
// with the age of the registry. A name another player changes shows after a reload; the owner's
// own change shows at once (`put`).
import type { Address, Chain, PublicClient, Transport } from 'viem';

/** ABI of contracts/src/NameRegistry.sol (from the forge build, functions the client uses). */
export const nameRegistryAbi = [
  { type: 'function', name: 'clearName', inputs: [], outputs: [], stateMutability: 'nonpayable' },
  {
    type: 'function',
    name: 'isAvailable',
    inputs: [
      { name: 'name', type: 'string', internalType: 'string' },
      { name: 'who', type: 'address', internalType: 'address' },
    ],
    outputs: [{ name: '', type: 'bool', internalType: 'bool' }],
    stateMutability: 'view',
  },
  { type: 'function', name: 'nameOf', inputs: [{ name: 'owner', type: 'address', internalType: 'address' }], outputs: [{ name: '', type: 'string', internalType: 'string' }], stateMutability: 'view' },
  {
    type: 'function',
    name: 'namesOf',
    inputs: [{ name: 'owners', type: 'address[]', internalType: 'address[]' }],
    outputs: [{ name: 'out', type: 'string[]', internalType: 'string[]' }],
    stateMutability: 'view',
  },
  { type: 'function', name: 'ownerOf', inputs: [{ name: 'name', type: 'string', internalType: 'string' }], outputs: [{ name: '', type: 'address', internalType: 'address' }], stateMutability: 'view' },
  { type: 'function', name: 'setName', inputs: [{ name: 'name', type: 'string', internalType: 'string' }], outputs: [], stateMutability: 'nonpayable' },
  {
    type: 'event',
    name: 'NameCleared',
    inputs: [
      { name: 'owner', type: 'address', indexed: true, internalType: 'address' },
      { name: 'key', type: 'bytes32', indexed: true, internalType: 'bytes32' },
      { name: 'name', type: 'string', indexed: false, internalType: 'string' },
    ],
    anonymous: false,
  },
  {
    type: 'event',
    name: 'NameSet',
    inputs: [
      { name: 'owner', type: 'address', indexed: true, internalType: 'address' },
      { name: 'key', type: 'bytes32', indexed: true, internalType: 'bytes32' },
      { name: 'name', type: 'string', indexed: false, internalType: 'string' },
    ],
    anonymous: false,
  },
  { type: 'error', name: 'InvalidName', inputs: [] },
  { type: 'error', name: 'NameTaken', inputs: [] },
  { type: 'error', name: 'ReservedName', inputs: [] },
] as const;

// ------------------------------------------------------------------ syntax (mirror of NameRegistry)

export const NAME_MIN = 3;
export const NAME_MAX = 16;
/** NameRegistry.isReserved: names that could pass for the operator or staff of the game. */
export const RESERVED_PREFIXES = ['trust', 'admin', 'dealer', 'system', 'support', 'moderator', 'official', 'staff'] as const;

export type NameProblem =
  | { kind: 'empty' }
  | { kind: 'tooShort' }
  | { kind: 'tooLong' }
  | { kind: 'firstLetter' }
  /** A character outside [a-z0-9_]; `lookalike` when it is a non-ASCII letter that resembles a Latin one. */
  | { kind: 'char'; char: string; lookalike: boolean }
  | { kind: 'doubleUnderscore' }
  | { kind: 'trailingUnderscore' }
  | { kind: 'reserved'; prefix: string };

/** Cyrillic and Greek letters that look like Latin ones (the reason names are ASCII-only). */
const LOOKALIKES = /[аеорсухіјѕԁԛԝАВЕКМНОРСТУХІЈЅԜαβεικμνορτυχΑΒΕΖΗΙΚΜΝΟΡΤΥΧ]/u;

/**
 * The first problem of `name` under NameRegistry's rules, or null when `isValid && !isReserved`:
 * 3–16 characters from [a-z0-9_], a letter first, no "__", no trailing "_", no reserved prefix.
 * Same verdict as the contract; characters are checked first, so a look-alike letter (Cyrillic
 * "а" in "аlice") is named instead of reported as a length or first-letter problem.
 */
export function nameProblem(name: string): NameProblem | null {
  if (name.length === 0) return { kind: 'empty' };
  const chars = [...name];
  for (const c of chars) {
    if (!/^[a-z0-9_]$/.test(c)) return { kind: 'char', char: c, lookalike: LOOKALIKES.test(c) };
  }
  // The contract counts bytes; with ASCII only (checked above) bytes = characters.
  if (name.length < NAME_MIN) return { kind: 'tooShort' };
  if (name.length > NAME_MAX) return { kind: 'tooLong' };
  if (!/^[a-z]/.test(name)) return { kind: 'firstLetter' };
  if (name.endsWith('_')) return { kind: 'trailingUnderscore' };
  if (name.includes('__')) return { kind: 'doubleUnderscore' };
  const prefix = RESERVED_PREFIXES.find((p) => name.startsWith(p));
  if (prefix) return { kind: 'reserved', prefix };
  return null;
}

/** NameRegistry.isValid (syntax only). */
export function isValidName(name: string): boolean {
  const p = nameProblem(name);
  return p === null || p.kind === 'reserved';
}

/** NameRegistry.isReserved. */
export const isReservedName = (name: string): boolean => RESERVED_PREFIXES.some((p) => name.startsWith(p));

/** What typing produces: Latin capitals become small letters (they are never valid), nothing else changes. */
export const normalizeNameInput = (raw: string): string => raw.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());

// ------------------------------------------------------------------ cache

const lower = (a: string) => a.toLowerCase();

/** Names of owners, resolved in batches with `namesOf`, once per session. */
export class NameCache {
  /** lower-case address → name ("" = known to have none). */
  private names = new Map<string, string>();

  constructor(
    private readonly client: PublicClient<Transport, Chain>,
    readonly registry: Address,
  ) {}

  /** The name of `a` if known and set. */
  get(a: string): string | undefined {
    const n = this.names.get(lower(a));
    return n ? n : undefined;
  }

  /** The address was resolved (its name may be ""). */
  known(a: string): boolean {
    return this.names.has(lower(a));
  }

  /** Every known non-empty name, by lower-case address. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [a, n] of this.names) if (n) out[a] = n;
    return out;
  }

  /** Sets a name learnt elsewhere (e.g. right after the owner's own setName). */
  put(a: string, name: string): void {
    this.names.set(lower(a), name);
  }

  /** Resolves the addresses not cached yet with one namesOf call (chunks of 200). True if anything changed. */
  async resolve(addresses: readonly string[]): Promise<boolean> {
    const missing = [...new Set(addresses.map(lower))].filter((a) => !this.names.has(a) && /^0x[0-9a-f]{40}$/.test(a) && !/^0x0{40}$/.test(a));
    if (!missing.length) return false;
    for (let i = 0; i < missing.length; i += 200) {
      const chunk = missing.slice(i, i + 200);
      const out = (await this.client.readContract({ address: this.registry, abi: nameRegistryAbi, functionName: 'namesOf', args: [chunk as Address[]] })) as readonly string[];
      chunk.forEach((a, j) => this.names.set(a, out[j] ?? ''));
    }
    return true;
  }
}
