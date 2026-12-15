// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {CardTable} from "../../src/CardTable.sol";
import {G1, PointS} from "../../src/core/G1.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {D0} from "../../src/core/Types.sol";
import {Point} from "../../src/interfaces/ITrustPokerTypes.sol";
import {TestG1} from "../utils/TestG1.sol";

/// @notice Card lookup (docs/ARCHITECTURE.md A5): every k·G (computed with the G1MSM precompile,
///         independently of the generator script's BigInt arithmetic) maps to k, nothing else does.
contract CardTableTest is Test {
    CardTable internal table;

    function setUp() public {
        table = new CardTable();
    }

    function test_everyCardPoint() public view {
        for (uint256 k = 1; k <= 52; ++k) {
            assertEq(table.idOf(TestG1.mulG(k)), k, "card id");
        }
    }

    /// Non-card points map to 0: identity, 53·G, −M_k, M_k with a changed word, a non-subgroup point.
    function test_nonCardPointsAreZero() public view {
        assertEq(table.idOf(TestG1.O()), 0, "identity");
        assertEq(table.idOf(TestG1.mulG(53)), 0, "53*G");
        assertEq(table.idOf(TestG1.mulG(R - 1)), 0, "-G");
        for (uint256 k = 1; k <= 52; k += 7) {
            Point memory m = TestG1.mulG(k);
            assertEq(table.idOf(TestG1.neg(m)), 0, "-M_k");
            Point memory t = m;
            t.xHi ^= 1;
            assertEq(table.idOf(t), 0, "xHi changed");
            t = TestG1.mulG(k);
            t.yLo ^= 1;
            assertEq(table.idOf(t), 0, "yLo changed");
        }
    }

    uint256 internal constant R = G1.R;

    function testFuzz_randomPointsAreZero(uint256 k) public view {
        k = bound(k, 53, R - 53);
        assertEq(table.idOf(TestG1.mulG(k)), 0);
    }

    /// No storage, no setter: the runtime code is the only state and has no SSTORE.
    function test_noStorageWrites() public view {
        bytes memory code = address(table).code;
        // The CBOR metadata at the end (its length in the last two bytes) is data, not code: its
        // hash bytes change with every source edit and may contain 0x55.
        uint256 end =
            code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        for (uint256 i; i < end; ++i) {
            uint8 op = uint8(code[i]);
            if (op >= 0x60 && op <= 0x7f) {
                i += op - 0x5f; // skip PUSH data
                continue;
            }
            assertTrue(op != 0x55, "SSTORE in CardTable");
        }
    }
}

/// @notice `G1` helpers (docs/ARCHITECTURE.md A8, A11, section 5.5).
contract G1Test is Test {
    PointS internal slot;

    function test_generatorAndOrder() public view {
        assertTrue(TestG1.eq(TestG1.mulG(1), G1.generator()), "G");
        assertTrue(G1.isZero(TestG1.mulG(G1.R)), "r*G = O");
    }

    function test_addNegSub() public view {
        Point memory a = TestG1.mulG(11);
        Point memory b = TestG1.mulG(31);
        assertTrue(TestG1.eq(G1.add(a, b), TestG1.mulG(42)), "add");
        assertTrue(G1.isZero(G1.add(a, G1.neg(a))), "a - a");
        assertTrue(TestG1.eq(G1.sub(b, a), TestG1.mulG(20)), "sub");
        assertTrue(TestG1.eq(G1.neg(a), TestG1.mulG(G1.R - 11)), "neg");
        assertTrue(G1.isZero(G1.neg(TestG1.O())), "-O");
        assertTrue(TestG1.eq(G1.add(a, TestG1.O()), a), "a + O");
    }

    function testFuzz_negMatchesMul(uint256 k) public view {
        k = bound(k, 1, G1.R - 1);
        assertTrue(TestG1.eq(G1.neg(TestG1.mulG(k)), TestG1.mulG(G1.R - k)));
    }

    function test_storeLoad() public {
        Point memory a = TestG1.mulG(123456789);
        G1.store(slot, a);
        assertTrue(TestG1.eq(G1.load(slot), a), "round trip");
        G1.store(slot, TestG1.O());
        assertTrue(G1.isZero(G1.load(slot)), "identity round trip");
    }

    /// D0 = DeckHash(deck_0) (protocol section 1), also reproduced by client/core.
    function test_D0() public view {
        Point[104] memory deck;
        for (uint256 k = 1; k <= 52; ++k) {
            deck[2 * k - 1] = TestG1.mulG(k);
        }
        assertEq(keccak256(abi.encode(deck)), D0);
    }
}

contract CtxProbe {
    function hand(uint256 tableId, uint64 handId, uint8 seat, address owner) external view returns (bytes32) {
        return Ctx.compute(Ctx.DOMAIN_HAND, tableId, handId, seat, owner);
    }
}

/// @notice Proof-context encoding (docs/ARCHITECTURE.md section 5.2).
contract CtxTest is Test {
    /// Values computed independently with `cast keccak`.
    function test_domains() public pure {
        assertEq(Ctx.DOMAIN_HAND, 0x1f1415f1710db43e7384157268bfecc1fcb896371be6fe9e5a40f95f53c25710);
        assertEq(Ctx.DOMAIN_SHUFFLE, 0x4b48acde6fe277603f5dc9272f976fb5bb9ca34e797fe53adb131deaa7f5b91e);
    }

    /// Vector computed independently with `cast abi-encode` / `cast keccak`:
    /// keccak256(abi.encode(DOMAIN_HAND, 31337, 0x…0C0DE5, 7, 3, 2, 0x…beef)).
    function test_vector() public {
        vm.chainId(31337);
        address core = address(0xC0DE5);
        vm.etch(core, address(new CtxProbe()).code);
        assertEq(
            CtxProbe(core).hand(7, 3, 2, address(0xbeef)),
            0xf3222ce722b14f4d46485b2166ec9136a473be0eb68c63eee5555235838ec5b4
        );
    }

    function test_everyFieldBinds() public {
        CtxProbe probe = new CtxProbe();
        bytes32 base = probe.hand(1, 1, 0, address(1));
        assertTrue(probe.hand(2, 1, 0, address(1)) != base, "tableId");
        assertTrue(probe.hand(1, 2, 0, address(1)) != base, "handId");
        assertTrue(probe.hand(1, 1, 1, address(1)) != base, "seat");
        assertTrue(probe.hand(1, 1, 0, address(2)) != base, "owner");
        vm.chainId(5);
        assertTrue(probe.hand(1, 1, 0, address(1)) != base, "chain id");
        CtxProbe other = new CtxProbe();
        vm.chainId(31337);
        assertTrue(other.hand(1, 1, 0, address(1)) != probe.hand(1, 1, 0, address(1)), "core address");
    }
}
