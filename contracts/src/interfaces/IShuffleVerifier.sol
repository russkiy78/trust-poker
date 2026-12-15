// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point} from "./ITrustPokerTypes.sol";

/// @title Bayer–Groth shuffle verifier (docs/PROTOCOL.md section 2.4).
interface IShuffleVerifier {
    /// @notice Whether `proof` (6,080 bytes) shows that `Y` is a re-encryption shuffle of `X` under
    ///         `J`, bound to `ctx`. An invalid point makes the call revert.
    function verify(
        bytes32 ctx,
        Point calldata J,
        Point[104] calldata X,
        Point[104] calldata Y,
        bytes calldata proof
    ) external view returns (bool);

    /// @notice The commitment key `g_1..g_52, h` (§2.6), as derived in the constructor.
    function commitmentKey() external view returns (Point[53] memory);
}
