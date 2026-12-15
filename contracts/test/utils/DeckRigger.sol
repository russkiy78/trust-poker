// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point} from "../../src/interfaces/ITrustPokerTypes.sol";
import {TestG1} from "./TestG1.sol";

/// @notice TEST ONLY. Builds a final deck (`deck_N`, `Point[104]`) that encrypts a chosen plaintext
///         at every used deck index under the joint key `J`, with known randomness:
///         `c1 = r*G`, `c2 = M + r*J`. With the accepting shuffle verifier this lets scenarios use
///         plaintexts no real shuffle can produce (a point that is not a card, D17; the invariant
///         fuzzer). Real-proof scenarios fix the card order with `TableHarness._shuffle` instead.
///
///         Layout (docs/PROTOCOL.md sections 1, 6.3): card `i` at `2i` (c1), `2i+1` (c2); deck
///         index `i` and `i + n` are the hole cards of roster index `i`; `2n+1..2n+3` flop,
///         `2n+5` turn, `2n+7` river; burn and unused slots hold `(O, O)`.
library DeckRigger {
    /// @param holes Plaintext of deck indices 0 .. 2n-1.
    /// @param board Plaintexts of flop 1..3, turn, river.
    function build(Point memory J, uint256 n, Point[] memory holes, Point[5] memory board, uint256 salt)
        internal
        view
        returns (Point[104] memory deck)
    {
        require(holes.length == 2 * n, "DeckRigger: holes");
        for (uint256 i; i < 2 * n; ++i) {
            _encrypt(deck, J, i, holes[i], salt);
        }
        uint256[5] memory idx = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
        for (uint256 k; k < 5; ++k) {
            _encrypt(deck, J, idx[k], board[k], salt);
        }
    }

    /// @notice A new deck (docs/PROTOCOL.md section 9.2) whose first cards encrypt `tops` in order;
    ///         the rest hold `(O, O)`.
    function buildTop(Point memory J, Point[] memory tops, uint256 salt)
        internal
        view
        returns (Point[104] memory deck)
    {
        for (uint256 i; i < tops.length; ++i) {
            _encrypt(deck, J, i, tops[i], salt);
        }
    }

    /// @notice Card ids (1..52) as plaintext points `k*G`.
    function buildCards(
        Point memory J,
        uint256 n,
        uint8[] memory holeIds,
        uint8[5] memory boardIds,
        uint256 salt
    ) internal view returns (Point[104] memory) {
        Point[] memory holes = new Point[](holeIds.length);
        for (uint256 i; i < holeIds.length; ++i) {
            holes[i] = TestG1.mulG(holeIds[i]);
        }
        Point[5] memory board;
        for (uint256 k; k < 5; ++k) {
            board[k] = TestG1.mulG(boardIds[k]);
        }
        return build(J, n, holes, board, salt);
    }

    function _encrypt(Point[104] memory deck, Point memory J, uint256 i, Point memory m, uint256 salt)
        private
        view
    {
        uint256 r = TestG1.scalar(abi.encode("DeckRigger.r", salt, i));
        deck[2 * i] = TestG1.mulG(r);
        deck[2 * i + 1] = TestG1.add(m, TestG1.mul(J, r));
    }
}
