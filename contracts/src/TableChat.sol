// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "./interfaces/ITrustPoker.sol";

/// @title TableChat: short messages and quick reactions of the players seated at a table
/// @notice Only an address tied to a seat of the table (its owner or its operator, protocol §4.5)
///         may write, and only while the table's `chat` switch is on (protocol §4.1;
///         docs/CLIENT.md §4.4). Messages are events: nothing is stored, nothing can be edited
///         or deleted. The core does not use this contract: chat has no effect on the game.
/// @dev    No owner, no admin, no upgrade path; the core is a constructor immutable. The text is
///         not checked beyond its length: clients show it as plain text.
contract TableChat {
    /// @notice The table's `chat` switch is off.
    error ChatOff();
    /// @notice The caller holds no seat at the table, as owner or operator.
    error NotSeated();
    /// @notice An empty text, or one above `MAX_CHARS` characters or `MAX_BYTES` bytes.
    error BadText();
    /// @notice A reaction code not below `REACTIONS`.
    error BadReaction();
    /// @notice The core address has no code.
    error InvalidDependency();

    /// @notice A message from the player at `seat`, whose owner is `owner`.
    event Message(uint256 indexed tableId, address indexed owner, uint8 seat, string text);
    /// @notice A quick reaction (`reaction` < `REACTIONS`; clients map the codes to pictures).
    event Reaction(uint256 indexed tableId, address indexed owner, uint8 seat, uint8 reaction);

    /// @notice Characters (bytes that are not UTF-8 continuation bytes) and bytes at most.
    uint256 public constant MAX_CHARS = 128;
    uint256 public constant MAX_BYTES = 512;
    /// @notice Number of quick reactions (codes 0 .. REACTIONS - 1).
    uint8 public constant REACTIONS = 16;

    ITrustPoker public immutable core;

    constructor(ITrustPoker core_) {
        if (address(core_).code.length == 0) revert InvalidDependency();
        core = core_;
    }

    function say(uint256 tableId, string calldata text) external {
        bytes calldata b = bytes(text);
        if (b.length == 0 || b.length > MAX_BYTES) revert BadText();
        uint256 chars = 0;
        for (uint256 i; i < b.length; ++i) {
            if (uint8(b[i]) & 0xC0 != 0x80) ++chars;
        }
        if (chars > MAX_CHARS) revert BadText();
        (uint8 seat, address owner) = _sender(tableId);
        emit Message(tableId, owner, seat, text);
    }

    function react(uint256 tableId, uint8 reaction) external {
        if (reaction >= REACTIONS) revert BadReaction();
        (uint8 seat, address owner) = _sender(tableId);
        emit Reaction(tableId, owner, seat, reaction);
    }

    /// @notice The caller's seat and its owner; reverts unless the chat is on and the caller is
    ///         tied to a seat of the table (the core reverts for an unknown table).
    function _sender(uint256 tableId) private view returns (uint8 seat, address owner) {
        // Only the chat switch matters here; the bot limits are for `join`.
        // forge-lint: disable-next-line(unused-return)
        (,, bool chat) = core.tableRules(tableId);
        if (!chat) revert ChatOff();
        bool seated;
        (seated, seat, owner) = core.seatOf(tableId, msg.sender);
        if (!seated) revert NotSeated();
    }
}
