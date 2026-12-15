// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title HandRank — strength of the best five-card Hold'em hand among seven cards
/// @notice Card ids follow docs/PROTOCOL.md §1 shifted to zero: card `k` has id `c = k - 1`,
///         suit `c / 13`, rank index `c % 13` (0 = deuce … 12 = ace).
///
///         `score` is a total order on hands: a higher score is a stronger hand, and two hands
///         tie exactly when their scores are equal.
///
/// @dev Score layout (30 bits):
///        bits 26..29  category (constants below)
///        bits 13..25  `major`: rank mask of the cards that define the category
///        bits  0..12  `minor`: rank mask of the side cards that still matter
///
///      | Category       | major                        | minor                  |
///      |----------------|------------------------------|------------------------|
///      | straight flush | top card of the straight     | —                      |
///      | quads          | quad rank                    | best other rank        |
///      | full house     | trips rank                   | best other pair rank   |
///      | flush          | five best ranks of the suit  | —                      |
///      | straight       | top card (wheel: the five)   | —                      |
///      | trips          | trips rank                   | two best other ranks   |
///      | two pair       | two best pair ranks          | best other rank        |
///      | pair           | pair rank                    | three best other ranks |
///      | high card      | five best ranks              | —                      |
///
///      Inside one category `major` and `minor` always have the same number of set bits. For
///      two sets of the same size, comparing their bitmasks as integers is the same as
///      comparing their ranks from the highest down, so integer comparison of scores ranks
///      hands. Rank multiplicities are tracked with four "seen at least k times" masks, which
///      makes the evaluation branch-light and independent of card order.
///
///      Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///      - require-revert-in-loop: the reverts reject invalid input; nothing partial is kept.
///      - divide-before-multiply: `c / 13` is the intended integer suit index.
///      - unsafe-typecast: a packed score has at most 30 bits.
library HandRank {
    error InvalidCard(uint8 card);
    error DuplicateCard(uint8 card);

    uint32 internal constant HIGH_CARD = 0;
    uint32 internal constant PAIR = 1;
    uint32 internal constant TWO_PAIR = 2;
    uint32 internal constant TRIPS = 3;
    uint32 internal constant STRAIGHT = 4;
    uint32 internal constant FLUSH = 5;
    uint32 internal constant FULL_HOUSE = 6;
    uint32 internal constant QUADS = 7;
    uint32 internal constant STRAIGHT_FLUSH = 8;

    uint256 private constant RANKS = 0x1fff;

    /// @notice Score of the best five-card hand among `cards` (seven distinct ids < 52).
    function score(uint8[7] memory cards) internal pure returns (uint32) {
        // atLeast[k-1]: ranks held at least k times. suits: four 16-bit rank masks.
        uint256 at1 = 0;
        uint256 at2 = 0;
        uint256 at3 = 0;
        uint256 at4 = 0;
        uint256 suits = 0;
        for (uint256 i; i < 7; ++i) {
            uint8 c = cards[i];
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (c > 51) revert InvalidCard(c);
            uint256 bit = 1 << (c % 13);
            // forge-lint: disable-next-line(divide-before-multiply)
            uint256 suitBit = bit << (16 * (c / 13));
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (suits & suitBit != 0) revert DuplicateCard(c);
            suits |= suitBit;
            at4 |= at3 & bit;
            at3 |= at2 & bit;
            at2 |= at1 & bit;
            at1 |= bit;
        }

        // Seven cards hold at most one suit with five or more cards.
        uint256 flush = 0;
        for (uint256 s; s < 4; ++s) {
            uint256 m = (suits >> (16 * s)) & RANKS;
            if (_count(m) >= 5) {
                uint256 sf = _straightTop(m);
                if (sf != 0) return _pack(STRAIGHT_FLUSH, sf, 0);
                flush = _top(m, 5);
                break;
            }
        }

        // Seven cards hold at most one quad rank.
        if (at4 != 0) return _pack(QUADS, at4, _top(at1 & ~at4, 1));

        uint256 trips = _top(at3, 1);
        if (trips != 0) {
            // Any other rank held twice or more completes the house (a second trips included).
            uint256 pair = _top(at2 & ~trips, 1);
            if (pair != 0) return _pack(FULL_HOUSE, trips, pair);
        }
        if (flush != 0) return _pack(FLUSH, flush, 0);

        uint256 straight = _straightTop(at1);
        if (straight != 0) return _pack(STRAIGHT, straight, 0);

        if (trips != 0) return _pack(TRIPS, trips, _top(at1 & ~trips, 2));
        if (at2 != 0) {
            uint256 pairs = _top(at2, 2);
            if (_count(pairs) == 2) return _pack(TWO_PAIR, pairs, _top(at1 & ~pairs, 1));
            return _pack(PAIR, pairs, _top(at1 & ~pairs, 3));
        }
        return _pack(HIGH_CARD, _top(at1, 5), 0);
    }

    function _pack(uint32 cat, uint256 major, uint256 minor) private pure returns (uint32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32((uint256(cat) << 26) | (major << 13) | minor);
    }

    /// @dev Bit of the top card of the highest five-rank run in `m`, or 0. The ace also counts
    ///      below the deuce: the mask is shifted up one place and the ace copied into bit 0.
    function _straightTop(uint256 m) private pure returns (uint256) {
        uint256 e = (m << 1) | ((m >> 12) & 1);
        uint256 run = e & (e >> 1) & (e >> 2) & (e >> 3) & (e >> 4);
        if (run == 0) return 0;
        // Run starting at extended bit t covers ranks t-1 .. t+3; its top card is rank t+3.
        return 1 << (_highestBit(run) + 3);
    }

    /// @dev The `n` highest set bits of the 13-bit mask `m`.
    function _top(uint256 m, uint256 n) private pure returns (uint256 out) {
        for (uint256 r = 13; r > 0 && n > 0;) {
            unchecked {
                --r;
            }
            uint256 bit = 1 << r;
            if (m & bit != 0) {
                out |= bit;
                unchecked {
                    --n;
                }
            }
        }
    }

    function _count(uint256 m) private pure returns (uint256 n) {
        while (m != 0) {
            m &= m - 1;
            unchecked {
                ++n;
            }
        }
    }

    function _highestBit(uint256 m) private pure returns (uint256 r) {
        while (m > 1) {
            m >>= 1;
            unchecked {
                ++r;
            }
        }
    }
}
