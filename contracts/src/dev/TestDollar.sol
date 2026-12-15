// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ERC20} from "solady/tokens/ERC20.sol";

/// @title A dollar token for local development and rehearsals only (docs/ARCHITECTURE.md
///        section 13): anyone may mint.
/// @notice Stands in for USDC/USDT0 where no real test token exists: the local anvil
///         (script/Deploy.s.sol) and the local rehearsal of a network deployment, where its code
///         is placed at the profile's token address. 6 decimals and EIP-2612 `permit` like
///         USDC; EIP-712 domain name "Test Dollar", version "1". Never deployed to a public
///         network: it has no value, and `mint` is open to everyone.
contract TestDollar is ERC20 {
    /// @notice Most one `mint` may create: $1,000,000.
    uint256 public constant MAX_MINT = 1_000_000e6;

    error MintTooLarge();

    function name() public pure override returns (string memory) {
        return "Test Dollar";
    }

    function symbol() public pure override returns (string memory) {
        return "TUSD";
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mints `amount` units (6 decimals) to `to`. Open to everyone: development only.
    function mint(address to, uint256 amount) external {
        if (amount > MAX_MINT) revert MintTooLarge();
        _mint(to, amount);
    }
}
