// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point} from "../interfaces/ITrustPokerTypes.sol";

/// @notice A `G1` point in storage (docs/ARCHITECTURE.md A11): `hi = xHi << 128 | yHi`, `xLo`, `yLo`.
///         Only valid points (canonical, so `xHi, yHi < 2^128`) are ever stored.
struct PointS {
    uint256 hi;
    uint256 xLo;
    uint256 yLo;
}

/// @title BLS12-381 `G1` helpers on the EIP-2537 precompiles (docs/PROTOCOL.md sections 1, 2.7).
/// @notice `add` uses `BLS12_G1ADD`, which performs no subgroup check: callers add only points that
///         were validated by a `G1MSM` (a verifier call) or come from storage (§13 inv. 14).
library G1 {
    /// @notice Order of `G1`.
    uint256 internal constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    /// @notice Base field modulus p as the two words of its 64-byte EIP-2537 encoding.
    uint256 internal constant P_HI = 0x1a0111ea397fe69a4b1ba7b6434bacd7;
    uint256 internal constant P_LO = 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab;
    /// @notice The generator G (EIP-2537 encoding as four words).
    uint256 internal constant G_X_HI = 0x17f1d3a73197d7942695638c4fa9ac0f;
    uint256 internal constant G_X_LO = 0xc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb;
    uint256 internal constant G_Y_HI = 0x08b3f481e3aaa0f1a09e30ed741d8ae4;
    uint256 internal constant G_Y_LO = 0xfcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1;

    error G1AddFailed();

    function generator() internal pure returns (Point memory) {
        return Point(G_X_HI, G_X_LO, G_Y_HI, G_Y_LO);
    }

    function isZero(Point memory a) internal pure returns (bool) {
        return a.xHi | a.xLo | a.yHi | a.yLo == 0;
    }

    function isZeroCd(Point calldata a) internal pure returns (bool) {
        return a.xHi | a.xLo | a.yHi | a.yLo == 0;
    }

    // ------------------------------------------------------------------ storage

    function store(PointS storage s, Point memory a) internal {
        s.hi = (a.xHi << 128) | a.yHi;
        s.xLo = a.xLo;
        s.yLo = a.yLo;
    }

    function storeCd(PointS storage s, Point calldata a) internal {
        s.hi = (a.xHi << 128) | a.yHi;
        s.xLo = a.xLo;
        s.yLo = a.yLo;
    }

    function load(PointS storage s) internal view returns (Point memory a) {
        uint256 hi = s.hi;
        a.xHi = hi >> 128;
        a.xLo = s.xLo;
        a.yHi = hi & type(uint128).max;
        a.yLo = s.yLo;
    }

    function copy(PointS storage to, PointS storage from) internal {
        to.hi = from.hi;
        to.xLo = from.xLo;
        to.yLo = from.yLo;
    }

    // ------------------------------------------------------------------ arithmetic

    /// @notice a + b with `BLS12_G1ADD`. Reverts unless the precompile succeeds and returns the
    ///         128 bytes of a point (§2.7); it never fails for valid points.
    function add(Point memory a, Point memory b) internal view returns (Point memory c) {
        bool ok;
        assembly ("memory-safe") {
            let input := mload(0x40)
            mcopy(input, a, 128)
            mcopy(add(input, 128), b, 128)
            ok := staticcall(gas(), 0x0b, input, 256, c, 128)
            ok := and(ok, eq(returndatasize(), 128))
        }
        if (!ok) revert G1AddFailed();
    }

    /// @notice −a: `(x, p − y)`; the identity stays the identity.
    function neg(Point memory a) internal pure returns (Point memory) {
        if (isZero(a)) return a;
        uint256 borrow = a.yLo > P_LO ? 1 : 0;
        uint256 lo;
        unchecked {
            lo = P_LO - a.yLo;
        }
        return Point(a.xHi, a.xLo, P_HI - a.yHi - borrow, lo);
    }

    function sub(Point memory a, Point memory b) internal view returns (Point memory) {
        return add(a, neg(b));
    }

    /// @notice Σ k_i·P_i with one `G1MSM` call; reverts if a point is invalid or the answer is not
    ///         the 128 bytes of a point (§2.7). Every point is validated by the precompile
    ///         (canonical, on the curve, in `G1`).
    function msm(Point[] memory pts, uint256[] memory ks) internal view returns (Point memory out) {
        uint256 k = pts.length;
        require(k > 0 && ks.length == k);
        bool ok;
        assembly ("memory-safe") {
            let input := mload(0x40)
            for { let i := 0 } lt(i, k) { i := add(i, 1) } {
                let e := add(input, mul(i, 160))
                mcopy(e, mload(add(add(pts, 32), mul(i, 32))), 128)
                mstore(add(e, 128), mload(add(add(ks, 32), mul(i, 32))))
            }
            ok := staticcall(gas(), 0x0c, input, mul(k, 160), out, 128)
            ok := and(ok, eq(returndatasize(), 128))
        }
        if (!ok) revert G1AddFailed();
    }

    // ------------------------------------------------------------------ decks

    /// @notice `DeckHash(deck) = keccak256(abi.encode(deck))` over the 13,312 calldata bytes (§1).
    function deckHash(Point[104] calldata deck) internal pure returns (bytes32 h) {
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, deck, 13312)
            h := keccak256(p, 13312)
        }
    }
}
