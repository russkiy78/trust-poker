// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point, KeyProof, DleqProof, ReencProof, BlindProof} from "../../src/interfaces/ITrustPokerTypes.sol";
import {Transcript} from "../../src/verifiers/Transcript.sol";
import {TestG1} from "./TestG1.sol";

/// @notice TEST ONLY. Solidity prover for the Σ-protocols of docs/PROTOCOL.md §2.2, §2.3, §2.5, §2.8,
///         §2.9 and the escrow pad of §6.13, with the transcripts of `SigmaVerifier` and client/core (src/protocol/bls/sigma.ts). Nonces
///         and blinding scalars come from the caller (deterministic tests); a real client draws them
///         from a CSPRNG.
library SigmaProver {
    uint256 internal constant R = TestG1.R;
    bytes32 internal constant TAG_KEY = keccak256("TrustPoker/v2/key");
    bytes32 internal constant TAG_SHARES = keccak256("TrustPoker/v3/shares");
    bytes32 internal constant TAG_REENCRYPT = keccak256("TrustPoker/v3/reencrypt");
    bytes32 internal constant TAG_BLIND = keccak256("TrustPoker/v3/blind");
    bytes32 internal constant TAG_COMPLAINT = keccak256("TrustPoker/v2/complaint");
    bytes32 internal constant TAG_ESCROW_PAD = keccak256("TrustPoker/v2/escrow-pad");

    function proveKey(bytes32 ctx, uint256 w, uint256 t) internal view returns (KeyProof memory p) {
        Point memory P = TestG1.mulG(w);
        p.R = TestG1.mulG(t);
        bytes32 st = keccak256(abi.encode(TAG_KEY, ctx, P));
        st = keccak256(abi.encode(st, p.R));
        uint256 c = Transcript.challenge(st, 0);
        p.z = addmod(t, mulmod(c, w, R), R);
    }

    /// @notice Shares d_k = w·c1_k and the proof for statement P = w·G (§2.3).
    function proveShares(Point memory P, uint256 w, Point[] memory c1, uint256 t)
        internal
        view
        returns (Point[] memory d, DleqProof memory p)
    {
        uint256 m = c1.length;
        d = new Point[](m);
        for (uint256 k; k < m; ++k) {
            d[k] = TestG1.mul(c1[k], w);
        }
        p = proveSharesFor(P, w, c1, d, t);
    }

    /// @notice The share proof for given shares `d` (which must be `w·c1`).
    function proveSharesFor(Point memory P, uint256 w, Point[] memory c1, Point[] memory d, uint256 t)
        internal
        view
        returns (DleqProof memory p)
    {
        uint256 m = c1.length;
        bytes memory s = abi.encode(TAG_SHARES, P);
        for (uint256 k; k < m; ++k) {
            s = bytes.concat(s, abi.encode(c1[k], d[k]));
        }
        bytes32 st = keccak256(s);
        uint256[] memory rho = new uint256[](m);
        for (uint256 k; k < m; ++k) {
            rho[k] = Transcript.challenge(st, k + 1);
        }
        Point memory C = TestG1.msm(c1, rho);
        p.T0 = TestG1.mulG(t);
        p.T1 = TestG1.mul(C, t);
        st = keccak256(abi.encode(st, p.T0, p.T1));
        uint256 c = Transcript.challenge(st, 0);
        p.z = addmod(t, mulmod(c, w, R), R);
    }

    /// @notice Statement and witness of a hole re-encryption (§2.5).
    struct Reenc {
        uint256 sk;
        Point pk;
        Point J;
        Point[2] c1;
        Point[2] R;
        uint256[2] rho;
    }

    /// @notice `H_k = (ρ_k·G, R_k − sk·c1_k + ρ_k·J)` and the re-encryption proof with nonces
    ///         `t` (for `sk`), `t1`, `t2` (for `ρ_1`, `ρ_2`).
    function proveReencrypt(Reenc memory s, uint256 t, uint256 t1, uint256 t2)
        internal
        view
        returns (Point[2] memory H1, Point[2] memory H2, ReencProof memory p)
    {
        for (uint256 k; k < 2; ++k) {
            H1[k] = TestG1.mulG(s.rho[k]);
            H2[k] = TestG1.add(TestG1.sub(s.R[k], TestG1.mul(s.c1[k], s.sk)), TestG1.mul(s.J, s.rho[k]));
        }
        p = proveReencryptFor(s, H1, H2, t, t1, t2);
    }

    /// @notice The re-encryption proof for given ciphertexts (a wrong `H` gives an invalid proof).
    function proveReencryptFor(
        Reenc memory s,
        Point[2] memory H1,
        Point[2] memory H2,
        uint256 t,
        uint256 t1,
        uint256 t2
    ) internal view returns (ReencProof memory p) {
        bytes32 st = keccak256(
            abi.encode(TAG_REENCRYPT, s.pk, s.J, s.c1[0], s.R[0], H1[0], H2[0], s.c1[1], s.R[1], H1[1], H2[1])
        );
        uint256[2] memory tk = [t1, t2];
        p.T0 = TestG1.mulG(t);
        for (uint256 k; k < 2; ++k) {
            p.T1[k] = TestG1.mulG(tk[k]);
            p.T2[k] = TestG1.sub(TestG1.mul(s.J, tk[k]), TestG1.mul(s.c1[k], t));
        }
        st = keccak256(abi.encode(st, p.T0, p.T1[0], p.T2[0], p.T1[1], p.T2[1]));
        uint256 c = Transcript.challenge(st, 0);
        p.z = addmod(t, mulmod(c, s.sk, R), R);
        for (uint256 k; k < 2; ++k) {
            p.zr[k] = addmod(tk[k], mulmod(c, s.rho[k], R), R);
        }
    }

    /// @notice Blinded differences `B_j = a_j·Δ_j` and the blinding proof (§2.8) with nonces `u`.
    function proveBlinds(Point[] memory D1, Point[] memory D2, uint256[] memory a, uint256[] memory u)
        internal
        view
        returns (Point[] memory B1, Point[] memory B2, BlindProof memory p)
    {
        uint256 q = D1.length;
        B1 = new Point[](q);
        B2 = new Point[](q);
        for (uint256 j; j < q; ++j) {
            B1[j] = TestG1.mul(D1[j], a[j]);
            B2[j] = TestG1.mul(D2[j], a[j]);
        }
        p = proveBlindsFor(D1, D2, B1, B2, a, u);
    }

    /// @notice The blinding proof for given `B` (which must be `a·Δ`).
    function proveBlindsFor(
        Point[] memory D1,
        Point[] memory D2,
        Point[] memory B1,
        Point[] memory B2,
        uint256[] memory a,
        uint256[] memory u
    ) internal view returns (BlindProof memory p) {
        uint256 q = D1.length;
        bytes memory s = abi.encode(TAG_BLIND);
        for (uint256 j; j < q; ++j) {
            s = bytes.concat(s, abi.encode(D1[j], D2[j], B1[j], B2[j]));
        }
        bytes32 st = keccak256(s);
        p.U1 = new Point[](q);
        p.U2 = new Point[](q);
        p.z = new uint256[](q);
        s = abi.encode(st);
        for (uint256 j; j < q; ++j) {
            p.U1[j] = TestG1.mul(D1[j], u[j]);
            p.U2[j] = TestG1.mul(D2[j], u[j]);
            s = bytes.concat(s, abi.encode(p.U1[j], p.U2[j]));
        }
        uint256 c = Transcript.challenge(keccak256(s), 0);
        for (uint256 j; j < q; ++j) {
            p.z[j] = addmod(u[j], mulmod(c, a[j], R), R);
        }
    }

    /// @notice `K = w·B` and the complaint proof (§2.9) for `(E = w·G, B, K)`.
    function proveComplaint(uint256 w, Point memory B, uint256 t)
        internal
        view
        returns (Point memory K, DleqProof memory p)
    {
        K = TestG1.mul(B, w);
        p = proveComplaintFor(TestG1.mulG(w), B, K, w, t);
    }

    /// @notice The complaint proof for a given `K` (a wrong `K` gives an invalid proof).
    function proveComplaintFor(Point memory E, Point memory B, Point memory K, uint256 w, uint256 t)
        internal
        view
        returns (DleqProof memory p)
    {
        p.T0 = TestG1.mulG(t);
        p.T1 = TestG1.mul(B, t);
        bytes32 st = keccak256(abi.encode(TAG_COMPLAINT, E, B, K));
        st = keccak256(abi.encode(st, p.T0, p.T1));
        uint256 c = Transcript.challenge(st, 0);
        p.z = addmod(t, mulmod(c, w, R), R);
    }

    /// @notice Pad_ij = Ch(keccak256(tag ‖ ctx_i ‖ uint8(x_j) ‖ pk_i ‖ K_ij ‖ keccak256(abi.encode(A))), 0)
    ///         (§6.13).
    function escrowPad(bytes32 ctxDealer, uint8 xj, Point memory pk, Point memory Kij, bytes32 aHash)
        internal
        pure
        returns (uint256)
    {
        return Transcript.challenge(
            keccak256(
                abi.encodePacked(TAG_ESCROW_PAD, ctxDealer, xj, abi.encode(pk), abi.encode(Kij), aHash)
            ),
            0
        );
    }
}
