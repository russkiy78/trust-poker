// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point, KeyProof, DleqProof, ReencProof, BlindProof} from "./ITrustPokerTypes.sol";

/// @title Σ-protocol verifiers (docs/PROTOCOL.md section 2, docs/ARCHITECTURE.md section 5.3).
/// @notice Each function returns whether the proof is valid. A point that is not canonical, not on
///         the curve or not in `G1` makes the call revert (EIP-2537 precompile error), and so does
///         a precompile that does not answer with the 128 bytes of a point (§2.7).
interface ISigmaVerifier {
    /// @notice Schnorr proof of knowledge of `w` with `P = w·G`, bound to `ctx` (§2.2). The
    ///         points of `extra` are validated in the same check (escrow commitments, §6.13).
    ///         `P = O` has a valid proof: the caller rejects the identity (§2.7).
    function verifyKey(bytes32 ctx, Point calldata P, KeyProof calldata proof, Point[] calldata extra)
        external
        view
        returns (bool);

    /// @notice Batched Chaum–Pedersen proof that `d_k = w·c1_k` for every `k`, with `w·G = P` (§2.3).
    function verifyShares(Point calldata P, Point[] calldata c1, Point[] calldata d, DleqProof calldata proof)
        external
        view
        returns (bool);

    /// @notice Proof that `(H1[k], H2[k])` encrypts under `J` the card `R[k] − w·c1[k]`, for the
    ///         `w` with `pk = w·G`, for both hole cards `k` (§2.5). The core passes the seat's full
    ///         key `Q_i` as `pk`.
    function verifyReencrypt(
        Point calldata pk,
        Point calldata J,
        Point[2] calldata c1,
        Point[2] calldata R,
        Point[2] calldata H1,
        Point[2] calldata H2,
        ReencProof calldata proof
    ) external view returns (bool);

    /// @notice Proof that `B1[j] = a_j·D1[j]` and `B2[j] = a_j·D2[j]` for some `a_j`, every `j` (§2.8).
    function verifyBlinds(
        Point[] calldata D1,
        Point[] calldata D2,
        Point[] calldata B1,
        Point[] calldata B2,
        BlindProof calldata proof
    ) external view returns (bool);

    /// @notice Chaum–Pedersen proof that `K = w·B` for the `w` with `E = w·G` (§2.9; `B` is the
    ///         dealer's board key `bpk_i`).
    function verifyComplaint(Point calldata E, Point calldata B, Point calldata K, DleqProof calldata proof)
        external
        view
        returns (bool);
}
