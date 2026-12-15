// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point} from "../../src/interfaces/ITrustPokerTypes.sol";
import {G1} from "../../src/core/G1.sol";

/// @notice TEST ONLY. BLS12-381 `G1` helpers on the EIP-2537 precompiles for building keys, decks,
///         shares and proofs in tests (docs/ARCHITECTURE.md section 9).
library TestG1 {
    uint256 internal constant R = G1.R;

    function G() internal pure returns (Point memory) {
        return G1.generator();
    }

    function O() internal pure returns (Point memory p) {}

    /// @notice k·P with one `G1MSM` call (k reduced mod r).
    function mul(Point memory p, uint256 k) internal view returns (Point memory out) {
        bytes memory input = abi.encode(p, k % R);
        (bool ok, bytes memory res) = address(0x0c).staticcall(input);
        require(ok && res.length == 128, "TestG1: mul");
        out = abi.decode(res, (Point));
    }

    function mulG(uint256 k) internal view returns (Point memory) {
        return mul(G(), k);
    }

    function add(Point memory a, Point memory b) internal view returns (Point memory) {
        return G1.add(a, b);
    }

    function neg(Point memory a) internal pure returns (Point memory) {
        return G1.neg(a);
    }

    function sub(Point memory a, Point memory b) internal view returns (Point memory) {
        return G1.add(a, G1.neg(b));
    }

    function eq(Point memory a, Point memory b) internal pure returns (bool) {
        return a.xHi == b.xHi && a.xLo == b.xLo && a.yHi == b.yHi && a.yLo == b.yLo;
    }

    /// @notice Σ k_i·P_i with one `G1MSM` call.
    function msm(Point[] memory ps, uint256[] memory ks) internal view returns (Point memory out) {
        require(ps.length == ks.length && ps.length > 0, "TestG1: msm");
        bytes memory input;
        for (uint256 i; i < ps.length; ++i) {
            input = bytes.concat(input, abi.encode(ps[i], ks[i] % R));
        }
        (bool ok, bytes memory res) = address(0x0c).staticcall(input);
        require(ok && res.length == 128, "TestG1: msm");
        out = abi.decode(res, (Point));
    }

    /// @notice Deterministic scalar in [1, r-1].
    function scalar(bytes memory seed) internal pure returns (uint256) {
        return uint256(keccak256(seed)) % (R - 1) + 1;
    }
}
