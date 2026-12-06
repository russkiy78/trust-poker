// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {ISigmaVerifier} from "../interfaces/ISigmaVerifier.sol";
import {IShuffleVerifier} from "../interfaces/IShuffleVerifier.sol";
import {Point, KeyProof, KeyEscrow} from "../interfaces/ITrustPokerTypes.sol";
import {Deps} from "./Types.sol";
import {G1, PointS} from "./G1.sol";
import {Escrow} from "./Escrow.sol";

/// @title Keys, escrows and shuffle rounds (docs/PROTOCOL.md sections 6.1, 6.2, 6.13), shared by a
///        hand's own key generation and shuffle and the preparation of the next hand (`PrepLib`),
///        a new deck (`RedealLib`) and seat keys (`SeatsLib`).
/// @notice Internal library. Every point taken from calldata is validated by the verifier call
///         that receives it (a `G1MSM`, protocol §2.7) before it is stored or added.
library KeyOps {
    /// @notice A key with its key proof (§2.2) and, in a resilient hand of `n` players, its escrow
    ///         (§6.13): `pk ≠ O`; strict: `escrow` empty; resilient: `A` has `n − 2` entries, `ct`
    ///         `n − 1`, every `ct < r`, and the commitments validated in the proof's check. The
    ///         caller picks the proof's domain in `ctx`. Returns the escrow hash (0 for strict).
    function verifyKey(
        Deps memory deps,
        bytes32 ctx,
        Point calldata pk,
        KeyEscrow calldata e,
        KeyProof calldata proof,
        uint256 n,
        bool resilient
    ) internal view returns (bytes32 escrowHash) {
        Point[] memory extra;
        if (resilient) {
            if (e.A.length != n - 2 || e.ct.length != n - 1) revert ITrustPoker.InvalidEscrow();
            for (uint256 j; j < n - 1; ++j) {
                // forge-lint: disable-next-line(require-revert-in-loop)
                if (e.ct[j] >= G1.R) revert ITrustPoker.InvalidEscrow();
            }
            extra = e.A;
            escrowHash = Escrow.hash(pk, e);
        } else {
            if (e.A.length != 0 || e.ct.length != 0) revert ITrustPoker.InvalidEscrow();
        }
        verifyPlainKey(deps, ctx, pk, proof, extra);
    }

    /// @notice A key with its key proof (§2.2): `pk ≠ O` and a valid proof for `ctx`; the points of
    ///         `extra` are validated in the same check.
    function verifyPlainKey(
        Deps memory deps,
        bytes32 ctx,
        Point calldata pk,
        KeyProof calldata proof,
        Point[] memory extra
    ) internal view {
        if (G1.isZeroCd(pk)) revert ITrustPoker.IdentityKey();
        bool ok;
        try ISigmaVerifier(deps.sigma).verifyKey(ctx, pk, proof, extra) returns (bool v) {
            ok = v;
        } catch {}
        if (!ok) revert ITrustPoker.InvalidProof();
    }

    /// @notice `pk` differs from every key already submitted (`keys` bitmask over `stored`).
    function checkUnique(PointS[9] storage stored, uint16 keys, uint256 n, Point calldata pk) internal view {
        uint256 hi = (pk.xHi << 128) | pk.yHi;
        for (uint256 j; j < n; ++j) {
            if ((uint256(keys) >> j) & 1 == 0) continue;
            PointS storage q = stored[j];
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (q.hi == hi && q.xLo == pk.xLo && q.yLo == pk.yLo) revert ITrustPoker.DuplicateKey();
        }
    }

    /// @notice `J = Σ pk` over the first `n` stored keys (validated when stored); `J ≠ O`.
    function jointKey(PointS[9] storage pk, uint256 n) internal view returns (Point memory J) {
        // forge-lint: disable-next-line(unsafe-typecast)
        J = keySum(pk, uint16((1 << n) - 1));
        if (G1.isZero(J)) revert ITrustPoker.IdentityJointKey();
    }

    /// @notice `Σ pk_i` over the roster bits of `mask` (at least one); may be `O`.
    function keySum(PointS[9] storage pk, uint16 mask) internal view returns (Point memory J) {
        bool first = true;
        for (uint256 j; mask >> j != 0; ++j) {
            if ((mask >> j) & 1 == 0) continue;
            if (first) {
                J = G1.load(pk[j]);
                first = false;
            } else {
                J = G1.add(J, G1.load(pk[j]));
            }
        }
    }

    /// @notice One shuffle round (§6.2): `DeckHash(deckIn)` must be `chain`; the shuffle proof for
    ///         `(ctx, J, deckIn, deckOut)` must be valid. Returns `DeckHash(deckOut)`.
    function verifyRound(
        Deps memory deps,
        bytes32 ctx,
        Point memory J,
        bytes32 chain,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) internal view returns (bytes32) {
        if (G1.deckHash(deckIn) != chain) revert ITrustPoker.CommitmentMismatch();
        bool ok;
        try IShuffleVerifier(deps.shuffle).verify(ctx, J, deckIn, deckOut, proof) returns (bool valid) {
            ok = valid;
        } catch {}
        if (!ok) revert ITrustPoker.InvalidProof();
        return G1.deckHash(deckOut);
    }
}
