// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {ISigmaVerifier} from "../interfaces/ISigmaVerifier.sol";
import {IShuffleVerifier} from "../interfaces/IShuffleVerifier.sol";
import {Point, KeyProof, KeyEscrow, HandKeys} from "../interfaces/ITrustPokerTypes.sol";
import {Deps} from "./Types.sol";
import {G1, PointS} from "./G1.sol";
import {Escrow} from "./Escrow.sol";

/// @title Keys, escrows and shuffle rounds (docs/PROTOCOL.md sections 6.1, 6.2, 6.13), shared by a
///        hand's own key generation and shuffle and the preparation of the next hand (`PrepLib`),
///        a new deck (`RedealLib`) and seat keys (`SeatsLib`).
/// @notice Internal library. Every point taken from calldata is validated by the verifier call
///         that receives it (a `G1MSM`, protocol §2.7) before it is stored or added.
library KeyOps {
    /// @notice A participant's keys for a hand of `n` players (§6.1, §6.10). The hand key `pk ≠ O`
    ///         with a key proof (§2.2) for `ctxHand`. Strict: `bpk = O` and an empty escrow.
    ///         Resilient: the board key `bpk ≠ O`, different from `pk`, with a key proof for
    ///         `ctxBoard` (the `escrow` domain), its escrow (§6.13) with `A` of `n − 2` entries, `ct`
    ///         of `n − 1`, every `ct < r`, and the commitments validated in the board key's proof
    ///         check. Returns the escrow hash (0 for strict).
    function verifyKeys(
        Deps memory deps,
        bytes32 ctxHand,
        bytes32 ctxBoard,
        HandKeys calldata k,
        uint256 n,
        bool resilient
    ) internal view returns (bytes32 escrowHash) {
        verifyPlainKey(deps, ctxHand, k.pk, k.pkProof, new Point[](0));
        KeyEscrow calldata e = k.escrow;
        if (!resilient) {
            if (!G1.isZeroCd(k.bpk) || e.A.length != 0 || e.ct.length != 0) {
                revert ITrustPoker.InvalidEscrow();
            }
            return 0;
        }
        if (e.A.length != n - 2 || e.ct.length != n - 1) revert ITrustPoker.InvalidEscrow();
        for (uint256 j; j < n - 1; ++j) {
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (e.ct[j] >= G1.R) revert ITrustPoker.InvalidEscrow();
        }
        verifyPlainKey(deps, ctxBoard, k.bpk, k.bpkProof, e.A);
        if (_equalCd(k.pk, k.bpk)) revert ITrustPoker.DuplicateKey();
        escrowHash = Escrow.hash(k.bpk, e);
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

    /// @notice The new keys `k.pk` and (in a resilient hand) `k.bpk` differ from every key of either
    ///         kind already submitted (`keys` bitmask over `pk` and `bpk`), §6.1.
    function checkUnique(
        PointS[9] storage pk,
        PointS[9] storage bpk,
        uint16 keys,
        uint256 n,
        HandKeys calldata k,
        bool resilient
    ) internal view {
        for (uint256 j; j < n; ++j) {
            if ((uint256(keys) >> j) & 1 == 0) continue;
            _differs(pk[j], k.pk);
            if (!resilient) continue;
            _differs(pk[j], k.bpk);
            _differs(bpk[j], k.pk);
            _differs(bpk[j], k.bpk);
        }
    }

    function _differs(PointS storage q, Point calldata p) private view {
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (q.hi == ((p.xHi << 128) | p.yHi) && q.xLo == p.xLo && q.yLo == p.yLo) {
            revert ITrustPoker.DuplicateKey();
        }
    }

    function _equalCd(Point calldata a, Point calldata b) private pure returns (bool) {
        return a.xHi == b.xHi && a.xLo == b.xLo && a.yHi == b.yHi && a.yLo == b.yLo;
    }

    /// @notice After the last key of `n` players: `J = Σ Q_i` (§6.1) over the stored keys (validated
    ///         when stored); `J ≠ O`, and in a resilient hand `Σ bpk_i ≠ O` (inv. 8).
    function jointKey(PointS[9] storage pk, PointS[9] storage bpk, uint256 n, bool resilient)
        internal
        view
        returns (Point memory J)
    {
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 everyone = uint16((1 << n) - 1);
        J = keySum(pk, everyone);
        if (resilient) {
            Point memory B = keySum(bpk, everyone);
            if (G1.isZero(B)) revert ITrustPoker.IdentityJointKey();
            J = G1.add(J, B);
        }
        if (G1.isZero(J)) revert ITrustPoker.IdentityJointKey();
    }

    /// @notice `Σ Q_i` over the roster bits of `mask` (§9.1); may be `O`.
    function fullKeySum(PointS[9] storage pk, PointS[9] storage bpk, uint16 mask, bool resilient)
        internal
        view
        returns (Point memory J)
    {
        J = keySum(pk, mask);
        if (resilient) J = G1.add(J, keySum(bpk, mask));
    }

    /// @notice The full key `Q_i = pk_i + bpk_i` of a resilient hand, `pk_i` of a strict one (§1).
    function fullKey(PointS storage pk, PointS storage bpk, bool resilient)
        internal
        view
        returns (Point memory)
    {
        if (!resilient) return G1.load(pk);
        return G1.add(G1.load(pk), G1.load(bpk));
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
