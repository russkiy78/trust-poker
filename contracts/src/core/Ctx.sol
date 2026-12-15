// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title Proof context (docs/PROTOCOL.md section 1, docs/ARCHITECTURE.md section 5.2).
/// @notice `ctx = keccak256(abi.encode(domain, chainId, core, tableId, handId, seat, owner))`, 32 bytes
///         (no reduction), where `owner` is the seat owner (section 4.5). Every field is
///         ABI-encoded as one 32-byte word. `address(this)` is the core: library code runs in the
///         core's context. The `seat` domain uses `handId = 0`.
library Ctx {
    bytes32 internal constant DOMAIN_SEAT = keccak256("TrustPoker.v2.seat");
    bytes32 internal constant DOMAIN_HAND = keccak256("TrustPoker.v2.hand");
    bytes32 internal constant DOMAIN_ESCROW = keccak256("TrustPoker.v2.escrow");
    bytes32 internal constant DOMAIN_SHUFFLE = keccak256("TrustPoker.v2.shuffle");

    function compute(bytes32 domain, uint256 tableId, uint64 handId, uint8 seat, address owner)
        internal
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(domain, block.chainid, address(this), tableId, handId, seat, owner));
    }
}
