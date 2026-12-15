// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {SessionGrant} from "../interfaces/ITrustPokerTypes.sol";

/// @title EIP-712 structs of the core (docs/PROTOCOL.md sections 4.3 and 4.5).
/// @notice Domain: name "TrustPoker", version "1", chain id, core address (no salt). The core
///         exposes it through ERC-5267 `eip712Domain()`.
library Typed {
    bytes32 internal constant SESSION_GRANT_TYPEHASH = keccak256(
        "SessionGrant(address owner,address session,uint256 tableId,uint128 maxLock,uint64 expiry,uint256 salt)"
    );
    bytes32 internal constant INVITE_TYPEHASH = keccak256("Invite(uint256 tableId,address player)");
    bytes32 internal constant OPERATOR_CONSENT_TYPEHASH =
        keccak256("OperatorConsent(uint256 tableId,address owner,address operator)");

    function grantStructHash(SessionGrant calldata g) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(SESSION_GRANT_TYPEHASH, g.owner, g.session, g.tableId, g.maxLock, g.expiry, g.salt)
        );
    }

    function inviteStructHash(uint256 tableId, address player) internal pure returns (bytes32) {
        return keccak256(abi.encode(INVITE_TYPEHASH, tableId, player));
    }

    function operatorConsentStructHash(uint256 tableId, address owner, address operator)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(OPERATOR_CONSENT_TYPEHASH, tableId, owner, operator));
    }

    /// @notice EIP-712 digest `keccak256("\x19\x01" || domainSeparator || structHash)`.
    function digest(bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domainSeparator, structHash));
    }
}
