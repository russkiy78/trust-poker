// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {ISigmaVerifier} from "../interfaces/ISigmaVerifier.sol";
import {Point, KeyEscrow, DleqProof} from "../interfaces/ITrustPokerTypes.sol";
import {G1} from "./G1.sol";
import {Transcript} from "../verifiers/Transcript.sol";

/// @title Key escrow checks (docs/PROTOCOL.md section 6.13): the stored hash, the share commitment
///        `P_ij` from the Feldman commitments, and the evidence of a complaint.
/// @notice Internal library, used by `CryptoLib` (recovery shares), `ComplaintLib` (complaints in a
///         hand or a preparation) and `KeyOps` (the hash at key submission). The escrow points
///         were validated when the key was submitted (in the key proof's `G1MSM`).
library Escrow {
    bytes32 internal constant TAG_ESCROW_PAD = keccak256("TrustPoker/v2/escrow-pad");

    /// @notice keccak256(abi.encode(bpk, A, ct)): the stored escrow hash binds the dealer's board key
    ///         too, so a client that confirms the hash also confirms the base of its complaint.
    function hash(Point calldata pk, KeyEscrow calldata e) internal pure returns (bytes32) {
        return keccak256(abi.encode(pk, e.A, e.ct));
    }

    /// @notice The re-supplied escrow of the dealer with board key `pk` must be the one whose hash was
    ///         stored.
    function checkHash(Point memory pk, KeyEscrow calldata e, bytes32 stored) internal pure {
        if (stored == 0 || keccak256(abi.encode(pk, e.A, e.ct)) != stored) {
            revert ITrustPoker.InvalidEscrow();
        }
    }

    /// @notice Slot of recipient roster index `j` in dealer `i`'s escrow (the dealer skipped).
    function slot(uint256 i, uint256 j) internal pure returns (uint256) {
        return j < i ? j : j - 1;
    }

    /// @notice `λ·P_ij = λ·bpk_i + Σ_m (λ·x^m)·A_m` (`pk` = the dealer's board key) with `x` the
    ///         recipient's sharing point: the share commitment scaled by the recipient's Lagrange
    ///         coefficient (`λ = 1` for the plain commitment).
    function shareCommitment(Point memory pk, KeyEscrow calldata e, uint256 x, uint256 lambda)
        internal
        view
        returns (Point memory)
    {
        uint256 k = e.A.length;
        Point[] memory pts = new Point[](k + 1);
        uint256[] memory ks = new uint256[](k + 1);
        pts[0] = pk;
        ks[0] = lambda;
        uint256 xm = lambda;
        for (uint256 m; m < k; ++m) {
            xm = mulmod(xm, x, G1.R);
            pts[m + 1] = e.A[m];
            ks[m + 1] = xm;
        }
        return G1.msm(pts, ks);
    }

    /// @notice Pad_ij = Ch(keccak256(tag ‖ ctx_i ‖ uint8(x_j) ‖ bpk_i ‖ K_ij ‖ keccak256(abi.encode(A))), 0)
    ///         with `K_ij = bk_i·encPk_j`; the commitments' hash makes a new polynomial a new pad.
    function pad(bytes32 ctxDealer, uint256 x, Point memory pk, Point calldata Kij, bytes32 aHash)
        internal
        pure
        returns (uint256)
    {
        // Fixed-size parts only (two encoded points of 128 bytes each), so no collision; the sharing
        // point is a roster index + 1 (<= 9).
        return Transcript.challenge(
            keccak256(
                // forge-lint: disable-next-line(encode-packed-collision,unsafe-typecast)
                abi.encodePacked(TAG_ESCROW_PAD, ctxDealer, uint8(x), abi.encode(pk), abi.encode(Kij), aHash)
            ),
            0
        );
    }

    /// @notice Data of one complaint (bundled for the stack).
    struct Complaint {
        address sigma;
        bytes32 ctxDealer; // the dealer's escrow-domain context
        Point pk; // the dealer's board key
        Point encPk; // the complainer's seat key
        uint256 dealer; // roster index of the dealer
        uint256 recipient; // roster index of the complainer
    }

    /// @notice Reverts unless the complaint proves that the share for `c.recipient` is wrong: the
    ///         complaint proof (§2.9) for `(encPk, bpk_i, K)` is valid — the base is the dealer's board
    ///         key from the contract's state, never a point the dealer chose for the escrow — and
    ///         `s' = ct_ij − Pad(K)` has `s'·G ≠ P_ij`.
    function convict(Complaint memory c, KeyEscrow calldata e, Point calldata K, DleqProof calldata proof)
        internal
        view
    {
        uint256 sl = slot(c.dealer, c.recipient);
        bool ok;
        try ISigmaVerifier(c.sigma).verifyComplaint(c.encPk, c.pk, K, proof) returns (bool v) {
            ok = v;
        } catch {}
        if (!ok) revert ITrustPoker.InvalidProof();
        uint256 x = c.recipient + 1;
        uint256 s = addmod(e.ct[sl], G1.R - pad(c.ctxDealer, x, c.pk, K, keccak256(abi.encode(e.A))), G1.R);
        Point memory Pij = shareCommitment(c.pk, e, x, 1);
        Point[] memory pts = new Point[](2);
        uint256[] memory ks = new uint256[](2);
        (pts[0], ks[0]) = (G1.generator(), s);
        (pts[1], ks[1]) = (Pij, G1.R - 1);
        if (G1.isZero(G1.msm(pts, ks))) revert ITrustPoker.InvalidComplaint();
    }
}
