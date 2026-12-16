// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {IBank} from "./interfaces/IBank.sol";

/// @title Play-chip bank for free play (docs/PROTOCOL.md section 3, docs/ARCHITECTURE.md section 6).
/// @notice Chips have no value. Anyone may `claim` a fixed amount at any time. Bound to one
///         core contract, set at deployment (the deployer predicts the core address and the core
///         checks `core()` in its constructor). Burned chips go to no address. No owner, no
///         setters. Used by the contract tests; no script deploys it.
contract PlayChipsBank is IBank {
    /// @notice Chips credited by every `claim`.
    uint256 public constant CLAIM_AMOUNT = 1_000_000;

    event Claimed(address indexed player, uint256 amount);

    address public immutable override core;

    mapping(address player => uint256) public override balanceOf;
    uint256 public override totalLocked;
    uint256 public override totalBurned;

    error ZeroCore();

    constructor(address core_) {
        if (core_ == address(0)) revert ZeroCore();
        core = core_;
    }

    modifier onlyCore() {
        if (msg.sender != core) revert OnlyCore();
        _;
    }

    /// @notice Credits `CLAIM_AMOUNT` play chips to the caller.
    function claim() external {
        balanceOf[msg.sender] += CLAIM_AMOUNT;
        emit Claimed(msg.sender, CLAIM_AMOUNT);
    }

    function lock(address player, uint256 amount) external onlyCore {
        uint256 bal = balanceOf[player];
        if (bal < amount) revert InsufficientBalance();
        balanceOf[player] = bal - amount;
        totalLocked += amount;
        emit Locked(player, amount);
    }

    function release(address player, uint256 amount) external onlyCore {
        totalLocked -= amount;
        balanceOf[player] += amount;
        emit Released(player, amount);
    }

    function burn(uint256 amount) external onlyCore {
        totalLocked -= amount;
        totalBurned += amount;
        emit Burned(amount);
    }

    /// @notice Play chips have no off-chain value: withdrawing only debits the free balance.
    function withdraw(address to, uint256 amount) external {
        uint256 bal = balanceOf[msg.sender];
        if (bal < amount) revert InsufficientBalance();
        balanceOf[msg.sender] = bal - amount;
        emit Withdrawn(msg.sender, to, amount);
    }
}
