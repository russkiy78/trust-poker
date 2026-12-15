// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title Fiat–Shamir challenges (docs/PROTOCOL.md section 2.1).
/// @notice `Ch(st, k) = (keccak256(st ‖ uint8(2k)) ‖ keccak256(st ‖ uint8(2k+1))) mod r`, the 64 bytes
///         read as one big-endian integer: `(hi·2^256 + lo) mod r`.
library Transcript {
    /// @dev Order r of BLS12-381 `G1` (as `G1.R`; repeated as a literal for inline assembly).
    uint256 internal constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    /// @dev 2^256 mod r.
    uint256 internal constant TWO256 = 0x1824b159acc5056f998c4fefecbc4ff55884b7fa0003480200000001fffffffe;

    function challenge(bytes32 st, uint256 k) internal pure returns (uint256 c) {
        assembly ("memory-safe") {
            mstore(0x00, st)
            mstore8(0x20, mul(2, k))
            let hi := keccak256(0x00, 0x21)
            mstore8(0x20, add(mul(2, k), 1))
            let lo := keccak256(0x00, 0x21)
            c := addmod(mulmod(hi, TWO256, R), lo, R)
        }
    }
}
