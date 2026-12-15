// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {console2} from "forge-std/Script.sol";
import {DeployBase} from "./DeployBase.sol";

/// @title Deployment to a network described by a profile in networks/ (docs/DEPLOYMENT.md,
///        docs/ARCHITECTURE.md section 13).
/// @notice Deploys exactly the contract set of script/Deploy.s.sol (DeployBase): the two
///         verifiers, `CardTable`, `TokenBank` bound to the predicted core address and the
///         network's dollar token, the core and its linked libraries, `TableChat`. Run it through
///         scripts/deploy-network.sh, which reads the profile, sets the fees, simulates by
///         default, broadcasts only with `--yes`, records `deployments/<network>.json` from
///         forge's broadcast log and runs script/CheckDeployment.s.sol.
///
///         Environment (set by scripts/deploy-network.sh from the profile):
///           NETWORK_ID            the profile's id (networks/<id>.json)
///           EXPECT_CHAIN_ID       the profile's chain id; any other chain is refused
///           NETWORK_TESTNET       must be true
///           MONEY_TOKEN           the profile's dollar token
///           DEPLOYER_PRIVATE_KEY  deployer key (required; never passed on the command line)
///           DEPLOYER_ADDRESS      optional; if set, must be the address of the key
///           TREASURY_ADDRESS      receiver of unreceivable penalties and lost frozen amounts
///                                 (required; protocol §10.4). Immutable in the bank and public.
///                                 Must not be the deployer: keep its key apart from the hot keys.
contract DeployNetwork is DeployBase {
    function run() external returns (Deployed memory d) {
        string memory network = vm.envString("NETWORK_ID");
        require(
            block.chainid == vm.envUint("EXPECT_CHAIN_ID"), "DeployNetwork: chain id differs from the profile"
        );
        require(vm.envBool("NETWORK_TESTNET"), "DeployNetwork: test networks only (protocol section 12)");
        address token = vm.envAddress("MONEY_TOKEN");
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);
        require(
            vm.envOr("DEPLOYER_ADDRESS", deployer) == deployer,
            "DeployNetwork: DEPLOYER_ADDRESS is not the address of DEPLOYER_PRIVATE_KEY"
        );

        address treasury = vm.envAddress("TREASURY_ADDRESS");
        require(treasury != deployer, "DeployNetwork: TREASURY_ADDRESS must not be the deployer");

        vm.startBroadcast(pk);
        d = _deployAll(deployer, treasury, token);
        vm.stopBroadcast();

        console2.log("network        ", network);
        console2.log("deployer       ", deployer);
        console2.log("TrustPoker     ", d.core);
        console2.log("TokenBank      ", d.bank);
        console2.log("dollar token   ", d.token);
        console2.log("treasury       ", d.treasury);
        console2.log("CardTable      ", d.cardTable);
        console2.log("SigmaVerifier  ", d.sigmaVerifier);
        console2.log("ShuffleVerifier", d.shuffleVerifier);
        console2.log("TableChat      ", d.tableChat);
    }
}
