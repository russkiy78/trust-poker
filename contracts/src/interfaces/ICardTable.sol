// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Point} from "./ITrustPokerTypes.sol";

/// @title Constant card-point lookup (docs/PROTOCOL.md section 3, `CardTable`).
interface ICardTable {
    /// @notice Card id k (1..52) of the point M_k = k·G, or 0 for any other point.
    function idOf(Point calldata m) external pure returns (uint8);
}
