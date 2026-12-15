// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @notice Decoder of the records of `openTables` (docs/PROTOCOL.md section 4.6) for tests.
library LobbyRecords {
    struct Record {
        uint256 tableId;
        uint64 handId;
        uint8 state;
        uint8 street;
        uint8 maxMediumBots;
        uint8 maxStrongBots;
        uint8 flags;
        uint16 occupied;
        uint16 sittingOut;
        address[] owners;
    }

    uint256 internal constant HEAD = 25;

    function _uint(bytes memory b, uint256 at, uint256 len) private pure returns (uint256 v) {
        for (uint256 i; i < len; ++i) {
            v = (v << 8) | uint8(b[at + i]);
        }
    }

    function _bits(uint256 x) private pure returns (uint256 n) {
        for (; x != 0; x &= x - 1) ++n;
    }

    /// @notice Every record of `entries`; reverts if the bytes do not split into whole records.
    function decode(bytes memory entries) internal pure returns (Record[] memory out) {
        uint256 count;
        for (uint256 pos; pos < entries.length; ++count) {
            require(entries.length - pos >= HEAD, "short record");
            pos += HEAD + 20 * _bits(_uint(entries, pos + 21, 2));
        }
        out = new Record[](count);
        uint256 p;
        for (uint256 r; r < count; ++r) {
            Record memory x = out[r];
            x.tableId = _uint(entries, p, 8);
            x.handId = uint64(_uint(entries, p + 8, 8));
            x.state = uint8(_uint(entries, p + 16, 1));
            x.street = uint8(_uint(entries, p + 17, 1));
            x.maxMediumBots = uint8(_uint(entries, p + 18, 1));
            x.maxStrongBots = uint8(_uint(entries, p + 19, 1));
            x.flags = uint8(_uint(entries, p + 20, 1));
            x.occupied = uint16(_uint(entries, p + 21, 2));
            x.sittingOut = uint16(_uint(entries, p + 23, 2));
            p += HEAD;
            uint256 k = _bits(x.occupied);
            x.owners = new address[](k);
            for (uint256 j; j < k; ++j) {
                x.owners[j] = address(uint160(_uint(entries, p, 20)));
                p += 20;
            }
        }
        require(p == entries.length, "trailing bytes");
    }
}
