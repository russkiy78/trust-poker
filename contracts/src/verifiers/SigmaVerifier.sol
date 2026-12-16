// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point, KeyProof, DleqProof, ReencProof, BlindProof} from "../interfaces/ITrustPokerTypes.sol";
import {ISigmaVerifier} from "../interfaces/ISigmaVerifier.sol";
import {G1} from "../core/G1.sol";
import {Transcript} from "./Transcript.sol";

/// @title Σ-protocol verifiers on BLS12-381 `G1` (docs/PROTOCOL.md sections 2.1–2.3, 2.5, 2.8, 2.9).
/// @notice Stateless; no setup. Every check is one `BLS12_G1MSM` call whose result must be the
///         identity; the call also validates every point it is given (canonical encoding, on the
///         curve, in `G1`, also with scalar 0), and an invalid point makes it revert (EIP-2537 errors
///         consume the gas forwarded; docs/ARCHITECTURE.md A12).
contract SigmaVerifier is ISigmaVerifier {
    bytes32 internal constant TAG_KEY = keccak256("TrustPoker/v2/key");
    bytes32 internal constant TAG_SHARES = keccak256("TrustPoker/v3/shares");
    bytes32 internal constant TAG_REENCRYPT = keccak256("TrustPoker/v3/reencrypt");
    bytes32 internal constant TAG_BLIND = keccak256("TrustPoker/v3/blind");
    bytes32 internal constant TAG_COMPLAINT = keccak256("TrustPoker/v2/complaint");

    /// @dev Largest batch of shares or blinded differences in one proof: share weights are
    ///      `ρ_k = Ch(st, k)` with `k ≤ m` and challenge numbers stop at 127 (§2.1). The core asks
    ///      for less (at most 26 cards; at most 80 pairs in an exclusion pass, §9.3).
    uint256 internal constant MAX_ITEMS = 127;
    /// @dev MSM entry: a 128-byte point and a 32-byte scalar.
    uint256 internal constant ENT = 160;

    /// @inheritdoc ISigmaVerifier
    function verifyKey(bytes32 ctx, Point calldata P, KeyProof calldata proof, Point[] calldata extra)
        external
        view
        returns (bool)
    {
        uint256 r = G1.R;
        uint256 z = proof.z;
        if (z >= r) return false;
        bytes32 st = keccak256(abi.encode(TAG_KEY, ctx, P));
        st = keccak256(abi.encode(st, proof.R));
        uint256 c = Transcript.challenge(st, 0);
        if (c == 0) return false;
        // z·G − R − c·P = O; the points of `extra` are validated with scalar 0 (§6.13).
        uint256 k = 3 + extra.length;
        uint256 buf = _alloc(k);
        _entry(buf, 0, G1.generator(), z);
        _entryCd(buf, 1, proof.R, r - 1);
        _entryCd(buf, 2, P, r - c);
        for (uint256 i; i < extra.length; ++i) {
            _entryCd(buf, 3 + i, extra[i], 0);
        }
        return _msmIsZero(buf, k);
    }

    // ------------------------------------------------------------------ escrow complaint (§2.9)

    /// @inheritdoc ISigmaVerifier
    function verifyComplaint(Point calldata E, Point calldata B, Point calldata K, DleqProof calldata proof)
        external
        view
        returns (bool)
    {
        uint256 r = G1.R;
        if (proof.z >= r) return false;
        bytes32 st = keccak256(abi.encode(TAG_COMPLAINT, E, B, K));
        st = keccak256(abi.encode(st, proof.T0, proof.T1));
        uint256 c = Transcript.challenge(st, 0);
        st = keccak256(abi.encode(st, proof.z));
        uint256 beta = Transcript.challenge(st, 0);
        if (c == 0 || beta == 0) return false;
        // (z·G − T0 − c·E) + β·(z·B − T1 − c·K) = O
        uint256 buf = _alloc(6);
        _entry(buf, 0, G1.generator(), proof.z);
        _entryCd(buf, 1, proof.T0, r - 1);
        _entryCd(buf, 2, E, r - c);
        _entryCd(buf, 3, B, mulmod(beta, proof.z, r));
        _entryCd(buf, 4, proof.T1, r - beta);
        _entryCd(buf, 5, K, r - mulmod(beta, c, r));
        return _msmIsZero(buf, 6);
    }

    // ------------------------------------------------------------------ shares (§2.3)

    /// @inheritdoc ISigmaVerifier
    function verifyShares(Point calldata P, Point[] calldata c1, Point[] calldata d, DleqProof calldata proof)
        external
        view
        returns (bool)
    {
        uint256 m = c1.length;
        if (m == 0 || m > MAX_ITEMS || d.length != m) return false;
        if (proof.z >= G1.R) return false;
        Ch memory ch = _sharesChallenges(P, c1, d, proof);
        if (!ch.ok) return false;
        return _sharesCheck(P, c1, d, proof, ch);
    }

    struct Ch {
        bool ok;
        uint256 c;
        uint256 beta;
        uint256[] rho;
    }

    /// @dev ρ_k = Ch(st, k) (statement: tag ‖ P ‖ c1_1 ‖ d_1 ‖ … ‖ c1_m ‖ d_m); c after T0 ‖ T1;
    ///      β after z. All must be non-zero.
    function _sharesChallenges(
        Point calldata P,
        Point[] calldata c1,
        Point[] calldata d,
        DleqProof calldata proof
    ) private pure returns (Ch memory ch) {
        uint256 m = c1.length;
        bytes32 st = _sharesStatement(P, c1, d);
        ch.rho = new uint256[](m);
        for (uint256 k; k < m; ++k) {
            ch.rho[k] = Transcript.challenge(st, k + 1);
            if (ch.rho[k] == 0) return ch;
        }
        st = keccak256(abi.encode(st, proof.T0, proof.T1));
        ch.c = Transcript.challenge(st, 0);
        st = keccak256(abi.encode(st, proof.z));
        ch.beta = Transcript.challenge(st, 0);
        ch.ok = ch.c != 0 && ch.beta != 0;
    }

    /// @dev (z·G − T0 − c·P) + β·(Σ (z·ρ_k)·c1_k − T1 − Σ (c·ρ_k)·d_k) = O
    function _sharesCheck(
        Point calldata P,
        Point[] calldata c1,
        Point[] calldata d,
        DleqProof calldata proof,
        Ch memory ch
    ) private view returns (bool) {
        uint256 r = G1.R;
        uint256 m = c1.length;
        uint256 buf = _alloc(4 + 2 * m);
        _entry(buf, 0, G1.generator(), proof.z);
        _entryCd(buf, 1, proof.T0, r - 1);
        _entryCd(buf, 2, P, r - ch.c);
        _entryCd(buf, 3, proof.T1, r - ch.beta);
        uint256 bz = mulmod(ch.beta, proof.z, r);
        uint256 bc = mulmod(ch.beta, ch.c, r);
        for (uint256 k; k < m; ++k) {
            _entryCd(buf, 4 + 2 * k, c1[k], mulmod(bz, ch.rho[k], r));
            _entryCd(buf, 5 + 2 * k, d[k], r - mulmod(bc, ch.rho[k], r));
        }
        return _msmIsZero(buf, 4 + 2 * m);
    }

    /// @dev keccak256(tag ‖ P ‖ c1_1 ‖ d_1 ‖ … ‖ c1_m ‖ d_m), built in scratch memory.
    function _sharesStatement(Point calldata P, Point[] calldata c1, Point[] calldata d)
        private
        pure
        returns (bytes32 st)
    {
        bytes32 tag = TAG_SHARES;
        assembly ("memory-safe") {
            let m := c1.length
            let p := mload(0x40)
            mstore(p, tag)
            calldatacopy(add(p, 32), P, 128)
            let q := add(p, 160)
            for { let k := 0 } lt(k, m) { k := add(k, 1) } {
                calldatacopy(q, add(c1.offset, mul(k, 128)), 128)
                calldatacopy(add(q, 128), add(d.offset, mul(k, 128)), 128)
                q := add(q, 256)
            }
            st := keccak256(p, sub(q, p))
        }
    }

    // ------------------------------------------------------------------ hole re-encryption (§2.5)

    /// @inheritdoc ISigmaVerifier
    function verifyReencrypt(
        Point calldata pk,
        Point calldata J,
        Point[2] calldata c1,
        Point[2] calldata R,
        Point[2] calldata H1,
        Point[2] calldata H2,
        ReencProof calldata proof
    ) external view returns (bool) {
        if (proof.z >= G1.R || proof.zr[0] >= G1.R || proof.zr[1] >= G1.R) {
            return false;
        }
        ReencStatement memory s = ReencStatement(pk, J, c1, R, H1, H2);
        (uint256 c, uint256 b) = _reencChallenges(s, proof);
        if (c == 0 || b == 0) return false;
        return _reencCheck(s, proof, c, b);
    }

    /// @dev The statement of §2.5 in memory (keeps the checks within the stack limit).
    struct ReencStatement {
        Point pk;
        Point J;
        Point[2] c1;
        Point[2] R;
        Point[2] H1;
        Point[2] H2;
    }

    /// @dev st = keccak256(tag ‖ pk ‖ J ‖ (c1_k ‖ R_k ‖ H1_k ‖ H2_k) for k = 1, 2); absorb T0 ‖ T1_1 ‖
    ///      T2_1 ‖ T1_2 ‖ T2_2; c; absorb z ‖ z_1 ‖ z_2; β.
    function _reencChallenges(ReencStatement memory s, ReencProof calldata proof)
        private
        pure
        returns (uint256 c, uint256 b)
    {
        bytes32 st = keccak256(
            abi.encode(
                TAG_REENCRYPT, s.pk, s.J, s.c1[0], s.R[0], s.H1[0], s.H2[0], s.c1[1], s.R[1], s.H1[1], s.H2[1]
            )
        );
        st = keccak256(abi.encode(st, proof.T0, proof.T1[0], proof.T2[0], proof.T1[1], proof.T2[1]));
        c = Transcript.challenge(st, 0);
        st = keccak256(abi.encode(st, proof.z, proof.zr[0], proof.zr[1]));
        b = Transcript.challenge(st, 0);
    }

    /// @dev Equations 1–5 of §2.5 weighted by 1, β, β², β³, β⁴:
    ///      1: z·G − T0 − c·pk
    ///      2: z1·G − T1_1 − c·H1_1
    ///      3: z1·J − z·c1_1 − T2_1 − c·H2_1 + c·R_1
    ///      4: z2·G − T1_2 − c·H1_2
    ///      5: z2·J − z·c1_2 − T2_2 − c·H2_2 + c·R_2
    function _reencCheck(ReencStatement memory s, ReencProof calldata proof, uint256 c, uint256 b)
        private
        view
        returns (bool)
    {
        uint256 r = G1.R;
        uint256[5] memory w; // β^0 .. β^4
        w[0] = 1;
        for (uint256 k = 1; k < 5; ++k) {
            w[k] = mulmod(w[k - 1], b, r);
        }
        uint256 z = proof.z;
        uint256 buf = _alloc(16);
        _entry(
            buf,
            0,
            G1.generator(),
            addmod(addmod(z, mulmod(w[1], proof.zr[0], r), r), mulmod(w[3], proof.zr[1], r), r)
        );
        _entryCd(buf, 1, proof.T0, r - 1);
        _entry(buf, 2, s.pk, r - c);
        _entry(buf, 3, s.J, addmod(mulmod(w[2], proof.zr[0], r), mulmod(w[4], proof.zr[1], r), r));
        for (uint256 k; k < 2; ++k) {
            uint256 wa = w[1 + 2 * k]; // equation 2 or 4
            uint256 wb = w[2 + 2 * k]; // equation 3 or 5
            uint256 base = 4 + 6 * k;
            _entryCd(buf, base, proof.T1[k], r - wa);
            _entry(buf, base + 1, s.H1[k], r - mulmod(wa, c, r));
            _entry(buf, base + 2, s.c1[k], r - mulmod(wb, z, r));
            _entryCd(buf, base + 3, proof.T2[k], r - wb);
            _entry(buf, base + 4, s.H2[k], r - mulmod(wb, c, r));
            _entry(buf, base + 5, s.R[k], mulmod(wb, c, r));
        }
        return _msmIsZero(buf, 16);
    }

    // ------------------------------------------------------------------ blinded differences (§2.8)

    /// @inheritdoc ISigmaVerifier
    function verifyBlinds(
        Point[] calldata D1,
        Point[] calldata D2,
        Point[] calldata B1,
        Point[] calldata B2,
        BlindProof calldata proof
    ) external view returns (bool) {
        if (!_blindShape(D1.length, D2.length, B1.length, B2.length, proof)) {
            return false;
        }
        uint256[7] memory off = _blindOffsets(D1, D2, B1, B2, proof);
        (uint256 c, uint256 b) = _blindChallenges(off, D1.length);
        if (c == 0 || b == 0) return false;
        return _blindMsm(off, D1.length, c, b);
    }

    /// @dev `1 ≤ q ≤ MAX_ITEMS` entries everywhere and every `z_j < r`.
    function _blindShape(uint256 q, uint256 d2, uint256 b1, uint256 b2, BlindProof calldata proof)
        private
        pure
        returns (bool)
    {
        if (q == 0 || q > MAX_ITEMS || d2 != q || b1 != q || b2 != q) return false;
        if (proof.U1.length != q || proof.U2.length != q || proof.z.length != q) return false;
        for (uint256 j; j < q; ++j) {
            if (proof.z[j] >= G1.R) return false;
        }
        return true;
    }

    /// @dev Calldata offsets of (Δ1, Δ2, B1, B2, U1, U2, z), so the MSM is built with few stack slots.
    function _blindOffsets(
        Point[] calldata D1,
        Point[] calldata D2,
        Point[] calldata B1,
        Point[] calldata B2,
        BlindProof calldata proof
    ) private pure returns (uint256[7] memory off) {
        assembly ("memory-safe") {
            mstore(off, D1.offset)
            mstore(add(off, 0x20), D2.offset)
            mstore(add(off, 0x40), B1.offset)
            mstore(add(off, 0x60), B2.offset)
        }
        {
            Point[] calldata U1 = proof.U1;
            assembly ("memory-safe") {
                mstore(add(off, 0x80), U1.offset)
            }
        }
        {
            Point[] calldata U2 = proof.U2;
            assembly ("memory-safe") {
                mstore(add(off, 0xa0), U2.offset)
            }
        }
        {
            uint256[] calldata z = proof.z;
            assembly ("memory-safe") {
                mstore(add(off, 0xc0), z.offset)
            }
        }
    }

    /// @dev Σ_j β^(2j−2)·(z_j·Δ1_j − U1_j − c·B1_j) + β^(2j−1)·(z_j·Δ2_j − U2_j − c·B2_j) = O for
    ///      `j = 1..q`, from the calldata offsets `off` = (Δ1, Δ2, B1, B2, U1, U2, z).
    function _blindMsm(uint256[7] memory off, uint256 q, uint256 c, uint256 b) private view returns (bool) {
        uint256 buf = _alloc(6 * q);
        uint256 w = 1;
        for (uint256 j; j < q; ++j) {
            uint256 zj = _wordAt(off[6] + 32 * j);
            for (uint256 k; k < 2; ++k) {
                _entryAt(buf, 6 * j + 3 * k, off[k] + 128 * j, mulmod(w, zj, G1.R));
                _entryAt(buf, 6 * j + 3 * k + 1, off[4 + k] + 128 * j, G1.R - w);
                _entryAt(buf, 6 * j + 3 * k + 2, off[2 + k] + 128 * j, G1.R - mulmod(w, c, G1.R));
                w = mulmod(w, b, G1.R);
            }
        }
        return _msmIsZero(buf, 6 * q);
    }

    function _wordAt(uint256 cd) private pure returns (uint256 v) {
        assembly ("memory-safe") {
            v := calldataload(cd)
        }
    }

    /// @dev st = keccak256(tag ‖ Δ1_1 ‖ Δ2_1 ‖ B1_1 ‖ B2_1 ‖ …); absorb U1_1 ‖ U2_1 ‖ …; c; absorb
    ///      z_1 ‖ … ‖ z_q; β. `off` as in `_blindMsm`.
    function _blindChallenges(uint256[7] memory off, uint256 q) private pure returns (uint256 c, uint256 b) {
        bytes32 tag = TAG_BLIND;
        bytes32 st;
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, tag)
            let o := add(p, 32)
            let d1 := mload(off)
            let d2 := mload(add(off, 0x20))
            let b1 := mload(add(off, 0x40))
            let b2 := mload(add(off, 0x60))
            for { let j := 0 } lt(j, q) { j := add(j, 1) } {
                let x := mul(j, 128)
                calldatacopy(o, add(d1, x), 128)
                calldatacopy(add(o, 128), add(d2, x), 128)
                calldatacopy(add(o, 256), add(b1, x), 128)
                calldatacopy(add(o, 384), add(b2, x), 128)
                o := add(o, 512)
            }
            st := keccak256(p, sub(o, p))
            mstore(p, st)
            o := add(p, 32)
            let u1 := mload(add(off, 0x80))
            let u2 := mload(add(off, 0xa0))
            for { let j := 0 } lt(j, q) { j := add(j, 1) } {
                let x := mul(j, 128)
                calldatacopy(o, add(u1, x), 128)
                calldatacopy(add(o, 128), add(u2, x), 128)
                o := add(o, 256)
            }
            st := keccak256(p, sub(o, p))
        }
        c = Transcript.challenge(st, 0);
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, st)
            calldatacopy(add(p, 32), mload(add(off, 0xc0)), mul(q, 32))
            st := keccak256(p, add(32, mul(q, 32)))
        }
        b = Transcript.challenge(st, 0);
    }

    // ------------------------------------------------------------------ MSM buffer

    function _alloc(uint256 k) private pure returns (uint256 buf) {
        assembly ("memory-safe") {
            buf := mload(0x40)
            mstore(0x40, add(buf, mul(add(k, 1), 160)))
        }
    }

    function _entry(uint256 buf, uint256 i, Point memory p, uint256 s) private pure {
        assembly ("memory-safe") {
            let a := add(buf, mul(i, 160))
            mcopy(a, p, 128)
            mstore(add(a, 128), s)
        }
    }

    /// @dev An entry whose point is the 128 calldata bytes at `cd`.
    function _entryAt(uint256 buf, uint256 i, uint256 cd, uint256 s) private pure {
        assembly ("memory-safe") {
            let a := add(buf, mul(i, 160))
            calldatacopy(a, cd, 128)
            mstore(add(a, 128), s)
        }
    }

    function _entryCd(uint256 buf, uint256 i, Point calldata p, uint256 s) private pure {
        assembly ("memory-safe") {
            let a := add(buf, mul(i, 160))
            calldatacopy(a, p, 128)
            mstore(add(a, 128), s)
        }
    }

    /// @dev One `G1MSM` over `k` entries; true iff it returns the identity. Reverts unless the call
    ///      succeeds and returns the 128 bytes of a point (§2.7).
    function _msmIsZero(uint256 buf, uint256 k) private view returns (bool ok) {
        assembly ("memory-safe") {
            let out := add(buf, mul(k, 160))
            let success := staticcall(gas(), 0x0c, buf, mul(k, 160), out, 128)
            // An address without the precompile answers with success and no data.
            if iszero(and(success, eq(returndatasize(), 128))) { revert(0, 0) }
            ok := iszero(
                or(or(mload(out), mload(add(out, 32))), or(mload(add(out, 64)), mload(add(out, 96))))
            )
        }
    }
}
