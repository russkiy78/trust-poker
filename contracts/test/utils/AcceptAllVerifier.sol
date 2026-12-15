// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point, KeyProof, DleqProof, ReencProof, BlindProof} from "../../src/interfaces/ITrustPokerTypes.sol";
import {IShuffleVerifier} from "../../src/interfaces/IShuffleVerifier.sol";
import {ISigmaVerifier} from "../../src/interfaces/ISigmaVerifier.sol";

/// @notice TEST ONLY. A shuffle verifier that accepts every proof (docs/ARCHITECTURE.md section 9).
///         `TableHarness._useAcceptingShuffle` uses it for decks with plaintexts no real shuffle can
///         produce (a point that is not a card, D17), with real key and share proofs; the invariant
///         fuzzer and tests that deploy a bare core pair it with `AcceptAllSigma`.
contract AcceptAllShuffle is IShuffleVerifier {
    function verify(bytes32, Point calldata, Point[104] calldata, Point[104] calldata, bytes calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }

    function commitmentKey() external pure returns (Point[53] memory key) {}
}

/// @notice TEST ONLY. A Σ verifier that accepts every proof (the invariant fuzzer, tests that deploy
///         a bare core).
contract AcceptAllSigma is ISigmaVerifier {
    function verifyKey(bytes32, Point calldata, KeyProof calldata, Point[] calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }

    function verifyShares(Point calldata, Point[] calldata, Point[] calldata, DleqProof calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }

    function verifyReencrypt(
        Point calldata,
        Point calldata,
        Point[2] calldata,
        Point[2] calldata,
        Point[2] calldata,
        Point[2] calldata,
        ReencProof calldata
    ) external pure returns (bool) {
        return true;
    }

    function verifyBlinds(
        Point[] calldata,
        Point[] calldata,
        Point[] calldata,
        Point[] calldata,
        BlindProof calldata
    ) external pure returns (bool) {
        return true;
    }

    function verifyComplaint(Point calldata, Point calldata, Point calldata, DleqProof calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}
