// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {Point} from "../../src/interfaces/ITrustPokerTypes.sol";
import {Transcript} from "../../src/verifiers/Transcript.sol";
import {TestG1} from "./TestG1.sol";

/// @notice TEST ONLY. Bayer–Groth shuffle prover (docs/PROTOCOL.md §2.4, m·n = 1·52) in Solidity, the
///         same algorithm and transcript as client/core (src/protocol/bls/bgshuffle.ts) and the
///         verifier. Randomness is derived from `seed` (deterministic tests); a real client draws it
///         from a CSPRNG. Scenario tests use it with the real `ShuffleVerifier`; with a chosen
///         permutation they still fix the final card order (DeckRigger).
contract ShuffleProver {
    uint256 internal constant R = TestG1.R;
    uint256 internal constant N = 52;
    bytes32 internal constant TAG_SHUFFLE = keccak256("TrustPoker/v2/shuffle");

    /// @dev g_1..g_52 (0..51), h (52).
    Point[53] internal ck;

    constructor(Point[53] memory key) {
        for (uint256 i; i < 53; ++i) {
            ck[i] = key[i];
        }
    }

    struct S {
        bytes32 seed;
        uint256 ctr;
        bytes32 st;
        uint256 x;
        uint256 y;
        uint256 z;
        uint256 e;
        uint256[52] perm;
        uint256[52] rho;
        uint256[52] b;
        uint256[52] f;
        uint256[52] u;
        uint256[52] d;
        uint256[52] delta;
        uint256[52] a0;
        uint256 rA;
        uint256 rB;
        uint256 rd;
        uint256 s1;
        uint256 sx;
        uint256 r0;
        uint256 b0;
        uint256 s0;
        uint256 tau0;
        uint256 target;
        uint256 rhoStar;
        Point[9] pts; // c_A, c_B, c_d, c_δ, c_Δ, c_A0, c_b0, E_0.c1, E_0.c2
    }

    function _rnd(S memory s) private pure returns (uint256) {
        return TestG1.scalar(abi.encode(s.seed, s.ctr++));
    }

    function _com(uint256[] memory v, uint256 t) private view returns (Point memory) {
        Point[] memory p = new Point[](v.length + 1);
        uint256[] memory k = new uint256[](v.length + 1);
        p[0] = ck[52];
        k[0] = t;
        for (uint256 l; l < v.length; ++l) {
            p[l + 1] = ck[l];
            k[l + 1] = v[l];
        }
        return TestG1.msm(p, k);
    }

    /// @notice Y_l = X_perm[l] + (ρ_l·G, ρ_l·J) and its proof for (ctx, J, X, Y).
    function prove(bytes32 ctx, Point memory J, Point[104] memory X, uint256[52] memory perm, bytes32 seed)
        external
        view
        returns (Point[104] memory Y, bytes memory proof)
    {
        S memory s;
        s.seed = seed;
        s.perm = perm;
        for (uint256 l; l < N; ++l) {
            s.rho[l] = _rnd(s);
            Y[2 * l] = TestG1.add(X[2 * perm[l]], TestG1.mulG(s.rho[l]));
            Y[2 * l + 1] = TestG1.add(X[2 * perm[l] + 1], TestG1.mul(J, s.rho[l]));
        }
        s.st = keccak256(abi.encode(TAG_SHUFFLE, ctx, J, keccak256(abi.encode(X)), keccak256(abi.encode(Y))));
        _round1(s);
        _round2(s);
        _round3(s, J, Y);
        proof = _responses(s);
    }

    function _round1(S memory s) private view {
        uint256[] memory a = new uint256[](N);
        for (uint256 l; l < N; ++l) {
            a[l] = s.perm[l] + 1;
        }
        s.rA = _rnd(s);
        s.pts[0] = _com(a, s.rA);
        s.st = keccak256(abi.encode(s.st, s.pts[0]));
        s.x = Transcript.challenge(s.st, 0);
        uint256[] memory xp = new uint256[](N + 1);
        xp[0] = 1;
        for (uint256 i = 1; i <= N; ++i) {
            xp[i] = mulmod(xp[i - 1], s.x, R);
        }
        uint256[] memory b = new uint256[](N);
        for (uint256 l; l < N; ++l) {
            s.b[l] = xp[s.perm[l] + 1];
            b[l] = s.b[l];
        }
        s.rB = _rnd(s);
        s.pts[1] = _com(b, s.rB);
        s.st = keccak256(abi.encode(s.st, s.pts[1]));
        s.y = Transcript.challenge(s.st, 0);
        s.z = Transcript.challenge(s.st, 1);
        s.target = 1;
        for (uint256 i = 1; i <= N; ++i) {
            s.target = mulmod(s.target, addmod(addmod(mulmod(s.y, i, R), xp[i], R), R - s.z, R), R);
        }
    }

    /// @dev Single value product argument commitments (thesis §5.3.3).
    function _round2(S memory s) private view {
        for (uint256 l; l < N; ++l) {
            s.f[l] = addmod(addmod(mulmod(s.y, s.perm[l] + 1, R), s.b[l], R), R - s.z, R);
            s.u[l] = l == 0 ? s.f[0] : mulmod(s.u[l - 1], s.f[l], R);
            s.d[l] = _rnd(s);
            s.a0[l] = _rnd(s);
        }
        require(s.u[N - 1] == s.target, "ShuffleProver: not a permutation");
        for (uint256 l = 1; l < N - 1; ++l) {
            s.delta[l] = _rnd(s);
        }
        s.delta[0] = s.d[0];
        s.delta[N - 1] = 0;
        (s.rd, s.s1, s.sx) = (_rnd(s), _rnd(s), _rnd(s));
        uint256[] memory v = new uint256[](N);
        for (uint256 l; l < N; ++l) {
            v[l] = s.d[l];
        }
        s.pts[2] = _com(v, s.rd);
        uint256[] memory w = new uint256[](N - 1);
        uint256[] memory q = new uint256[](N - 1);
        for (uint256 l; l < N - 1; ++l) {
            w[l] = R - mulmod(s.delta[l], s.d[l + 1], R);
            q[l] = addmod(
                addmod(s.delta[l + 1], R - mulmod(s.f[l + 1], s.delta[l], R), R),
                R - mulmod(s.u[l], s.d[l + 1], R),
                R
            );
        }
        s.pts[3] = _com(w, s.s1);
        s.pts[4] = _com(q, s.sx);
    }

    /// @dev Multi-exponentiation argument commitments (thesis §8.3, m = 1) and the challenge e.
    function _round3(S memory s, Point memory J, Point[104] memory Y) private view {
        (s.r0, s.b0, s.s0, s.tau0) = (_rnd(s), _rnd(s), _rnd(s), _rnd(s));
        uint256[] memory a0 = new uint256[](N);
        for (uint256 l; l < N; ++l) {
            a0[l] = s.a0[l];
            s.rhoStar = addmod(s.rhoStar, R - mulmod(s.rho[l], s.b[l], R), R);
        }
        s.pts[5] = _com(a0, s.r0);
        uint256[] memory one = new uint256[](1);
        one[0] = s.b0;
        s.pts[6] = _com(one, s.s0);
        Point[] memory p1 = new Point[](N + 1);
        Point[] memory p2 = new Point[](N + 2);
        uint256[] memory k1 = new uint256[](N + 1);
        uint256[] memory k2 = new uint256[](N + 2);
        (p1[0], k1[0]) = (TestG1.G(), s.tau0);
        (p2[0], k2[0]) = (TestG1.G(), s.b0);
        (p2[1], k2[1]) = (J, s.tau0);
        for (uint256 l; l < N; ++l) {
            (p1[l + 1], k1[l + 1]) = (Y[2 * l], s.a0[l]);
            (p2[l + 2], k2[l + 2]) = (Y[2 * l + 1], s.a0[l]);
        }
        s.pts[7] = TestG1.msm(p1, k1);
        s.pts[8] = TestG1.msm(p2, k2);
        bytes memory msg_;
        for (uint256 i = 2; i < 9; ++i) {
            msg_ = bytes.concat(msg_, abi.encode(s.pts[i]));
        }
        s.st = keccak256(abi.encodePacked(s.st, msg_));
        s.e = Transcript.challenge(s.st, 0);
    }

    function _responses(S memory s) private pure returns (bytes memory proof) {
        uint256 e = s.e;
        for (uint256 i; i < 9; ++i) {
            proof = bytes.concat(proof, abi.encode(s.pts[i]));
        }
        uint256[160] memory sc;
        for (uint256 l; l < N; ++l) {
            sc[l] = addmod(mulmod(e, s.f[l], R), s.d[l], R); // ã
            sc[104 + l] = addmod(s.a0[l], mulmod(e, s.b[l], R), R); // â
        }
        for (uint256 l = 1; l < N - 1; ++l) {
            sc[52 + l - 1] = addmod(mulmod(e, s.u[l], R), s.delta[l], R); // b̃_2..b̃_51
        }
        uint256 tF = addmod(mulmod(s.y, s.rA, R), s.rB, R);
        sc[102] = addmod(mulmod(e, tF, R), s.rd, R); // r̃
        sc[103] = addmod(mulmod(e, s.sx, R), s.s1, R); // s̃
        sc[156] = addmod(s.r0, mulmod(e, s.rB, R), R); // r̂
        sc[157] = s.b0; // b̂
        sc[158] = s.s0; // ŝ
        sc[159] = addmod(s.tau0, mulmod(e, s.rhoStar, R), R); // τ̂
        proof = bytes.concat(proof, abi.encodePacked(sc));
    }
}
