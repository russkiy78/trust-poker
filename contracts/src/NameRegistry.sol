// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title NameRegistry: unique player nicknames for Trust Poker clients
/// @notice Each address may hold one nickname and each nickname belongs to at most one address,
///         first come, first served. Clients show the nickname of a seat owner instead of its
///         address (docs/CLIENT.md §4.2). The core contract does not use this registry: names
///         have no effect on the game.
/// @dev    No owner, no admin, no upgrade path. Names are canonical ASCII, so no two names
///         differ only by case or by look-alike Unicode characters: 3 to 16 characters from
///         [a-z0-9_], starting with a letter, no two consecutive underscores and no trailing
///         underscore. Names that begin like a name of the game's operator or staff are reserved
///         (see `isReserved`); the rule is a prefix list and does not catch every look-alike
///         (a digit for a letter, the word after a prefix).
contract NameRegistry {
    error InvalidName();
    error ReservedName();
    error NameTaken();

    /// @notice `owner` now holds `name` (its previous name, if any, was released).
    event NameSet(address indexed owner, bytes32 indexed key, string name);
    /// @notice `owner` released `name`.
    event NameCleared(address indexed owner, bytes32 indexed key, string name);

    uint256 internal constant MIN_LENGTH = 3;
    uint256 internal constant MAX_LENGTH = 16;

    /// @notice Holder of the name with key `keccak256(bytes(name))`, or zero.
    mapping(bytes32 key => address owner) public holderOf;
    mapping(address owner => string name) internal names;

    /// @notice The nickname of `owner`, or "" if it has none.
    function nameOf(address owner) external view returns (string memory) {
        return names[owner];
    }

    /// @notice Nicknames of several owners in one call ("" where there is none).
    function namesOf(address[] calldata owners) external view returns (string[] memory out) {
        out = new string[](owners.length);
        for (uint256 i; i < owners.length; ++i) {
            out[i] = names[owners[i]];
        }
    }

    /// @notice Holder of `name`, or zero if it is free.
    function ownerOf(string calldata name) external view returns (address) {
        return holderOf[keccak256(bytes(name))];
    }

    /// @notice True if `who` could take `name` now (valid, not reserved, free or already theirs).
    function isAvailable(string calldata name, address who) external view returns (bool) {
        if (!isValid(name) || isReserved(name)) return false;
        address h = holderOf[keccak256(bytes(name))];
        return h == address(0) || h == who;
    }

    /// @notice Takes `name` for the caller and releases the caller's previous name.
    function setName(string calldata name) external {
        if (!isValid(name)) revert InvalidName();
        if (isReserved(name)) revert ReservedName();
        bytes32 key = keccak256(bytes(name));
        address h = holderOf[key];
        if (h == msg.sender) return;
        if (h != address(0)) revert NameTaken();
        _clear(msg.sender);
        holderOf[key] = msg.sender;
        names[msg.sender] = name;
        emit NameSet(msg.sender, key, name);
    }

    /// @notice Releases the caller's name (no effect if it has none).
    function clearName() external {
        _clear(msg.sender);
    }

    /// @notice Syntax rule: 3 to 16 characters from [a-z0-9_], a letter first, no "__", no
    ///         trailing "_".
    function isValid(string calldata name) public pure returns (bool) {
        bytes calldata b = bytes(name);
        if (b.length < MIN_LENGTH || b.length > MAX_LENGTH) return false;
        if (b[0] < "a" || b[0] > "z") return false;
        if (b[b.length - 1] == "_") return false;
        for (uint256 i = 1; i < b.length; ++i) {
            bytes1 c = b[i];
            bool ok = (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "_";
            if (!ok) return false;
            if (c == "_" && b[i - 1] == "_") return false;
        }
        return true;
    }

    /// @notice Names that begin like a name of the game's operator or staff: anything starting
    ///         with "trust", "admin", "dealer", "system", "support", "moderator", "official" or
    ///         "staff".
    function isReserved(string calldata name) public pure returns (bool) {
        bytes calldata b = bytes(name);
        return _startsWith(b, "trust") || _startsWith(b, "admin") || _startsWith(b, "dealer")
            || _startsWith(b, "system") || _startsWith(b, "support") || _startsWith(b, "moderator")
            || _startsWith(b, "official") || _startsWith(b, "staff");
    }

    function _startsWith(bytes calldata b, bytes memory prefix) private pure returns (bool) {
        if (b.length < prefix.length) return false;
        for (uint256 i; i < prefix.length; ++i) {
            if (b[i] != prefix[i]) return false;
        }
        return true;
    }

    function _clear(address owner) private {
        string memory old = names[owner];
        if (bytes(old).length == 0) return;
        bytes32 key = keccak256(bytes(old));
        delete holderOf[key];
        delete names[owner];
        emit NameCleared(owner, key, old);
    }
}
