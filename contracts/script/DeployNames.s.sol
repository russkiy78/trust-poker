// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Script, console2} from "forge-std/Script.sol";
import {NameRegistry} from "../src/NameRegistry.sol";

/// @title Deploys the nickname registry (docs/CLIENT.md §4.2, docs/DEPLOYMENT.md A3).
/// @notice Independent of the core: the core never reads names. Run through
///         scripts/deploy-names.sh <network>, which sets the network's fees and writes the
///         record `deployments/<network>-names.json`.
///
///         Environment: DEPLOYER_PRIVATE_KEY (required; never on the command line),
///         EXPECT_CHAIN_ID (the profile's chain id; default: the anvil's 31337),
///         NAMES_RECORD (output path, default deployments/local-names.json), NAMES_COMMIT.
contract DeployNames is Script {
    function run() external returns (NameRegistry reg) {
        require(
            block.chainid == vm.envOr("EXPECT_CHAIN_ID", uint256(31337)),
            "DeployNames: chain id differs from the profile"
        );
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        uint256 startBlock = block.number;
        vm.startBroadcast(pk);
        reg = new NameRegistry();
        vm.stopBroadcast();
        string memory key = "names";
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeAddress(key, "deployer", vm.addr(pk));
        vm.serializeUint(key, "startBlock", startBlock);
        vm.serializeString(key, "commit", vm.envOr("NAMES_COMMIT", string("")));
        string memory json = vm.serializeAddress(key, "registry", address(reg));
        string memory out = vm.envOr("NAMES_RECORD", string("deployments/local-names.json"));
        vm.writeJson(json, out);
        console2.log("NameRegistry", address(reg));
    }
}
