// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {HandRank} from "../../src/lib/HandRank.sol";

/// @notice Reference evaluator for tests: the best of the 21 five-card subsets, each ranked by
///         sorting and grouping. Deliberately a different algorithm from HandRank.
library BruteForce {
    function best(uint8[7] memory c) internal pure returns (uint256 top) {
        for (uint256 a; a < 7; ++a) {
            for (uint256 b = a + 1; b < 7; ++b) {
                // Drop cards a and b.
                uint8[5] memory h;
                uint256 k;
                for (uint256 i; i < 7; ++i) {
                    if (i != a && i != b) h[k++] = c[i];
                }
                uint256 v = five(h);
                if (v > top) top = v;
            }
        }
    }

    /// @dev category * 16^5 + ranks ordered by (count desc, rank desc), 4 bits each, rank 2..14.
    function five(uint8[5] memory h) internal pure returns (uint256) {
        uint256[5] memory r;
        bool flush = true;
        for (uint256 i; i < 5; ++i) {
            r[i] = uint256(h[i] % 13) + 2;
            if (h[i] / 13 != h[0] / 13) flush = false;
        }
        // Sort descending.
        for (uint256 i; i < 5; ++i) {
            for (uint256 j = i + 1; j < 5; ++j) {
                if (r[j] > r[i]) (r[i], r[j]) = (r[j], r[i]);
            }
        }
        bool distinct = r[0] != r[1] && r[1] != r[2] && r[2] != r[3] && r[3] != r[4];
        uint256 straightTop;
        if (distinct && r[0] - r[4] == 4) straightTop = r[0];
        if (distinct && r[0] == 14 && r[1] == 5 && r[4] == 2) straightTop = 5;
        if (straightTop != 0) return (flush ? 8 : 4) * 16 ** 5 + straightTop * 16 ** 4;
        // Group ranks: order by count desc, then rank desc.
        uint256[5] memory cnt;
        for (uint256 i; i < 5; ++i) {
            for (uint256 j; j < 5; ++j) {
                if (r[j] == r[i]) cnt[i]++;
            }
        }
        for (uint256 i; i < 5; ++i) {
            for (uint256 j = i + 1; j < 5; ++j) {
                if (cnt[j] > cnt[i] || (cnt[j] == cnt[i] && r[j] > r[i])) {
                    (r[i], r[j]) = (r[j], r[i]);
                    (cnt[i], cnt[j]) = (cnt[j], cnt[i]);
                }
            }
        }
        uint256 cat;
        if (cnt[0] == 4) cat = 7;
        else if (cnt[0] == 3 && cnt[3] == 2) cat = 6;
        else if (flush) cat = 5;
        else if (cnt[0] == 3) cat = 3;
        else if (cnt[0] == 2 && cnt[2] == 2) cat = 2;
        else if (cnt[0] == 2) cat = 1;
        uint256 v = cat;
        for (uint256 i; i < 5; ++i) {
            v = v * 16 + r[i];
        }
        return v;
    }
}

contract HandRankTest is Test {
    // Card id from rank (2..14) and suit (0 clubs, 1 diamonds, 2 hearts, 3 spades).
    function c(uint8 rank, uint8 suit) internal pure returns (uint8) {
        return suit * 13 + rank - 2;
    }

    function hand(uint8[7] memory cards) internal pure returns (uint32) {
        return HandRank.score(cards);
    }

    /// Category of a score: its bits 26..29 (src/lib/HandRank.sol).
    function category(uint32 s) internal pure returns (uint32) {
        return s >> 26;
    }

    function _cmp(uint256 a, uint256 b) internal pure returns (int256) {
        return a > b ? int256(1) : a < b ? int256(-1) : int256(0);
    }

    // ---------------------------------------------------------------- categories

    function test_categories() public pure {
        // Royal flush in spades with junk.
        assertEq(category(hand([c(14, 3), c(13, 3), c(12, 3), c(11, 3), c(10, 3), c(2, 0), c(3, 1)])), 8);
        assertEq(category(hand([c(9, 0), c(9, 1), c(9, 2), c(9, 3), c(2, 0), c(3, 1), c(5, 2)])), 7);
        assertEq(category(hand([c(9, 0), c(9, 1), c(9, 2), c(4, 3), c(4, 0), c(3, 1), c(5, 2)])), 6);
        assertEq(category(hand([c(2, 1), c(7, 1), c(9, 1), c(11, 1), c(13, 1), c(3, 0), c(5, 2)])), 5);
        assertEq(category(hand([c(6, 0), c(7, 1), c(8, 2), c(9, 3), c(10, 0), c(2, 1), c(2, 2)])), 4);
        assertEq(category(hand([c(6, 0), c(6, 1), c(6, 2), c(9, 3), c(12, 0), c(2, 1), c(4, 2)])), 3);
        assertEq(category(hand([c(6, 0), c(6, 1), c(9, 2), c(9, 3), c(12, 0), c(2, 1), c(4, 2)])), 2);
        assertEq(category(hand([c(6, 0), c(6, 1), c(8, 2), c(9, 3), c(12, 0), c(2, 1), c(4, 2)])), 1);
        assertEq(category(hand([c(6, 0), c(7, 1), c(8, 2), c(11, 3), c(12, 0), c(2, 1), c(4, 2)])), 0);
    }

    // ---------------------------------------------------------------- edge cases

    function test_wheelIsLowestStraight() public pure {
        uint32 wheel = hand([c(14, 0), c(2, 1), c(3, 2), c(4, 3), c(5, 0), c(9, 1), c(12, 2)]);
        uint32 six = hand([c(6, 0), c(2, 1), c(3, 2), c(4, 3), c(5, 0), c(9, 1), c(12, 2)]);
        assertEq(category(wheel), HandRank.STRAIGHT);
        assertGt(six, wheel);
        // A wheel beats trips.
        uint32 trips = hand([c(14, 0), c(14, 1), c(14, 2), c(4, 3), c(5, 0), c(9, 1), c(12, 2)]);
        assertGt(wheel, trips);
    }

    function test_steelWheelAndSixHighStraightFlush() public pure {
        uint32 steel = hand([c(14, 2), c(2, 2), c(3, 2), c(4, 2), c(5, 2), c(9, 1), c(12, 0)]);
        uint32 six = hand([c(6, 2), c(2, 2), c(3, 2), c(4, 2), c(5, 2), c(9, 1), c(12, 0)]);
        assertEq(category(steel), HandRank.STRAIGHT_FLUSH);
        assertGt(six, steel);
    }

    function test_noWraparoundStraight() public pure {
        // Q K A 2 3 is not a straight.
        uint32 s = hand([c(12, 0), c(13, 1), c(14, 2), c(2, 3), c(3, 0), c(8, 1), c(7, 2)]);
        assertEq(category(s), HandRank.HIGH_CARD);
    }

    function test_sixAndSevenCardStraightsUseTheTop() public pure {
        uint32 seven = hand([c(4, 0), c(5, 1), c(6, 2), c(7, 3), c(8, 0), c(9, 1), c(10, 2)]);
        uint32 ten = hand([c(6, 0), c(7, 1), c(8, 2), c(9, 3), c(10, 0), c(2, 1), c(2, 2)]);
        assertEq(seven, ten, "both are ten-high straights");
    }

    function test_twoTripsMakeAFullHouseWithTheHigherTrips() public pure {
        uint32 h = hand([c(9, 0), c(9, 1), c(9, 2), c(4, 3), c(4, 0), c(4, 1), c(14, 2)]);
        uint32 h2 = hand([c(9, 0), c(9, 1), c(9, 2), c(4, 3), c(4, 0), c(13, 1), c(14, 2)]);
        assertEq(category(h), HandRank.FULL_HOUSE);
        assertEq(h, h2, "nines full of fours either way");
    }

    function test_tripsPlusTwoPairsUsesTheHigherPair() public pure {
        uint32 h = hand([c(5, 0), c(5, 1), c(5, 2), c(9, 3), c(9, 0), c(12, 1), c(12, 2)]);
        uint32 ref = hand([c(5, 0), c(5, 1), c(5, 2), c(12, 1), c(12, 2), c(2, 0), c(3, 0)]);
        assertEq(h, ref, "fives full of queens");
    }

    function test_threePairsKickerMayComeFromTheThirdPair() public pure {
        // KK QQ 99 + 4: best is KKQQ with a 9 kicker.
        uint32 h = hand([c(13, 0), c(13, 1), c(12, 2), c(12, 3), c(9, 0), c(9, 1), c(4, 2)]);
        uint32 ref = hand([c(13, 0), c(13, 1), c(12, 2), c(12, 3), c(9, 0), c(3, 1), c(4, 2)]);
        assertEq(h, ref);
        uint32 lower = hand([c(13, 0), c(13, 1), c(12, 2), c(12, 3), c(8, 0), c(3, 1), c(4, 2)]);
        assertGt(h, lower);
    }

    function test_quadsKickerIsBestOtherRank() public pure {
        // Quads with trips on board: kicker is the trips rank if it is the highest other rank.
        uint32 a = hand([c(7, 0), c(7, 1), c(7, 2), c(7, 3), c(13, 0), c(13, 1), c(13, 2)]);
        uint32 b = hand([c(7, 0), c(7, 1), c(7, 2), c(7, 3), c(13, 0), c(2, 1), c(3, 2)]);
        assertEq(a, b);
        uint32 lower = hand([c(7, 0), c(7, 1), c(7, 2), c(7, 3), c(12, 0), c(2, 1), c(3, 2)]);
        assertGt(a, lower);
    }

    function test_flushUsesFiveBestOfSixOrSeven() public pure {
        uint32 seven = hand([c(2, 1), c(4, 1), c(7, 1), c(9, 1), c(11, 1), c(13, 1), c(14, 1)]);
        uint32 five = hand([c(7, 1), c(9, 1), c(11, 1), c(13, 1), c(14, 1), c(2, 0), c(4, 0)]);
        assertEq(seven, five);
    }

    function test_flushBeatsStraightAndFullHouseBeatsFlush() public pure {
        uint32 flush = hand([c(2, 1), c(4, 1), c(7, 1), c(9, 1), c(11, 1), c(10, 0), c(8, 2)]);
        uint32 straight = hand([c(7, 0), c(8, 1), c(9, 2), c(10, 3), c(11, 0), c(2, 1), c(3, 2)]);
        uint32 house = hand([c(2, 0), c(2, 1), c(2, 2), c(3, 3), c(3, 0), c(9, 1), c(11, 2)]);
        assertGt(flush, straight);
        assertGt(house, flush);
    }

    function test_straightFlushPreferredOverHigherPlainFlush() public pure {
        // Hearts 5..9 plus hearts K: straight flush, not the K-high flush.
        uint32 h = hand([c(5, 2), c(6, 2), c(7, 2), c(8, 2), c(9, 2), c(13, 2), c(14, 0)]);
        assertEq(category(h), HandRank.STRAIGHT_FLUSH);
    }

    function test_kickersDecide() public pure {
        uint32 a = hand([c(14, 0), c(14, 1), c(13, 2), c(9, 3), c(7, 0), c(4, 1), c(2, 2)]);
        uint32 b = hand([c(14, 0), c(14, 1), c(13, 2), c(9, 3), c(6, 0), c(4, 1), c(2, 2)]);
        assertGt(a, b, "third kicker 7 > 6");
        uint32 x = hand([c(14, 0), c(14, 1), c(13, 2), c(9, 3), c(7, 0), c(5, 1), c(2, 2)]);
        assertEq(a, x, "sixth and seventh cards do not play");
    }

    function test_revertsOnInvalidOrDuplicateCard() public {
        Wrapper w = new Wrapper();
        vm.expectRevert(abi.encodeWithSelector(HandRank.InvalidCard.selector, uint8(52)));
        w.score([uint8(52), 1, 2, 3, 4, 5, 6]);
        vm.expectRevert(abi.encodeWithSelector(HandRank.DuplicateCard.selector, uint8(3)));
        w.score([uint8(3), 1, 2, 3, 4, 5, 6]);
    }

    // ---------------------------------------------------------------- reference comparisons

    /// Hold'em situations: shared board, two private pairs. HandRank must order the two hands
    /// exactly as the brute-force reference does, and order-independence must hold.
    function testFuzz_matchesBruteForce(uint256 seed) public pure {
        uint8[9] memory d = _deal(seed);
        uint8[7] memory a = [d[0], d[1], d[2], d[3], d[4], d[5], d[6]];
        uint8[7] memory b = [d[0], d[1], d[2], d[3], d[4], d[7], d[8]];
        assertEq(_cmp(hand(a), hand(b)), _cmp(BruteForce.best(a), BruteForce.best(b)));
        uint8[7] memory a2 = [d[6], d[4], d[0], d[5], d[2], d[1], d[3]];
        assertEq(hand(a), hand(a2));
        assertEq(category(hand(a)), BruteForce.best(a) >> 20);
    }

    /// Biased deals: few ranks, so pairs/trips/quads/full houses are frequent.
    function testFuzz_matchesBruteForceFewRanks(uint256 seed) public pure {
        uint8[9] memory d = _dealFewRanks(seed);
        uint8[7] memory a = [d[0], d[1], d[2], d[3], d[4], d[5], d[6]];
        uint8[7] memory b = [d[0], d[1], d[2], d[3], d[4], d[7], d[8]];
        assertEq(_cmp(hand(a), hand(b)), _cmp(BruteForce.best(a), BruteForce.best(b)));
        assertEq(category(hand(a)), BruteForce.best(a) >> 20);
    }

    /// Biased deals: one suit dominates, so flushes and straight flushes are frequent.
    function testFuzz_matchesBruteForceFewSuits(uint256 seed) public pure {
        uint8[9] memory d = _dealFewSuits(seed);
        uint8[7] memory a = [d[0], d[1], d[2], d[3], d[4], d[5], d[6]];
        uint8[7] memory b = [d[0], d[1], d[2], d[3], d[4], d[7], d[8]];
        assertEq(_cmp(hand(a), hand(b)), _cmp(BruteForce.best(a), BruteForce.best(b)));
        assertEq(category(hand(a)), BruteForce.best(a) >> 20);
    }

    /// Independent oracle: situations ranked by pokersolver (test/fixtures/handrank/pokersolver.json, script/handrank-oracle).
    function test_matchesPokersolverFixture() public view {
        string memory json = vm.readFile("test/fixtures/handrank/pokersolver.json");
        uint256[] memory flat = vm.parseJsonUintArray(json, ".cards");
        int256[] memory expected = vm.parseJsonIntArray(json, ".winner");
        uint256 n = expected.length;
        assertEq(flat.length, n * 9);
        // Arrays are reused: EVM memory is never freed, and 10 000 fresh allocations run out.
        uint8[7] memory a;
        uint8[7] memory b;
        uint256 mismatches;
        uint256 first = type(uint256).max;
        for (uint256 i; i < n; ++i) {
            uint256 o = i * 9;
            for (uint256 k; k < 5; ++k) {
                a[k] = uint8(flat[o + k]);
                b[k] = uint8(flat[o + k]);
            }
            a[5] = uint8(flat[o + 5]);
            a[6] = uint8(flat[o + 6]);
            b[5] = uint8(flat[o + 7]);
            b[6] = uint8(flat[o + 8]);
            if (_cmp(hand(a), hand(b)) != expected[i]) {
                if (mismatches == 0) first = i;
                ++mismatches;
            }
        }
        assertEq(mismatches, 0, string.concat("first mismatch at situation ", vm.toString(first)));
        assertGt(n, 0);
    }

    // ---------------------------------------------------------------- dealing helpers

    function _deal(uint256 seed) internal pure returns (uint8[9] memory d) {
        uint8[52] memory deck;
        for (uint8 i; i < 52; ++i) {
            deck[i] = i;
        }
        for (uint256 i; i < 9; ++i) {
            uint256 j = i + uint256(keccak256(abi.encode(seed, i))) % (52 - i);
            (deck[i], deck[j]) = (deck[j], deck[i]);
            d[i] = deck[i];
        }
    }

    function _dealFewRanks(uint256 seed) internal pure returns (uint8[9] memory d) {
        // Ranks drawn from a 4-rank window starting at a random rank (ace-low windows included).
        uint8[16] memory pool;
        uint256 start = seed % 10; // windows 0..3 .. 9..12
        for (uint256 r; r < 4; ++r) {
            for (uint256 s; s < 4; ++s) {
                pool[r * 4 + s] = uint8(s * 13 + start + r);
            }
        }
        for (uint256 i; i < 9; ++i) {
            uint256 j = i + uint256(keccak256(abi.encode(seed, i))) % (16 - i);
            (pool[i], pool[j]) = (pool[j], pool[i]);
            d[i] = pool[i];
        }
    }

    function _dealFewSuits(uint256 seed) internal pure returns (uint8[9] memory d) {
        // All 13 cards of one suit plus 6 random others.
        uint8[19] memory pool;
        uint256 suit = seed % 4;
        for (uint256 r; r < 13; ++r) {
            pool[r] = uint8(suit * 13 + r);
        }
        uint256 k = 13;
        for (uint256 t; k < 19; ++t) {
            uint8 x = uint8(uint256(keccak256(abi.encode(seed, "x", t))) % 52);
            if (x / 13 == suit) continue;
            bool dup;
            for (uint256 q = 13; q < k; ++q) {
                if (pool[q] == x) dup = true;
            }
            if (!dup) pool[k++] = x;
        }
        for (uint256 i; i < 9; ++i) {
            uint256 j = i + uint256(keccak256(abi.encode(seed, i))) % (19 - i);
            (pool[i], pool[j]) = (pool[j], pool[i]);
            d[i] = pool[i];
        }
    }
}

contract Wrapper {
    function score(uint8[7] memory cards) external pure returns (uint32) {
        return HandRank.score(cards);
    }
}
