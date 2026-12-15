// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {G1} from "./G1.sol";

/// @title Lagrange coefficients for share recovery (docs/PROTOCOL.md section 8.11,
///        docs/ARCHITECTURE.md section 5.7).
/// @notice Sharing points are `x_k = k + 1` for roster index `k`. For a recovered roster index `d`
///         and a helper `j`: `λ_j = Π_{m ∉ {d, j}} x_m / (x_m − x_j) mod r`, so that
///         `Σ_{j ≠ d} λ_j · f(x_j) = f(0)` for every polynomial `f` of degree `n − 2`.
library Lagrange {
    uint256 internal constant R = G1.R;

    error InverseFailed();

    function coefficient(uint256 n, uint256 d, uint256 j) internal view returns (uint256) {
        uint256 num = 1;
        uint256 den = 1;
        uint256 xj = j + 1;
        for (uint256 m = 0; m < n; ++m) {
            if (m == d || m == j) continue;
            uint256 xm = m + 1;
            num = mulmod(num, xm, R);
            // x_m − x_j mod r (x values are small, so the difference is never 0 mod r).
            den = mulmod(den, xm > xj ? xm - xj : R - (xj - xm), R);
        }
        return mulmod(num, inverse(den), R);
    }

    /// @notice a^(r−2) mod r with the MODEXP precompile (a ≠ 0 mod r).
    function inverse(uint256 a) internal view returns (uint256 out) {
        bytes memory input = abi.encodePacked(uint256(32), uint256(32), uint256(32), a, R - 2, R);
        (bool ok, bytes memory res) = address(0x05).staticcall(input);
        if (!ok || res.length != 32) revert InverseFailed();
        out = abi.decode(res, (uint256));
    }
}
