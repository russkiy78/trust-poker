// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {console2} from "forge-std/Script.sol";
import {TrustPoker} from "../src/TrustPoker.sol";
import {DeployBase} from "./DeployBase.sol";
import {TestDollar} from "../src/dev/TestDollar.sol";

/// @title Local deployment (docs/ARCHITECTURE.md section 2) for anvil only.
/// @notice Deploys a `TestDollar` (the local dollar token, anyone may mint), then the contract
///         set of DeployBase: the Σ and shuffle verifiers, `CardTable`, `TokenBank` bound to
///         the predicted core address and the token, and the core (forge deploys and links the
///         libraries). Fails if the predicted core address does not match. Writes all addresses
///         to `deployments/local.json`.
///
///         anvil &
///         forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
///
///         Environment (all optional):
///           PRIVATE_KEY    deployer key, default: anvil account 0
///           TREASURY_ADDRESS  receiver of penalties (protocol §10.4), default: anvil account 9
///           CREATE_TABLE   true: also create a public heads-up table (SB 5, BB 10, buy-in 100..2000)
///
///         Refuses any chain other than 31337 (networks: script/DeployNetwork.s.sol).
contract Deploy is DeployBase {
    uint256 internal constant ANVIL_KEY_0 =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    /// @dev Public anvil dev account 9 of the well-known mnemonic.
    address internal constant ANVIL_ADDRESS_9 = 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720;
    string internal constant OUT = "deployments/local.json";

    function run() external returns (Deployed memory d) {
        require(block.chainid == 31337, "Deploy: local anvil (chain id 31337) only");
        uint256 pk = vm.envOr("PRIVATE_KEY", ANVIL_KEY_0);
        address deployer = vm.addr(pk);
        uint256 startBlock = block.number;

        vm.startBroadcast(pk);
        address token = address(new TestDollar());
        d = _deployAll(deployer, vm.envOr("TREASURY_ADDRESS", ANVIL_ADDRESS_9), token);
        if (vm.envOr("CREATE_TABLE", false)) {
            d.tableId = TrustPoker(d.core).createTable(_headsUpParams(), _noGrant(), "");
        }
        vm.stopBroadcast();

        _write(d, deployer, startBlock);
    }

    function _write(Deployed memory d, address deployer, uint256 startBlock) internal {
        string memory v = "verifiers";
        vm.serializeAddress(v, "sigma", d.sigmaVerifier);
        string memory verifiers = vm.serializeAddress(v, "shuffle", d.shuffleVerifier);

        string memory o = "deployment";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeUint(o, "startBlock", startBlock);
        vm.serializeAddress(o, "core", d.core);
        vm.serializeAddress(o, "bank", d.bank);
        vm.serializeAddress(o, "treasury", d.treasury);
        vm.serializeAddress(o, "token", d.token);
        vm.serializeAddress(o, "cardTable", d.cardTable);
        vm.serializeAddress(o, "tableChat", d.tableChat);
        vm.serializeUint(o, "tableId", d.tableId);
        vm.serializeString(o, "eip712Name", "TrustPoker");
        vm.serializeString(o, "eip712Version", "1");
        string memory json = vm.serializeString(o, "verifiers", verifiers);
        vm.writeJson(json, OUT);
        console2.log("TrustPoker core", d.core);
        console2.log("TokenBank      ", d.bank);
        console2.log("TestDollar     ", d.token);
        console2.log("treasury       ", d.treasury);
        console2.log("TableChat      ", d.tableChat);
        console2.log("written        ", OUT);
    }
}
