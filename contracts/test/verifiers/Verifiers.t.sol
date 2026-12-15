// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test, console} from "forge-std/Test.sol";
import {
    Point,
    KeyProof,
    DleqProof,
    ReencProof,
    BlindProof,
    KeyEscrow
} from "../../src/interfaces/ITrustPokerTypes.sol";
import {ShuffleVerifier} from "../../src/verifiers/ShuffleVerifier.sol";
import {SigmaVerifier} from "../../src/verifiers/SigmaVerifier.sol";
import {HashToCurve} from "../../src/verifiers/HashToCurve.sol";
import {G1} from "../../src/core/G1.sol";
import {Escrow} from "../../src/core/Escrow.sol";
import {TestG1} from "../utils/TestG1.sol";
import {SigmaProver} from "../utils/SigmaProver.sol";
import {ShuffleProver} from "../utils/ShuffleProver.sol";

/// @notice The verifiers of docs/PROTOCOL.md §2 against proofs of the independent client
///         implementation (client/core, `scripts/contract-fixtures.ts`) and of the Solidity test
///         prover; cheating provers, bit flips, non-canonical and non-subgroup points.
contract VerifiersTest is Test {
    ShuffleVerifier internal shuffle;
    SigmaVerifier internal sigma;
    string internal shuffleJson;
    string internal sigmaJson;
    string internal sharesJson;
    string internal reencJson;
    string internal blindJson;
    uint256 internal constant R = G1.R;
    /// @dev On y² = x³ + 4 (x = 4) but not in G1.
    bytes internal constant NON_SUBGROUP =
        hex"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000a989badd40d6212b33cffc3f3763e9bc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c";

    function setUp() public {
        shuffle = new ShuffleVerifier();
        sigma = new SigmaVerifier();
        shuffleJson = vm.readFile("test/fixtures/sigma/shuffle.json");
        sigmaJson = vm.readFile("test/fixtures/sigma/sigma.json");
        sharesJson = vm.readFile("test/fixtures/sigma/v3/shares.json");
        reencJson = vm.readFile("test/fixtures/sigma/v3/reencrypt.json");
        blindJson = vm.readFile("test/fixtures/sigma/v3/blind.json");
    }

    // ------------------------------------------------------------------ helpers

    function _pt(string memory json, string memory key) internal pure returns (Point memory) {
        return abi.decode(vm.parseJsonBytes(json, key), (Point));
    }

    function _pts(string memory json, string memory key) internal pure returns (Point[] memory out) {
        bytes memory b = vm.parseJsonBytes(json, key);
        out = new Point[](b.length / 128);
        for (uint256 i; i < out.length; ++i) {
            Point memory p = out[i];
            assembly ("memory-safe") {
                mcopy(p, add(add(b, 32), mul(i, 128)), 128)
            }
        }
    }

    function _deck(string memory key) internal view returns (Point[104] memory) {
        return abi.decode(vm.parseJsonBytes(shuffleJson, key), (Point[104]));
    }

    function _dleq(string memory json, string memory key) internal pure returns (DleqProof memory p) {
        p.T0 = _pt(json, string.concat(key, ".T0"));
        p.T1 = _pt(json, string.concat(key, ".T1"));
        p.z = _scalar(json, string.concat(key, ".z"));
    }

    function _scalar(string memory json, string memory key) internal pure returns (uint256) {
        return uint256(vm.parseJsonBytes32(json, key));
    }

    /// @dev JSON path of vector `i` in a fixture file of `test/fixtures/sigma/v3/`.
    function _vec(uint256 i) internal pure returns (string memory) {
        return string.concat(".vectors[", vm.toString(i), "]");
    }

    function _count(string memory json) internal view returns (uint256 n) {
        while (vm.keyExistsJson(json, string.concat(_vec(n), ".name"))) ++n;
    }

    function _shuffleOk(
        bytes32 ctx,
        Point memory J,
        Point[104] memory X,
        Point[104] memory Y,
        bytes memory proof
    ) internal view returns (bool) {
        try shuffle.verify{gas: 30_000_000}(ctx, J, X, Y, proof) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    // ------------------------------------------------------------------ commitment key, hash-to-curve

    /// The constructor's commitment key (RFC 9380 on the EVM) equals the client's (noble).
    function test_commitmentKeyMatchesClient() public view {
        Point[] memory ck = _pts(shuffleJson, ".ck");
        Point[53] memory onChain = shuffle.commitmentKey();
        assertEq(ck.length, 53);
        for (uint256 i; i < 53; ++i) {
            assertTrue(TestG1.eq(ck[i], onChain[i]), "generator");
        }
    }

    /// RFC 9380 J.9.1 vector for msg "abc" through the on-chain path.
    function test_hashToCurve_rfc9380Vector() public view {
        bytes memory p = HashToCurve.hashToG1("abc", "QUUX-V01-CS02-with-BLS12381G1_XMD:SHA-256_SSWU_RO_");
        assertEq(
            p,
            abi.encodePacked(
                bytes16(0),
                hex"03567bc5ef9c690c2ab2ecdf6a96ef1c139cc0b2f284dca0a9a7943388a49a3aee664ba5379a7655d3c68900be2f6903",
                bytes16(0),
                hex"0b9c15f3fe6e5cf4211f346271d7b01c8f3b28be689c8429c85b67af215533311f0b8dfaaa154fa6b88176c229f2885d"
            )
        );
    }

    function test_deployGas() public {
        uint256 g0 = gasleft();
        new ShuffleVerifier();
        console.log("ShuffleVerifier deploy gas", g0 - gasleft());
    }

    // ------------------------------------------------------------------ shuffle

    function test_shuffle_acceptsClientChain() public view {
        bytes32 ctx = vm.parseJsonBytes32(shuffleJson, ".ctx");
        Point memory J = _pt(shuffleJson, ".J");
        for (uint256 i; i < 3; ++i) {
            Point[104] memory X = _deck(string.concat(".decks[", vm.toString(i), "]"));
            Point[104] memory Y = _deck(string.concat(".decks[", vm.toString(i + 1), "]"));
            bytes memory proof =
                vm.parseJsonBytes(shuffleJson, string.concat(".proofs[", vm.toString(i), "]"));
            uint256 g0 = gasleft();
            assertTrue(shuffle.verify(ctx, J, X, Y, proof), "honest round");
            if (i == 1) console.log("shuffle verify gas (external call)", g0 - gasleft());
        }
        // deck_0 hashes to D0 (protocol §1).
        assertEq(
            keccak256(abi.encode(_deck(".decks[0]"))),
            0xc5880d132b9ae2bcd415380c6da43ba4140b60085ea57c6e6506273975e3a4c4
        );
    }

    function test_shuffle_rejectsOtherStatement() public view {
        bytes32 ctx = vm.parseJsonBytes32(shuffleJson, ".ctx");
        Point memory J = _pt(shuffleJson, ".J");
        Point[104] memory X = _deck(".decks[1]");
        Point[104] memory Y = _deck(".decks[2]");
        bytes memory proof = vm.parseJsonBytes(shuffleJson, ".proofs[1]");
        assertTrue(_shuffleOk(ctx, J, X, Y, proof));
        assertFalse(_shuffleOk(ctx ^ bytes32(uint256(1)), J, X, Y, proof), "other ctx");
        assertFalse(_shuffleOk(ctx, TestG1.mul(J, 2), X, Y, proof), "other J");
        assertFalse(_shuffleOk(ctx, J, _deck(".decks[0]"), Y, proof), "other input");
        assertFalse(_shuffleOk(ctx, J, X, _deck(".decks[3]"), proof), "other output");
        assertFalse(_shuffleOk(ctx, J, _deck(".decks[2]"), _deck(".decks[3]"), proof), "replayed proof");
        Point[104] memory sw = Y;
        (sw[0], sw[1], sw[2], sw[3]) = (Y[2], Y[3], Y[0], Y[1]);
        assertFalse(_shuffleOk(ctx, J, X, sw, proof), "two outputs swapped");
        assertFalse(_shuffleOk(ctx, J, X, Y, bytes.concat(proof, bytes1(0))), "long proof");
    }

    function test_shuffle_rejectsCheatingProvers() public view {
        bytes32 ctx = vm.parseJsonBytes32(shuffleJson, ".ctx");
        Point memory J = _pt(shuffleJson, ".J");
        Point[104] memory X = _deck(".decks[1]");
        string[5] memory names = ["nonPermutation", "substituted", "rerandC2", "rerandC1", "maskOtherKey"];
        for (uint256 i; i < 5; ++i) {
            Point[104] memory Y = _deck(string.concat(".cheats.", names[i], ".deckOut"));
            bytes memory proof = vm.parseJsonBytes(shuffleJson, string.concat(".cheats.", names[i], ".proof"));
            assertFalse(_shuffleOk(ctx, J, X, Y, proof), names[i]);
        }
    }

    /// Every element of the transcript changed by one bit is rejected; so is a non-canonical scalar.
    function test_shuffle_rejectsBitFlips() public view {
        bytes32 ctx = vm.parseJsonBytes32(shuffleJson, ".ctx");
        Point memory J = _pt(shuffleJson, ".J");
        Point[104] memory X = _deck(".decks[1]");
        Point[104] memory Y = _deck(".decks[2]");
        bytes memory proof = vm.parseJsonBytes(shuffleJson, ".proofs[1]");
        for (uint256 i; i < 8; ++i) {
            bytes memory bad = bytes.concat(proof);
            bad[128 * i + 127] ^= 0x01;
            assertFalse(_shuffleOk(ctx, J, X, Y, bad), "point bit");
        }
        for (uint256 i; i < 158; ++i) {
            bytes memory bad = bytes.concat(proof);
            bad[1024 + 32 * i + 31] ^= 0x01;
            assertFalse(_shuffleOk(ctx, J, X, Y, bad), "scalar bit");
        }
        bytes memory nc = bytes.concat(proof);
        uint256 s;
        assembly ("memory-safe") {
            s := mload(add(nc, add(32, 1024)))
        }
        s += R;
        assembly ("memory-safe") {
            mstore(add(nc, add(32, 1024)), s)
        }
        assertFalse(_shuffleOk(ctx, J, X, Y, nc), "non-canonical scalar");
    }

    /// A deck point outside G1, or with a non-canonical encoding, makes the verification revert.
    function test_shuffle_rejectsInvalidPoints() public view {
        bytes32 ctx = vm.parseJsonBytes32(shuffleJson, ".ctx");
        Point memory J = _pt(shuffleJson, ".J");
        Point[104] memory X = _deck(".decks[1]");
        Point[104] memory Y = _deck(".decks[2]");
        bytes memory proof = vm.parseJsonBytes(shuffleJson, ".proofs[1]");
        Point memory bad = abi.decode(NON_SUBGROUP, (Point));
        Point memory keep = Y[5];
        Y[5] = bad;
        assertFalse(_shuffleOk(ctx, J, X, Y, proof), "deck point outside G1");
        Y[5] = keep;
        Y[7].xHi |= 1 << 200; // a non-zero byte in the 16 padding bytes
        assertFalse(_shuffleOk(ctx, J, X, Y, proof), "padding byte");
        assertFalse(_shuffleOk(ctx, bad, X, _deck(".decks[2]"), proof), "J outside G1");
    }

    // ------------------------------------------------------------------ Σ-proofs from the client

    function test_sigma_clientKeyProof() public view {
        bytes32 ctx = vm.parseJsonBytes32(sigmaJson, ".key.ctx");
        Point memory pk = _pt(sigmaJson, ".key.pk");
        KeyProof memory kp =
            KeyProof(_pt(sigmaJson, ".key.proof.R"), vm.parseJsonUint(sigmaJson, ".key.proof.z"));
        assertTrue(sigma.verifyKey(ctx, pk, kp, new Point[](0)), "key");
        assertFalse(sigma.verifyKey(ctx ^ bytes32(uint256(1)), pk, kp, new Point[](0)), "key: other ctx");
    }

    /// The client's escrow complaint proof (§2.9) verifies; another statement or `z` is rejected.
    function test_sigma_clientComplaintProof() public view {
        Point memory E = _pt(sigmaJson, ".complaint.E");
        Point memory B = _pt(sigmaJson, ".complaint.B");
        Point memory K = _pt(sigmaJson, ".complaint.K");
        DleqProof memory p = DleqProof(
            _pt(sigmaJson, ".complaint.proof.T0"),
            _pt(sigmaJson, ".complaint.proof.T1"),
            vm.parseJsonUint(sigmaJson, ".complaint.proof.z")
        );
        assertTrue(sigma.verifyComplaint(E, B, K, p), "complaint");
        assertFalse(sigma.verifyComplaint(B, E, K, p), "swapped statement");
        p.z = addmod(p.z, 1, G1.R);
        assertFalse(sigma.verifyComplaint(E, B, K, p), "other z");
    }

    /// The client's escrow pad and escrow hash (§6.13) equal the core's.
    function test_escrow_clientPadAndHash() public {
        EscrowProbe probe = new EscrowProbe();
        Point memory pk = _pt(sigmaJson, ".escrow.pk");
        Point memory K = _pt(sigmaJson, ".escrow.K");
        Point[] memory A = new Point[](1);
        A[0] = _pt(sigmaJson, ".escrow.A[0]");
        bytes32 aHash = vm.parseJsonBytes32(sigmaJson, ".escrow.aHash");
        assertEq(keccak256(abi.encode(A)), aHash, "commitments hash");
        uint256 pad = probe.pad(
            vm.parseJsonBytes32(sigmaJson, ".escrow.ctx"),
            vm.parseJsonUint(sigmaJson, ".escrow.x"),
            pk,
            K,
            aHash
        );
        assertEq(pad, vm.parseJsonUint(sigmaJson, ".escrow.pad"), "pad");
        uint256[] memory ct = vm.parseJsonUintArray(sigmaJson, ".escrow.ct");
        assertEq(
            probe.hash(pk, KeyEscrow(A, ct)), vm.parseJsonBytes32(sigmaJson, ".escrow.hash"), "escrow hash"
        );
    }

    /// Share proofs (§2.3) of the client: every vector as flagged; a valid one changed is rejected.
    function test_sigma_clientShareProofs() public view {
        uint256 n = _count(sharesJson);
        assertGt(n, 0, "no vectors");
        for (uint256 i; i < n; ++i) {
            string memory v = _vec(i);
            string memory name = vm.parseJsonString(sharesJson, string.concat(v, ".name"));
            Point memory P = _pt(sharesJson, string.concat(v, ".statement.P"));
            Point[] memory c1 = _pts(sharesJson, string.concat(v, ".statement.c1"));
            Point[] memory dd = _pts(sharesJson, string.concat(v, ".statement.d"));
            DleqProof memory p = _dleq(sharesJson, string.concat(v, ".proof"));
            bool valid = vm.parseJsonBool(sharesJson, string.concat(v, ".valid"));
            assertEq(sigma.verifyShares(P, c1, dd, p), valid, name);
            if (!valid) continue;
            dd[dd.length - 1] = TestG1.add(dd[dd.length - 1], TestG1.G());
            assertFalse(sigma.verifyShares(P, c1, dd, p), string.concat(name, ": wrong share"));
        }
    }

    function _reenc(string memory v)
        internal
        view
        returns (
            Point memory pk,
            Point memory J,
            Point[2] memory c1,
            Point[2] memory Rk,
            Point[2] memory H1,
            Point[2] memory H2,
            ReencProof memory p
        )
    {
        string memory s = string.concat(v, ".statement.");
        string memory q = string.concat(v, ".proof.");
        pk = _pt(reencJson, string.concat(s, "pk"));
        J = _pt(reencJson, string.concat(s, "J"));
        for (uint256 k; k < 2; ++k) {
            string memory x = k == 0 ? "_1" : "_2";
            c1[k] = _pt(reencJson, string.concat(s, "c1", x));
            Rk[k] = _pt(reencJson, string.concat(s, "R", x));
            H1[k] = _pt(reencJson, string.concat(s, "H1", x));
            H2[k] = _pt(reencJson, string.concat(s, "H2", x));
            p.T1[k] = _pt(reencJson, string.concat(q, "T1", x));
            p.T2[k] = _pt(reencJson, string.concat(q, "T2", x));
            p.zr[k] = _scalar(reencJson, string.concat(q, "z", x));
        }
        p.T0 = _pt(reencJson, string.concat(q, "T0"));
        p.z = _scalar(reencJson, string.concat(q, "z"));
    }

    /// Hole re-encryption proofs (§2.5) of the client: every vector as flagged; another `J` is
    /// rejected.
    function test_sigma_clientReencryptProofs() public view {
        uint256 n = _count(reencJson);
        assertGt(n, 0, "no vectors");
        for (uint256 i; i < n; ++i) {
            string memory v = _vec(i);
            string memory name = vm.parseJsonString(reencJson, string.concat(v, ".name"));
            (
                Point memory pk,
                Point memory J,
                Point[2] memory c1,
                Point[2] memory Rk,
                Point[2] memory H1,
                Point[2] memory H2,
                ReencProof memory p
            ) = _reenc(v);
            bool valid = vm.parseJsonBool(reencJson, string.concat(v, ".valid"));
            assertEq(sigma.verifyReencrypt(pk, J, c1, Rk, H1, H2, p), valid, name);
            if (!valid) continue;
            assertFalse(
                sigma.verifyReencrypt(pk, TestG1.add(J, TestG1.G()), c1, Rk, H1, H2, p),
                string.concat(name, ": other J")
            );
        }
    }

    /// Blinding proofs (§2.8) of the client: every vector as flagged; a blind swapped is rejected.
    function test_sigma_clientBlindProofs() public view {
        uint256 n = _count(blindJson);
        assertGt(n, 0, "no vectors");
        for (uint256 i; i < n; ++i) {
            string memory v = _vec(i);
            string memory name = vm.parseJsonString(blindJson, string.concat(v, ".name"));
            Point[] memory D1 = _pts(blindJson, string.concat(v, ".statement.delta1"));
            Point[] memory D2 = _pts(blindJson, string.concat(v, ".statement.delta2"));
            Point[] memory B1 = _pts(blindJson, string.concat(v, ".statement.B1"));
            Point[] memory B2 = _pts(blindJson, string.concat(v, ".statement.B2"));
            BlindProof memory p;
            p.U1 = _pts(blindJson, string.concat(v, ".proof.U1"));
            p.U2 = _pts(blindJson, string.concat(v, ".proof.U2"));
            bytes32[] memory z = vm.parseJsonBytes32Array(blindJson, string.concat(v, ".proof.z"));
            p.z = new uint256[](z.length);
            for (uint256 k; k < z.length; ++k) {
                p.z[k] = uint256(z[k]);
            }
            bool valid = vm.parseJsonBool(blindJson, string.concat(v, ".valid"));
            assertEq(sigma.verifyBlinds(D1, D2, B1, B2, p), valid, name);
            if (!valid) continue;
            B2[0] = TestG1.add(B2[0], TestG1.G());
            assertFalse(sigma.verifyBlinds(D1, D2, B1, B2, p), string.concat(name, ": other blind"));
        }
    }

    // ------------------------------------------------------------------ Σ-proofs from SigmaProver

    function test_sigma_solidityProverRoundTrip() public view {
        bytes32 ctx = keccak256("ctx");
        uint256 sk = TestG1.scalar("sk");
        Point memory pk = TestG1.mulG(sk);
        KeyProof memory kp = SigmaProver.proveKey(ctx, sk, TestG1.scalar("t"));
        uint256 g0 = gasleft();
        assertTrue(sigma.verifyKey(ctx, pk, kp, new Point[](0)));
        console.log("verifyKey gas", g0 - gasleft());
        kp.z = addmod(kp.z, 1, R);
        assertFalse(sigma.verifyKey(ctx, pk, kp, new Point[](0)), "tampered z");

        uint256[4] memory sizes = [uint256(2), 5, 16, 127];
        for (uint256 s; s < 4; ++s) {
            Point[] memory c1 = new Point[](sizes[s]);
            for (uint256 k; k < c1.length; ++k) {
                c1[k] = TestG1.mulG(TestG1.scalar(abi.encode("c1", k)));
            }
            (Point[] memory d, DleqProof memory p) = SigmaProver.proveShares(pk, sk, c1, TestG1.scalar("t2"));
            g0 = gasleft();
            assertTrue(sigma.verifyShares(pk, c1, d, p));
            console.log("verifyShares gas, items:", sizes[s], g0 - gasleft());
        }
        // 128 items: beyond the challenge numbers (§2.1).
        Point[] memory big = new Point[](128);
        for (uint256 k; k < 128; ++k) {
            big[k] = TestG1.mulG(k + 2);
        }
        DleqProof memory bp;
        Point[] memory bd = new Point[](128);
        for (uint256 k; k < 128; ++k) {
            bd[k] = TestG1.mul(big[k], sk);
        }
        assertFalse(sigma.verifyShares(pk, big, bd, bp), "128 items rejected");

        // Escrow complaint (§2.9): base B is a dealer's hand key.
        uint256 skEnc = TestG1.scalar("enc");
        Point memory B = TestG1.mulG(TestG1.scalar("dealer"));
        (Point memory K, DleqProof memory cp) = SigmaProver.proveComplaint(skEnc, B, TestG1.scalar("t3"));
        g0 = gasleft();
        assertTrue(sigma.verifyComplaint(TestG1.mulG(skEnc), B, K, cp));
        console.log("verifyComplaint gas", g0 - gasleft());
        assertFalse(sigma.verifyComplaint(TestG1.mulG(skEnc + 1), B, K, cp), "other seat key");
        assertFalse(sigma.verifyComplaint(TestG1.mulG(skEnc), TestG1.mulG(7), K, cp), "other base");
        assertFalse(sigma.verifyComplaint(TestG1.mulG(skEnc), B, TestG1.add(K, TestG1.G()), cp), "other K");
        cp.z = addmod(cp.z, 1, R);
        assertFalse(sigma.verifyComplaint(TestG1.mulG(skEnc), B, K, cp), "tampered z");
    }

    /// `extra` points (escrow commitments) are validated in the key proof's check (§2.2, §6.13).
    function test_sigma_extraPointsValidated() public {
        bytes32 ctx = keccak256("ctx");
        uint256 sk = TestG1.scalar("sk");
        KeyProof memory kp = SigmaProver.proveKey(ctx, sk, TestG1.scalar("t"));
        Point[] memory extra = new Point[](2);
        extra[0] = TestG1.mulG(3);
        extra[1] = TestG1.mulG(4);
        Point memory pk = TestG1.mulG(sk);
        assertTrue(sigma.verifyKey(ctx, pk, kp, extra));
        extra[1] = abi.decode(NON_SUBGROUP, (Point));
        vm.expectRevert();
        sigma.verifyKey(ctx, pk, kp, extra);
    }

    /// A point outside G1 in a statement or proof makes the call revert (§2.7).
    function test_sigma_invalidPointsRevert() public {
        bytes32 ctx = keccak256("ctx");
        KeyProof memory kp = SigmaProver.proveKey(ctx, 5, 6);
        Point memory bad = abi.decode(NON_SUBGROUP, (Point));
        vm.expectRevert();
        sigma.verifyKey(ctx, bad, kp, new Point[](0));
        Point[] memory D = new Point[](1);
        D[0] = TestG1.mulG(3);
        uint256[] memory a = new uint256[](1);
        a[0] = 4;
        (Point[] memory B1, Point[] memory B2, BlindProof memory p) = SigmaProver.proveBlinds(D, D, a, a);
        B1[0] = bad;
        vm.expectRevert();
        sigma.verifyBlinds(D, D, B1, B2, p);
    }

    /// Re-encryption (§2.5) and blinding (§2.8) proofs of the Solidity prover; gas per size.
    function test_sigma_solidityProverRedeal() public view {
        SigmaProver.Reenc memory s;
        s.sk = TestG1.scalar("sk");
        s.pk = TestG1.mulG(s.sk);
        s.J = TestG1.mulG(TestG1.scalar("J'"));
        for (uint256 k; k < 2; ++k) {
            s.c1[k] = TestG1.mulG(TestG1.scalar(abi.encode("c1", k)));
            s.R[k] = TestG1.add(TestG1.mulG(k + 7), TestG1.mul(s.c1[k], s.sk)); // card k + 7
            s.rho[k] = TestG1.scalar(abi.encode("rho", k));
        }
        (Point[2] memory H1, Point[2] memory H2, ReencProof memory rp) =
            SigmaProver.proveReencrypt(s, 11, 12, 13);
        uint256 g0 = gasleft();
        assertTrue(sigma.verifyReencrypt(s.pk, s.J, s.c1, s.R, H1, H2, rp));
        console.log("verifyReencrypt gas", g0 - gasleft());
        H2[1] = TestG1.add(H2[1], TestG1.G()); // another card
        assertFalse(sigma.verifyReencrypt(s.pk, s.J, s.c1, s.R, H1, H2, rp), "another card");

        uint256[3] memory sizes = [uint256(1), 16, 80];
        for (uint256 z; z < 3; ++z) {
            uint256 q = sizes[z];
            Point[] memory D1 = new Point[](q);
            Point[] memory D2 = new Point[](q);
            uint256[] memory a = new uint256[](q);
            uint256[] memory u = new uint256[](q);
            for (uint256 j; j < q; ++j) {
                D1[j] = TestG1.mulG(TestG1.scalar(abi.encode("D1", j)));
                D2[j] = TestG1.mulG(TestG1.scalar(abi.encode("D2", j)));
                a[j] = TestG1.scalar(abi.encode("a", j));
                u[j] = TestG1.scalar(abi.encode("u", j));
            }
            (Point[] memory B1, Point[] memory B2, BlindProof memory p) =
                SigmaProver.proveBlinds(D1, D2, a, u);
            g0 = gasleft();
            assertTrue(sigma.verifyBlinds(D1, D2, B1, B2, p));
            console.log("verifyBlinds gas, pairs:", q, g0 - gasleft());
            if (q > 1) {
                (B1[0], B1[1]) = (B1[1], B1[0]);
                (B2[0], B2[1]) = (B2[1], B2[0]);
                assertFalse(sigma.verifyBlinds(D1, D2, B1, B2, p), "blinds swapped");
            }
        }
    }

    // ------------------------------------------------------------------ the Solidity test prover

    /// The test prover (third implementation) produces proofs the verifier accepts; a permutation
    /// chosen by the caller fixes the output order.
    function test_shuffle_solidityProver() public {
        ShuffleProver prover = new ShuffleProver(shuffle.commitmentKey());
        Point memory J = TestG1.mulG(TestG1.scalar("J"));
        Point[104] memory X = _deck(".decks[0]");
        uint256[52] memory perm;
        for (uint256 l; l < 52; ++l) {
            perm[l] = (l * 7 + 3) % 52;
        }
        bytes32 ctx = keccak256("ctx");
        uint256 g0 = gasleft();
        (Point[104] memory Y, bytes memory proof) = prover.prove(ctx, J, X, perm, keccak256("seed"));
        console.log("ShuffleProver gas", g0 - gasleft());
        assertTrue(shuffle.verify(ctx, J, X, Y, proof), "solidity prover");
        assertFalse(_shuffleOk(keccak256("other"), J, X, Y, proof));
        // output l re-encrypts input perm[l]: with J = sk·G, decrypting gives card perm[l] + 1
        uint256 sk = TestG1.scalar("J");
        Point memory M = TestG1.sub(Y[2 * 5 + 1], TestG1.mul(Y[2 * 5], sk));
        assertTrue(TestG1.eq(M, TestG1.mulG(perm[5] + 1)), "order");
    }
}

/// @notice TEST ONLY: the core's escrow pad and hash (internal `Escrow` functions) as external calls.
contract EscrowProbe {
    function pad(bytes32 ctx, uint256 x, Point memory pk, Point calldata K, bytes32 aHash)
        external
        pure
        returns (uint256)
    {
        return Escrow.pad(ctx, x, pk, K, aHash);
    }

    function hash(Point calldata pk, KeyEscrow calldata e) external pure returns (bytes32) {
        return Escrow.hash(pk, e);
    }
}
