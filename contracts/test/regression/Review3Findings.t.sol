// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {Point, KeyProof, DleqProof} from "../../src/interfaces/ITrustPokerTypes.sol";
import {ShuffleVerifier} from "../../src/verifiers/ShuffleVerifier.sol";
import {SigmaVerifier} from "../../src/verifiers/SigmaVerifier.sol";
import {G1} from "../../src/core/G1.sol";

/// @dev External entry points to the internal `G1` library, so a revert can be expected.
contract G1Probe {
    function add(Point memory a, Point memory b) external view returns (Point memory) {
        return G1.add(a, b);
    }

    function msm(Point[] memory pts, uint256[] memory ks) external view returns (Point memory) {
        return G1.msm(pts, ks);
    }
}

/// @notice Regression tests for the third review. L-1: a precompile call that succeeds without
///         the 128-byte point (an address without the precompile answers with success and no
///         data) must fail the check (protocol §2.7). Each test replaces the answer of
///         `BLS12_G1MSM` or `BLS12_G1ADD` and expects a revert; the last one shows that the same
///         calls pass with the real precompiles.
contract Review3FindingsRegression is Test {
    address internal constant G1ADD = address(0x0b);
    address internal constant G1MSM = address(0x0c);

    ShuffleVerifier internal shuffle;
    SigmaVerifier internal sigma;
    G1Probe internal probe;

    function setUp() public {
        shuffle = new ShuffleVerifier();
        sigma = new SigmaVerifier();
        probe = new G1Probe();
    }

    /// @dev Every call to `precompile` succeeds and returns `answer`.
    function _answer(address precompile, bytes memory answer) internal {
        vm.mockCall(precompile, bytes(""), answer);
    }

    function _sigmaCalls() internal {
        Point memory g = G1.generator();
        Point[] memory one = new Point[](1);
        one[0] = g;
        DleqProof memory dp = DleqProof(g, g, 1);
        vm.expectRevert();
        sigma.verifyKey(bytes32(uint256(1)), g, KeyProof(g, 1), new Point[](0));
        vm.expectRevert();
        sigma.verifyShares(g, one, one, dp);
        vm.expectRevert();
        sigma.verifyComplaint(g, g, g, dp);
    }

    function test_review3_L1_sigmaRejectsEmptyPrecompileAnswer() public {
        _answer(G1MSM, "");
        _sigmaCalls();
    }

    function test_review3_L1_sigmaRejectsShortAndLongPrecompileAnswer() public {
        _answer(G1MSM, new bytes(96));
        _sigmaCalls();
        _answer(G1MSM, new bytes(160));
        _sigmaCalls();
    }

    function test_review3_L1_shuffleRejectsEmptyPrecompileAnswer() public {
        Point memory j = G1.generator();
        Point[104] memory deck;
        bytes memory proof = new bytes(shuffle.PROOF_BYTES());
        _answer(G1MSM, "");
        vm.expectRevert();
        shuffle.verify(bytes32(uint256(1)), j, deck, deck, proof);
        _answer(G1MSM, new bytes(96));
        vm.expectRevert();
        shuffle.verify(bytes32(uint256(1)), j, deck, deck, proof);
    }

    function test_review3_L1_g1AddRejectsEmptyPrecompileAnswer() public {
        Point memory g = G1.generator();
        _answer(G1ADD, "");
        vm.expectRevert(G1.G1AddFailed.selector);
        probe.add(g, g);
        _answer(G1ADD, new bytes(96));
        vm.expectRevert(G1.G1AddFailed.selector);
        probe.add(g, g);
    }

    function test_review3_L1_g1MsmRejectsEmptyPrecompileAnswer() public {
        Point[] memory pts = new Point[](1);
        uint256[] memory ks = new uint256[](1);
        (pts[0], ks[0]) = (G1.generator(), 2);
        _answer(G1MSM, "");
        vm.expectRevert(G1.G1AddFailed.selector);
        probe.msm(pts, ks);
        _answer(G1MSM, new bytes(160));
        vm.expectRevert(G1.G1AddFailed.selector);
        probe.msm(pts, ks);
    }

    /// The calls of the tests above, with the real precompiles: no revert, and the Σ checks of
    /// proofs that do not hold return false.
    function test_review3_L1_realPrecompilesAnswerInFull() public view {
        Point memory g = G1.generator();
        Point[] memory one = new Point[](1);
        uint256[] memory two = new uint256[](1);
        (one[0], two[0]) = (g, 2);
        DleqProof memory dp = DleqProof(g, g, 1);
        assertFalse(sigma.verifyKey(bytes32(uint256(1)), g, KeyProof(g, 1), new Point[](0)));
        assertFalse(sigma.verifyShares(g, one, one, dp));
        assertFalse(sigma.verifyComplaint(g, g, g, dp));
        Point memory sum = probe.add(g, g);
        Point memory dbl = probe.msm(one, two);
        assertFalse(G1.isZero(sum));
        assertEq(keccak256(abi.encode(sum)), keccak256(abi.encode(dbl)));
    }
}
