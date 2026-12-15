// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @notice The tables with at least one seat taken (docs/PROTOCOL.md section 4.6).
/// @dev `position[tableId]` is the table's index in `ids` plus one, 0 when it is not open.
/// @custom:storage-location erc7201:trustpoker.openTables
struct OpenTableSet {
    uint256[] ids;
    mapping(uint256 tableId => uint256) position;
}

/// @title The set of open tables (docs/ARCHITECTURE.md section 4).
/// @notice Internal library: its code is compiled into the libraries that call it (`SeatsLib`
///         adds, `HandOps.vacateSeat` removes, `ViewLib` reads), and every one of them runs in the
///         core's storage context, so the set lives at one ERC-7201 slot of the core instead of in
///         a parameter threaded through every path that can vacate a seat.
library OpenTables {
    /// @dev keccak256(abi.encode(uint256(keccak256("trustpoker.openTables")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SLOT = 0x891d3b48e3620f39558f3607c1d253f272f6c52f657489fd66694f8ff85c1b00;

    function set() internal pure returns (OpenTableSet storage s) {
        bytes32 slot = SLOT;
        assembly ("memory-safe") {
            s.slot := slot
        }
    }

    /// @notice The table's first seat was taken.
    function add(uint256 tableId) internal {
        OpenTableSet storage s = set();
        s.ids.push(tableId);
        s.position[tableId] = s.ids.length;
    }

    /// @notice The table's last seat was vacated: the last entry moves into its place.
    function remove(uint256 tableId) internal {
        OpenTableSet storage s = set();
        uint256 pos = s.position[tableId];
        uint256 last = s.ids.length;
        if (pos != last) {
            uint256 moved = s.ids[last - 1];
            s.ids[pos - 1] = moved;
            s.position[moved] = pos;
        }
        s.ids.pop();
        delete s.position[tableId];
    }
}
