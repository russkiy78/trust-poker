// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {IBank} from "./interfaces/IBank.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/// @notice The parts of an ERC-20 dollar token the bank uses.
interface IDollarToken {
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}

/// @notice EIP-2612 `permit`, used by `depositWithPermit`.
interface IERC20Permit {
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title Chips bought and withdrawn for an ERC-20 dollar token (docs/PROTOCOL.md section 3.1,
///        docs/ARCHITECTURE.md section 6).
/// @notice One chip is 0.01 of the token: `UNIT = 10^(decimals - 2)` token units (USDC and USDT0
///         have 6 decimals, so `UNIT = 10^4`). The token and the core are constructor immutables;
///         the network profile of a deployment names the token (docs/ARCHITECTURE.md section 13).
///         `deposit` pulls tokens the caller approved, `depositWithPermit` does the same with an
///         EIP-2612 signature in one transaction; `withdraw` debits chips and sends the tokens to
///         an address the player chooses. `lock`, `release` and `forfeit` (core only) move chips
///         inside the bank and never transfer tokens. Forfeited chips (unreceivable penalties,
///         lost frozen amounts) go to the free balance of the `treasury`, which withdraws them
///         like any holder; nothing is burned. `sweep` credits tokens that arrived without `deposit` to the
///         treasury, so they are not lost either. No owner, no setters.
/// @dev    The reentrancy guard keeps a token with transfer hooks from re-entering between a
///         transfer and its accounting; it uses ordinary storage, so the bank runs on any EVM
///         chain (no transient storage needed).
contract TokenBank is IBank {
    event Deposited(address indexed player, uint256 amount);
    /// @notice `amount` chips of unaccounted tokens were credited to the treasury.
    event Swept(uint256 amount);

    address public immutable override core;
    address public immutable override treasury;
    /// @notice The dollar token (protocol §3.1).
    address public immutable token;
    /// @notice Token units per chip: 0.01 of the token.
    uint256 public immutable UNIT;

    mapping(address player => uint256) public override balanceOf;
    uint256 public override totalLocked;
    uint256 public override totalForfeited;
    /// @notice All chips in existence: free balances plus custody. Changes only in `deposit`,
    ///         `depositWithPermit`, `withdraw` and `sweep`. The bank's token balance is at least
    ///         `UNIT * totalChips`.
    uint256 public totalChips;

    /// @dev 1: idle, 2: inside a guarded call. Never 0 after construction, so a guarded call
    ///      costs two warm writes.
    uint256 private _guard = 1;

    error ZeroCore();
    error ZeroTreasury();
    /// @notice The token has no code, or its decimals are outside 2..36.
    error BadToken();
    error ZeroAmount();
    error ZeroRecipient();
    /// @notice The bank's token balance did not grow by exactly the amount pulled (for example a
    ///         token that charges a fee on transfer).
    error UnexpectedTransfer();
    /// @notice A guarded function was entered again before it returned (a token hook).
    error Reentrancy();

    constructor(address core_, address treasury_, address token_) {
        if (core_ == address(0)) revert ZeroCore();
        if (treasury_ == address(0)) revert ZeroTreasury();
        if (token_.code.length == 0) revert BadToken();
        uint8 d = IDollarToken(token_).decimals();
        if (d < 2 || d > 36) revert BadToken();
        core = core_;
        treasury = treasury_;
        token = token_;
        UNIT = 10 ** (uint256(d) - 2);
    }

    modifier nonReentrant() {
        if (_guard == 2) revert Reentrancy();
        _guard = 2;
        _;
        _guard = 1;
    }

    modifier onlyCore() {
        if (msg.sender != core) revert OnlyCore();
        _;
    }

    /// @notice Pulls `amount · UNIT` tokens the caller approved and credits `amount` chips.
    function deposit(uint256 amount) external nonReentrant {
        _pull(amount);
    }

    /// @notice `deposit` with an EIP-2612 permit for exactly `amount · UNIT` tokens, signed by
    ///         the caller for this bank.
    /// @dev A failed `permit` is ignored: someone may have submitted the same signature first,
    ///      in which case the allowance is already there. Without an allowance the pull reverts.
    function depositWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
    {
        try IERC20Permit(token).permit(msg.sender, address(this), amount * UNIT, deadline, v, r, s) {}
            catch {}
        _pull(amount);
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

    function forfeit(uint256 amount) external onlyCore {
        totalLocked -= amount;
        balanceOf[treasury] += amount;
        totalForfeited += amount;
        emit Forfeited(amount);
    }

    /// @notice Credits tokens held above the backing of all chips to the treasury, in whole
    ///         chips (protocol section 3.1). Such tokens arrive by a plain `transfer` to the
    ///         bank instead of `deposit`. Anyone may call it; the effect depends only on state.
    ///         Less than one `UNIT` can remain.
    /// @dev Never touches a player's chips: only the surplus above `UNIT * totalChips` counts.
    function sweep() external nonReentrant returns (uint256 amount) {
        uint256 held = IDollarToken(token).balanceOf(address(this)) / UNIT;
        if (held <= totalChips) return 0;
        amount = held - totalChips;
        balanceOf[treasury] += amount;
        totalChips += amount;
        emit Swept(amount);
    }

    /// @notice Sends `amount` chips' worth of tokens from the caller's free balance to `to`.
    /// @dev The balance is debited before the transfer; a failed transfer (for example a
    ///      recipient the token issuer blocks) reverts everything.
    function withdraw(address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroRecipient();
        uint256 bal = balanceOf[msg.sender];
        if (bal < amount) revert InsufficientBalance();
        balanceOf[msg.sender] = bal - amount;
        totalChips -= amount;
        emit Withdrawn(msg.sender, to, amount);
        SafeTransferLib.safeTransfer(token, to, amount * UNIT);
    }

    function _pull(uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        uint256 value = amount * UNIT;
        uint256 before = IDollarToken(token).balanceOf(address(this));
        SafeTransferLib.safeTransferFrom(token, msg.sender, address(this), value);
        if (IDollarToken(token).balanceOf(address(this)) != before + value) revert UnexpectedTransfer();
        balanceOf[msg.sender] += amount;
        totalChips += amount;
        emit Deposited(msg.sender, amount);
    }
}
