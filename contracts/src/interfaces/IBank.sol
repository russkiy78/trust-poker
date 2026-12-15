// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title Custody of player funds, bound to exactly one Trust Poker core contract.
/// @notice Players deposit into the bank by a bank-specific method (`PlayChipsBank.claim`,
///         `TokenBank.deposit`, `TokenBank.depositWithPermit`). The core moves funds between a player's free balance and
///         custody with `lock` / `release`. Withdrawals are pulled by the player.
///         Chips the core forfeits (penalties nobody can receive, lost frozen amounts) go to the free
///         balance of the `treasury`, an address fixed at deployment. Nothing is ever burned.
///         Amounts are chips; the bank defines what a chip is worth. See docs/ARCHITECTURE.md §6.
interface IBank {
    event Locked(address indexed player, uint256 amount);
    event Released(address indexed player, uint256 amount);
    event Withdrawn(address indexed player, address indexed to, uint256 amount);
    event Forfeited(uint256 amount);

    error OnlyCore();
    error InsufficientBalance();

    /// @notice The only address allowed to call `lock` / `release` / `forfeit`. Immutable.
    function core() external view returns (address);

    /// @notice Receiver of forfeited chips (docs/PROTOCOL.md section 10.4). Immutable. It has no
    ///         rights beyond those of any balance holder.
    function treasury() external view returns (address);

    /// @notice Sum of all chips ever forfeited to the treasury.
    function totalForfeited() external view returns (uint256);

    /// @notice Free (withdrawable) balance of `player`.
    function balanceOf(address player) external view returns (uint256);

    /// @notice Total amount currently held in custody for the core.
    function totalLocked() external view returns (uint256);

    /// @notice Core only. Moves `amount` from `player`'s free balance into custody.
    function lock(address player, uint256 amount) external;

    /// @notice Core only. Moves `amount` from custody to `player`'s free balance.
    /// @dev Must never revert for an amount in custody: the core calls it during settlement and
    ///      timeouts (docs/PROTOCOL.md section 3).
    function release(address player, uint256 amount) external;

    /// @notice Core only. Moves `amount` from custody to the treasury's free balance: penalties
    ///         nobody can receive and lost frozen amounts (docs/PROTOCOL.md section 10.4).
    /// @dev Must never revert for an amount in custody.
    function forfeit(uint256 amount) external;

    /// @notice Withdraws the caller's free balance to `to`.
    function withdraw(address to, uint256 amount) external;
}
