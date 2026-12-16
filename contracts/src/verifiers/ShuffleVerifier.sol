// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {SSTORE2} from "solady/utils/SSTORE2.sol";
import {Point} from "../interfaces/ITrustPokerTypes.sol";
import {IShuffleVerifier} from "../interfaces/IShuffleVerifier.sol";
import {Transcript} from "./Transcript.sol";
import {HashToCurve} from "./HashToCurve.sol";

/// @title Bayer–Groth shuffle verifier on BLS12-381 `G1` (docs/PROTOCOL.md section 2.4).
/// @notice Partition m·n = 1·52. The five equations of §2.4 are folded with β^0..β^4 into ONE
///         `BLS12_G1MSM` over the commitment key, G, J, the 8 proof points and the 208 deck points
///         (271 entries), accepted iff the result is the identity. The precompile validates every
///         point (canonical, on the curve, in `G1`); an invalid point makes the call revert.
///
///         The commitment key `g_1..g_52, h` (§2.6) is derived in the constructor with RFC 9380
///         hash-to-curve (suite BLS12381G1_XMD:SHA-256_SSWU_RO_) on the EVM: expand_message_xmd with
///         the SHA-256 precompile, reduction mod p with MODEXP, `BLS12_MAP_FP_TO_G1` (SSWU, isogeny,
///         cofactor clearing) of both field elements, `BLS12_G1ADD`. No deployer input.
///         Own implementation from the thesis (docs/references/).
contract ShuffleVerifier is IShuffleVerifier {
    uint256 internal constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    bytes32 internal constant TAG_SHUFFLE = keccak256("TrustPoker/v3/shuffle");
    bytes internal constant DST = "TRUSTPOKER-V1-BG-CK-BLS12381G1_XMD:SHA-256_SSWU_RO_";
    bytes internal constant G_BYTES =
        hex"0000000000000000000000000000000017f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb0000000000000000000000000000000008b3f481e3aaa0f1a09e30ed741d8ae4fcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1";

    uint256 internal constant N = 52;
    /// @dev Proof: 8 points, 158 scalars.
    uint256 internal constant NP = 8;
    uint256 internal constant NS = 158;
    uint256 public constant PROOF_BYTES = NP * 128 + NS * 32;
    /// @dev Scalar offsets: ã (52), b̃_2..b̃_51 (50), r̃, s̃, â (52), r̂, τ̂.
    uint256 internal constant S_AT = 0;
    uint256 internal constant S_BT = 52;
    uint256 internal constant S_RT = 102;
    uint256 internal constant S_ST = 103;
    uint256 internal constant S_AH = 104;
    uint256 internal constant S_RH = 156;
    uint256 internal constant S_TH = 157;
    /// @dev MSM entries: g_1..g_52 (0..51), h (52), G (53), J (54), proof points (55..62), X (63..166),
    ///      Y (167..270).
    uint256 internal constant E_H = 52;
    uint256 internal constant E_PROOF = 55;
    uint256 internal constant E_X = 63;
    uint256 internal constant E_Y = 167;
    uint256 internal constant K = 271;
    uint256 internal constant ENT = 160;

    /// @dev SSTORE2 data: MSM entries (point, zero scalar) for g_1..g_52, h, G.
    address internal immutable keyData;

    constructor() {
        bytes memory entries = new bytes((N + 2) * ENT);
        for (uint256 i = 1; i <= N + 1; ++i) {
            bytes memory m = i <= N ? abi.encodePacked("g", uint16(i)) : bytes("h");
            bytes memory pt = HashToCurve.hashToG1(m, DST);
            assembly ("memory-safe") {
                mcopy(add(add(entries, 32), mul(sub(i, 1), 160)), add(pt, 32), 128)
            }
        }
        bytes memory g = G_BYTES;
        assembly ("memory-safe") {
            mcopy(add(add(entries, 32), mul(53, 160)), add(g, 32), 128)
        }
        keyData = SSTORE2.write(entries);
    }

    /// @inheritdoc IShuffleVerifier
    function commitmentKey() external view returns (Point[53] memory key) {
        bytes memory data = SSTORE2.read(keyData);
        for (uint256 i; i < 53; ++i) {
            Point memory p = key[i];
            assembly ("memory-safe") {
                mcopy(p, add(add(data, 32), mul(i, 160)), 128)
            }
        }
    }

    // ------------------------------------------------------------------ verification

    struct V {
        uint256 x;
        uint256 y;
        uint256 z;
        uint256 e;
        uint256 beta;
        uint256 target; // T = Π (y·i + x^i − z)
        uint256 so; // calldata offset of the scalars
        uint256 jOff;
        uint256 xOff;
        uint256 yOff;
        uint256 pOff;
        uint256[5] w; // β^0..β^4
    }

    /// @inheritdoc IShuffleVerifier
    function verify(
        bytes32 ctx,
        Point calldata J,
        Point[104] calldata X,
        Point[104] calldata Y,
        bytes calldata proof
    ) external view returns (bool) {
        if (proof.length != PROOF_BYTES) return false;
        V memory v;
        (v.jOff, v.xOff, v.yOff, v.pOff) = (_offP(J), _offD(X), _offD(Y), _offB(proof));
        v.so = v.pOff + NP * 128;
        for (uint256 i; i < NS; ++i) {
            if (_cd(v.so + 32 * i) >= R) return false; // canonical scalars
        }
        if (!_transcript(v, ctx)) return false;
        v.w[0] = 1;
        for (uint256 j = 1; j < 5; ++j) v.w[j] = mulmod(v.w[j - 1], v.beta, R);

        uint256 buf;
        assembly ("memory-safe") {
            buf := mload(0x40)
            mstore(0x40, add(buf, mul(add(K, 1), 160)))
        }
        address kd = keyData;
        uint256 jOff = v.jOff;
        assembly ("memory-safe") {
            extcodecopy(kd, buf, 1, mul(54, 160)) // g_1..g_52, h, G with zero scalars
            calldatacopy(add(buf, mul(54, 160)), jOff, 128) // J
        }
        _deckX(v, buf + E_X * ENT);
        _proofPoints(v, buf + E_PROOF * ENT);
        _deckY(v, buf + E_Y * ENT);
        _keyScalars(v, buf);
        return _msmIsZero(buf, K);
    }

    /// @dev x; y, z; e; β (§2.4). Every challenge must be non-zero.
    function _transcript(V memory v, bytes32 ctx) private pure returns (bool) {
        bytes32 hX = _hashCd(v.xOff, 13312);
        bytes32 hY = _hashCd(v.yOff, 13312);
        bytes32 tag = TAG_SHUFFLE;
        uint256 jOff = v.jOff;
        bytes32 st;
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, tag)
            mstore(add(p, 32), ctx)
            calldatacopy(add(p, 64), jOff, 128)
            mstore(add(p, 192), hX)
            mstore(add(p, 224), hY)
            st := keccak256(p, 256)
        }
        uint256 o = v.pOff;
        st = _absorb(st, o, 128);
        v.x = Transcript.challenge(st, 0);
        st = _absorb(st, o + 128, 128);
        v.y = Transcript.challenge(st, 0);
        v.z = Transcript.challenge(st, 1);
        st = _absorb(st, o + 256, 6 * 128);
        v.e = Transcript.challenge(st, 0);
        st = _absorb(st, v.so, NS * 32);
        v.beta = Transcript.challenge(st, 0);
        return v.x != 0 && v.y != 0 && v.z != 0 && v.e != 0 && v.beta != 0;
    }

    /// @dev X entries: scalar e·x^i·(w3 | w4); also T = Π (y·i + x^i − z).
    function _deckX(V memory v, uint256 dst) private pure {
        uint256 w3 = mulmod(v.w[3], v.e, R);
        uint256 w4 = mulmod(v.w[4], v.e, R);
        uint256[3] memory c = [v.x, v.y, R - v.z];
        uint256 src = v.xOff;
        uint256 t = 1;
        assembly ("memory-safe") {
            let r := R
            let xi := 1
            for { let i := 1 } lt(i, 53) { i := add(i, 1) } {
                xi := mulmod(xi, mload(c), r)
                t := mulmod(
                    t,
                    addmod(addmod(mulmod(mload(add(c, 32)), i, r), xi, r), mload(add(c, 64)), r),
                    r
                )
                calldatacopy(dst, src, 128)
                mstore(add(dst, 128), mulmod(w3, xi, r))
                calldatacopy(add(dst, 160), add(src, 128), 128)
                mstore(add(dst, 288), mulmod(w4, xi, r))
                dst := add(dst, 320)
                src := add(src, 256)
            }
        }
        v.target = t;
    }

    /// @dev Y entries: scalar −â_l·(w3 | w4).
    function _deckY(V memory v, uint256 dst) private pure {
        uint256 n3 = R - v.w[3];
        uint256 n4 = R - v.w[4];
        uint256 ah = v.so + 32 * S_AH;
        uint256 src = v.yOff;
        assembly ("memory-safe") {
            let r := R
            for { let l := 0 } lt(l, 52) { l := add(l, 1) } {
                let a := calldataload(add(ah, mul(32, l)))
                calldatacopy(dst, src, 128)
                mstore(add(dst, 128), mulmod(n3, a, r))
                calldatacopy(add(dst, 160), add(src, 128), 128)
                mstore(add(dst, 288), mulmod(n4, a, r))
                dst := add(dst, 320)
                src := add(src, 256)
            }
        }
    }

    /// @dev Proof points c_A, c_B, c_d, c_δ, c_Δ, c_A0, E_0.c1, E_0.c2 with their scalars.
    function _proofPoints(V memory v, uint256 dst) private pure {
        uint256[8] memory ps;
        uint256 e = v.e;
        uint256 w0e = mulmod(v.w[0], e, R);
        ps[0] = mulmod(w0e, v.y, R); // c_A: in c_F with e
        ps[1] = addmod(w0e, mulmod(v.w[2], e, R), R); // c_B: c_F, and e·c_B in eq. 3
        ps[2] = v.w[0]; // c_d
        ps[3] = v.w[1]; // c_δ
        ps[4] = mulmod(v.w[1], e, R); // c_Δ
        ps[5] = v.w[2]; // c_A0
        ps[6] = v.w[3]; // E_0.c1
        ps[7] = v.w[4]; // E_0.c2
        uint256 src = v.pOff;
        for (uint256 i; i < 8; ++i) {
            uint256 s = ps[i];
            assembly ("memory-safe") {
                let a := add(dst, mul(i, 160))
                calldatacopy(a, add(src, mul(i, 128)), 128)
                mstore(add(a, 128), s)
            }
        }
    }

    /// @dev Scalars of g_1..g_52, h, G, J.
    function _keyScalars(V memory v, uint256 buf) private pure {
        uint256 so = v.so;
        // c_F = y·c_A + c_B − z·Σg enters eq. 1 with e: every g_l gets −w0·e·z.
        uint256 sg = R - mulmod(mulmod(v.w[0], v.e, R), v.z, R);
        uint256 eT = mulmod(v.e, v.target, R);
        for (uint256 l = 1; l <= N; ++l) {
            uint256 s = addmod(sg, R - _gNeg(v, so, l, eT), R);
            assembly ("memory-safe") {
                mstore(add(add(buf, mul(sub(l, 1), 160)), 128), s)
            }
        }
        _hGJ(v, so, buf + E_H * ENT);
    }

    /// @dev w0·ã_l + w1·v_l (l ≤ 51) + w2·â_l, with v_l = e·b̃_(l+1) − b̃_l·ã_(l+1).
    function _gNeg(V memory v, uint256 so, uint256 l, uint256 eT) private pure returns (uint256 neg) {
        uint256 atl = _cd(so + 32 * (S_AT + l - 1));
        neg = addmod(mulmod(v.w[0], atl, R), mulmod(v.w[2], _cd(so + 32 * (S_AH + l - 1)), R), R);
        if (l < N) {
            uint256 btl = l == 1 ? atl : _cd(so + 32 * (S_BT + l - 2));
            uint256 btl1 = l + 1 == N ? eT : _cd(so + 32 * (S_BT + l - 1));
            uint256 vl = addmod(mulmod(v.e, btl1, R), R - mulmod(btl, _cd(so + 32 * (S_AT + l)), R), R);
            neg = addmod(neg, mulmod(v.w[1], vl, R), R);
        }
    }

    /// @dev h: −(w0·r̃ + w1·s̃ + w2·r̂); G: −w3·τ̂; J: −w4·τ̂.
    function _hGJ(V memory v, uint256 so, uint256 dst) private pure {
        uint256 nh = mulmod(v.w[0], _cd(so + 32 * S_RT), R);
        nh = addmod(nh, mulmod(v.w[1], _cd(so + 32 * S_ST), R), R);
        nh = addmod(nh, mulmod(v.w[2], _cd(so + 32 * S_RH), R), R);
        uint256 th = _cd(so + 32 * S_TH);
        uint256 sh = (R - nh) % R;
        uint256 sG = (R - mulmod(v.w[3], th, R)) % R;
        uint256 sJ = (R - mulmod(v.w[4], th, R)) % R;
        assembly ("memory-safe") {
            mstore(add(dst, 128), sh)
            mstore(add(dst, 288), sG)
            mstore(add(dst, 448), sJ)
        }
    }

    // ------------------------------------------------------------------ helpers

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

    function _offP(Point calldata p) private pure returns (uint256 o) {
        assembly ("memory-safe") {
            o := p
        }
    }

    function _offD(Point[104] calldata d) private pure returns (uint256 o) {
        assembly ("memory-safe") {
            o := d
        }
    }

    function _offB(bytes calldata b) private pure returns (uint256 o) {
        assembly ("memory-safe") {
            o := b.offset
        }
    }

    function _cd(uint256 off) private pure returns (uint256 x) {
        assembly ("memory-safe") {
            x := calldataload(off)
        }
    }

    function _hashCd(uint256 off, uint256 len) private pure returns (bytes32 h) {
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, off, len)
            h := keccak256(p, len)
        }
    }

    function _absorb(bytes32 st, uint256 off, uint256 len) private pure returns (bytes32 h) {
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, st)
            calldatacopy(add(p, 32), off, len)
            h := keccak256(p, add(len, 32))
        }
    }
}
