// SPDX-License-Identifier: UNLICENSED
// Proof context (PROTOCOL §1, ARCHITECTURE §5.2), as `contracts/src/core/Ctx.sol`:
//   ctx = keccak256(abi.encode(DOMAIN, block.chainid, address(this), tableId, handId, seat, owner))
// a bytes32 (no reduction). `owner` is the seat owner (§4.5), not the operator / session address.
// Two domains: `hand` (key proofs of hand and prepared keys) and `shuffle` (shuffle rounds of every
// deck of a hand, the first one and the new decks of §9).
import { encodeAbiParameters, keccak256, toBytes, type Address, type Hex } from 'viem';

export type ContextDomain = 'hand' | 'shuffle';

/** DOMAIN = keccak256("TrustPoker.v2.<domain>") (UTF-8 bytes). */
export const DOMAINS: Readonly<Record<ContextDomain, Hex>> = {
  hand: keccak256(toBytes('TrustPoker.v2.hand')),
  shuffle: keccak256(toBytes('TrustPoker.v2.shuffle')),
};

export interface ContextParams {
  domain: ContextDomain;
  chainId: bigint;
  core: Address;
  tableId: bigint;
  handId: bigint;
  /** Seat index 0..8. */
  seat: number;
  /** Seat owner (§4.5). */
  owner: Address;
}

/** abi.encode pads every static value to 32 bytes, so integer widths do not matter. */
export function proofContext(p: ContextParams): Hex {
  const encoded = encodeAbiParameters(
    [
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'uint64' },
      { type: 'uint8' },
      { type: 'address' },
    ],
    [DOMAINS[p.domain], p.chainId, p.core, p.tableId, p.handId, p.seat, p.owner],
  );
  return keccak256(encoded);
}
