// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Script} from "forge-std/Script.sol";
import {TrustPoker} from "../src/TrustPoker.sol";
import {TokenBank} from "../src/TokenBank.sol";
import {CardTable} from "../src/CardTable.sol";
import {TableChat} from "../src/TableChat.sol";
import {ITrustPoker} from "../src/interfaces/ITrustPoker.sol";
import {TableParams, SessionGrant} from "../src/interfaces/ITrustPokerTypes.sol";
import {SigmaVerifier} from "../src/verifiers/SigmaVerifier.sol";
import {ShuffleVerifier} from "../src/verifiers/ShuffleVerifier.sol";

/// @title The contract set of a deployment (docs/ARCHITECTURE.md section 2), shared by
///        script/Deploy.s.sol (local anvil) and script/DeployNetwork.s.sol (any network of
///        networks/), so that both deploy exactly the same contracts in the same order.
/// @notice Order: `SigmaVerifier`, `ShuffleVerifier` (derives its commitment key in its
///         constructor, protocol §2.6), `CardTable`, `TokenBank` bound to the predicted core
///         address, the treasury and the network's dollar token (protocol §3.1, §10.4; on anvil a
///         `TestDollar` stands in for USDC), the core, then `TableChat` bound to the core (protocol
///         §4.1 `chat`, docs/CLIENT.md §4.4). Forge deploys and links the core's
///         external libraries before the first of these. Must be called between
///         `vm.startBroadcast` and `vm.stopBroadcast`.
abstract contract DeployBase is Script {
    struct Deployed {
        address core;
        address bank;
        address treasury;
        address token;
        address cardTable;
        address sigmaVerifier;
        address shuffleVerifier;
        address tableChat;
        uint256 tableId;
    }

    /// @param treasury Receiver of unreceivable penalties and lost frozen amounts, immutable in
    ///        the bank (protocol §10.4). Public; its key should not be the deployer's.
    /// @param token The network's dollar token (protocol §3.1), from its profile in networks/.
    function _deployAll(address deployer, address treasury, address token)
        internal
        returns (Deployed memory d)
    {
        require(treasury != address(0), "Deploy: zero treasury");
        require(token.code.length > 0, "Deploy: the dollar token has no code");
        d.treasury = treasury;
        d.token = token;
        d.sigmaVerifier = address(new SigmaVerifier());
        d.shuffleVerifier = address(new ShuffleVerifier());
        d.cardTable = address(new CardTable());

        // The bank is bound to the core, which is created by the very next transaction.
        address predicted = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 1);
        d.bank = address(new TokenBank(predicted, treasury, token));
        d.core = address(new TrustPoker(d.bank, d.cardTable, d.sigmaVerifier, d.shuffleVerifier));
        require(d.core == predicted, "Deploy: core address does not match the prediction");
        require(TokenBank(d.bank).core() == d.core, "Deploy: bank not bound to the core");
        require(TokenBank(d.bank).treasury() == treasury, "Deploy: bank treasury mismatch");
        require(TokenBank(d.bank).token() == token, "Deploy: bank token mismatch");
        d.tableChat = address(new TableChat(ITrustPoker(d.core)));
        require(address(TableChat(d.tableChat).core()) == d.core, "Deploy: table chat not bound to the core");
    }

    /// @notice Public heads-up table: SB 5, BB 10, buy-in 100..2000 chips ($0.05/$0.10, $1..$20),
    ///         defaults for everything else.
    function _headsUpParams() internal pure returns (TableParams memory p) {
        p.maxSeats = 2;
        p.smallBlind = 5;
        p.bigBlind = 10;
        p.minBuyIn = 100;
        p.maxBuyIn = 2000;
    }

    /// @notice No session grant: direct mode of `createTable` and `join` (protocol §4.1, §4.5).
    function _noGrant() internal pure returns (SessionGrant memory g) {}
}
