// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {NameRegistry} from "../../src/NameRegistry.sol";

contract NameRegistryTest is Test {
    NameRegistry internal reg;
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);

    function setUp() public {
        reg = new NameRegistry();
    }

    function test_setAndRead() public {
        vm.expectEmit(true, true, false, true);
        emit NameRegistry.NameSet(alice, keccak256("alice_1"), "alice_1");
        vm.prank(alice);
        reg.setName("alice_1");
        assertEq(reg.nameOf(alice), "alice_1");
        assertEq(reg.ownerOf("alice_1"), alice);
        assertEq(reg.holderOf(keccak256("alice_1")), alice);
        address[] memory who = new address[](2);
        who[0] = alice;
        who[1] = bob;
        string[] memory n = reg.namesOf(who);
        assertEq(n[0], "alice_1");
        assertEq(n[1], "");
    }

    function test_uniqueAcrossOwners() public {
        vm.prank(alice);
        reg.setName("shark");
        vm.prank(bob);
        vm.expectRevert(NameRegistry.NameTaken.selector);
        reg.setName("shark");
        assertFalse(reg.isAvailable("shark", bob));
        assertTrue(reg.isAvailable("shark", alice));
    }

    function test_renameReleasesOldName() public {
        vm.startPrank(alice);
        reg.setName("first");
        vm.expectEmit(true, true, false, true);
        emit NameRegistry.NameCleared(alice, keccak256("first"), "first");
        reg.setName("second");
        vm.stopPrank();
        assertEq(reg.nameOf(alice), "second");
        assertEq(reg.ownerOf("first"), address(0));
        vm.prank(bob);
        reg.setName("first");
        assertEq(reg.ownerOf("first"), bob);
    }

    function test_settingOwnNameAgainIsNoOp() public {
        vm.startPrank(alice);
        reg.setName("same");
        vm.recordLogs();
        reg.setName("same");
        assertEq(vm.getRecordedLogs().length, 0);
        vm.stopPrank();
        assertEq(reg.nameOf(alice), "same");
    }

    function test_clearName() public {
        vm.startPrank(alice);
        reg.setName("gone");
        reg.clearName();
        reg.clearName(); // no-op
        vm.stopPrank();
        assertEq(reg.nameOf(alice), "");
        assertEq(reg.ownerOf("gone"), address(0));
    }

    function test_syntax() public view {
        string[8] memory ok =
            ["abc", "a1_b2", "poker_king_2026", "z99", "abcdefghijklmnop", "a_b_c", "q0", "x_1"];
        bool[8] memory want = [true, true, true, true, true, true, false, true];
        for (uint256 i; i < ok.length; ++i) {
            assertEq(reg.isValid(ok[i]), want[i], ok[i]);
        }
        string[11] memory bad = [
            "ab", // too short
            "abcdefghijklmnopq", // 17
            "Alice", // upper case
            "1abc", // digit first
            "_abc", // underscore first
            "abc_", // trailing underscore
            "a__b", // double underscore
            "ab c", // space
            unicode"аbc", // Cyrillic a
            "ab-c", // hyphen
            "" // empty
        ];
        for (uint256 i; i < bad.length; ++i) {
            assertFalse(reg.isValid(bad[i]), bad[i]);
        }
    }

    function test_invalidAndReservedRevert() public {
        vm.startPrank(alice);
        vm.expectRevert(NameRegistry.InvalidName.selector);
        reg.setName("No");
        vm.expectRevert(NameRegistry.ReservedName.selector);
        reg.setName("trustpoker");
        vm.expectRevert(NameRegistry.ReservedName.selector);
        reg.setName("admin1");
        vm.expectRevert(NameRegistry.ReservedName.selector);
        reg.setName("dealer");
        vm.expectRevert(NameRegistry.ReservedName.selector);
        reg.setName("support_team");
        vm.stopPrank();
        assertTrue(reg.isReserved("staff"));
        assertFalse(reg.isReserved("trus"));
        assertFalse(reg.isReserved("my_admin"));
        assertFalse(reg.isAvailable("official", alice));
    }

    /// Fuzz: any accepted name round-trips, is unique, and frees on rename.
    function testFuzz_uniqueness(bytes16 seedA, bytes16 seedB) public {
        string memory a = _name(seedA);
        string memory b = _name(seedB);
        vm.prank(alice);
        reg.setName(a);
        vm.prank(bob);
        if (keccak256(bytes(a)) == keccak256(bytes(b))) {
            vm.expectRevert(NameRegistry.NameTaken.selector);
            reg.setName(b);
        } else {
            reg.setName(b);
            assertEq(reg.ownerOf(b), bob);
        }
        assertEq(reg.ownerOf(a), alice);
    }

    /// A valid, non-reserved name of 3..16 characters derived from a seed.
    function _name(bytes16 seed) internal pure returns (string memory) {
        uint256 len = 3 + uint8(seed[0]) % 14;
        bytes memory out = new bytes(len);
        out[0] = bytes1(uint8(0x75) + uint8(seed[1]) % 6); // 'u'..'z': no reserved prefix starts there
        for (uint256 i = 1; i < len; ++i) {
            out[i] = bytes1(uint8(0x61) + uint8(seed[i]) % 26);
        }
        return string(out);
    }
}
