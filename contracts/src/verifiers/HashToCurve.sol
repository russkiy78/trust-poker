// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title RFC 9380 hash_to_curve for BLS12-381 `G1`, suite BLS12381G1_XMD:SHA-256_SSWU_RO_
///        (docs/PROTOCOL.md section 2.6; RFC 9380 §5.3.1, §8.8.1; docs/references/).
/// @notice expand_message_xmd with the SHA-256 precompile (len_in_bytes = 128), each 64-byte half
///         reduced mod p with MODEXP, `BLS12_MAP_FP_TO_G1` (SSWU, 11-isogeny and cofactor clearing,
///         EIP-2537 field_to_curve) of both field elements, `BLS12_G1ADD`. Clearing the cofactor of
///         each image and adding equals clearing it once after the addition (it is a scalar
///         multiplication). Own implementation from the RFC.
library HashToCurve {
    /// @dev p as a 64-byte big-endian value (MODEXP modulus).
    bytes internal constant P_BYTES =
        hex"000000000000000000000000000000001a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab";

    /// @notice hash_to_curve(msg) with domain separation tag `dst` (1..255 bytes): the 128-byte
    ///         EIP-2537 encoding of the point.
    function hashToG1(bytes memory m, bytes memory dst) internal view returns (bytes memory) {
        require(dst.length > 0 && dst.length < 256, "hash_to_curve: DST");
        bytes memory dstPrime = abi.encodePacked(dst, uint8(dst.length));
        // b_0 = H(Z_pad ‖ msg ‖ I2OSP(128, 2) ‖ I2OSP(0, 1) ‖ DST'); b_1 = H(b_0 ‖ 1 ‖ DST');
        // b_i = H((b_0 ⊕ b_(i−1)) ‖ i ‖ DST')
        bytes32 b0 = sha256(abi.encodePacked(bytes32(0), bytes32(0), m, uint16(128), uint8(0), dstPrime));
        bytes32 b1 = sha256(abi.encodePacked(b0, uint8(1), dstPrime));
        bytes32 b2 = sha256(abi.encodePacked(b0 ^ b1, uint8(2), dstPrime));
        bytes32 b3 = sha256(abi.encodePacked(b0 ^ b2, uint8(3), dstPrime));
        bytes32 b4 = sha256(abi.encodePacked(b0 ^ b3, uint8(4), dstPrime));
        bytes memory q0 = _map(_modP(b1, b2));
        bytes memory q1 = _map(_modP(b3, b4));
        (bool ok, bytes memory sum) = address(0x0b).staticcall(bytes.concat(q0, q1));
        require(ok && sum.length == 128, "hash_to_curve: add");
        return sum;
    }

    /// @dev OS2IP(hi ‖ lo) mod p as a 64-byte field element (MODEXP with exponent 1).
    function _modP(bytes32 hi, bytes32 lo) private view returns (bytes memory) {
        (bool ok, bytes memory out) = address(0x05)
            .staticcall(abi.encodePacked(uint256(64), uint256(1), uint256(64), hi, lo, uint8(1), P_BYTES));
        require(ok && out.length == 64, "hash_to_curve: modexp");
        return out;
    }

    function _map(bytes memory u) private view returns (bytes memory) {
        (bool ok, bytes memory q) = address(0x10).staticcall(u);
        require(ok && q.length == 128, "hash_to_curve: map");
        return q;
    }
}
