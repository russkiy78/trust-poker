// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {DeployBase} from "./DeployBase.sol";
import {TrustPoker} from "../src/TrustPoker.sol";
import {TokenBank, IDollarToken} from "../src/TokenBank.sol";
import {TestDollar} from "../src/dev/TestDollar.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";
import {CardTable} from "../src/CardTable.sol";
import {TableChat} from "../src/TableChat.sol";
import {ShuffleVerifier} from "../src/verifiers/ShuffleVerifier.sol";
import {SigmaVerifier} from "../src/verifiers/SigmaVerifier.sol";
import {HashToCurve} from "../src/verifiers/HashToCurve.sol";
import {Ctx} from "../src/core/Ctx.sol";
import {G1} from "../src/core/G1.sol";
import {SigmaProver} from "../test/utils/SigmaProver.sol";
import {TestG1} from "../test/utils/TestG1.sol";
import {
    Point,
    KeyProof,
    KeyEscrow,
    TableParams,
    TableView,
    HandView,
    HandState,
    SeatStatus,
    BotKind
} from "../src/interfaces/ITrustPokerTypes.sol";

/// @title Post-deployment checks (docs/DEPLOYMENT.md), read-only by default.
/// @notice Reads a deployment record (`deployments/<network>.json` or a rehearsal record) and
///         checks it against the chain:
///           1. every recorded address (core, bank, card table, table chat, verifiers, libraries)
///              holds code;
///           2. wiring: `bank.core() == core`, `bank.token()` is the recorded dollar token (and
///              the profile's, if `EXPECT_MONEY_TOKEN` is set), one chip is 0.01 of it,
///              `core.bank()`, `core.cardTable()`, `core.sigmaVerifier()`, `core.shuffleVerifier()`
///              and the EIP-712 domain match the record, and the core's runtime code embeds every
///              dependency (constructor immutables); `TableChat.core()` is the core;
///           3. the EIP-2537 precompiles of the EVM that runs this script (forge's own on a fork)
///              answer correctly (G1ADD, G1MSM with its subgroup check, MAP_FP_TO_G1 through an
///              RFC 9380 test vector); the shuffle verifier's commitment key, computed on chain by
///              its constructor, is the RFC 9380 hash-to-curve of protocol §2.6 (recomputed here);
///              both verifiers accept the client library's fixture proofs (test/fixtures/sigma)
///              and reject them changed (gas logged);
///           4. `CardTable.idOf` maps all 52 card points (computed as k*G) to their ids and the
///              identity to 0;
///           5. smoke: a public heads-up table is created and viewed; with `SMOKE_JOIN=true`, two
///              players buy chips (`approve` + `TokenBank.deposit`) and join, a hand starts, and
///              both submit real hand keys, which moves the hand to `Shuffle` with
///              J = pk_0 + pk_1. The smoke keys are fixed test values (Σ proofs are made right
///              here; no external prover).
///
///         Run it without `--broadcast`: forge then executes everything, the smoke included,
///         on a local fork of the chain and sends nothing; the smoke players get their dollars
///         by a storage write (or by `vm.deal` with `MONEY_SHARES_NATIVE=true`, for a token that
///         mirrors the native balance: the profile's `money.sharesNativeBalance`). With
///         `SMOKE_BROADCAST=true` and `--broadcast` the smoke players send real transactions
///         with anvil dev keys 3 and 4 and mint their dollars from the `TestDollar` that the
///         local rehearsal of scripts/deploy-network.sh places at the token address; it does
///         that only against its local rehearsal node.
///
///         Environment:
///           DEPLOYMENT          record path relative to contracts/ (required)
///           EXPECT_MONEY_TOKEN  optional: the profile's dollar token, compared with the record
///           SMOKE_JOIN          true: joins, a hand start and two keys in the smoke
///           SMOKE_BROADCAST     true: the smoke players broadcast (local rehearsal only)
///           SMOKE_MINT          true: the token is a TestDollar, the smoke players mint (rehearsal)
///           MONEY_SHARES_NATIVE true: the token mirrors the native balance (simulation funds by vm.deal)
contract CheckDeployment is DeployBase {
    using stdJson for string;
    using stdStorage for StdStorage;

    StdStorage internal store;

    /// @dev Public anvil dev accounts 3 and 4 of this well-known mnemonic; rehearsal only.
    string internal constant ANVIL_MNEMONIC = "test test test test test test test test test test test junk";

    struct Record {
        address core;
        address bank;
        address treasury;
        address token;
        address cardTable;
        address tableChat;
        address sigma;
        address shuffle;
    }

    string internal json;
    Record internal rec;
    bool internal broadcastSmoke;
    uint256 internal checks;

    function run() external {
        string memory path = vm.envString("DEPLOYMENT");
        json = vm.readFile(path);
        console2.log("CheckDeployment:", path);
        _require(json.readUint(".chainId") == block.chainid, "record chain id != chain id");
        _load();
        _checkCode();
        _checkWiring();
        _checkPrecompiles();
        _checkVerifiers();
        _checkCardTable();
        _smoke();
        console2.log("CheckDeployment: all checks passed:", checks);
    }

    // ------------------------------------------------------------------ record

    function _load() internal {
        rec.core = json.readAddress(".core");
        rec.bank = json.readAddress(".bank");
        rec.treasury = json.readAddress(".treasury");
        rec.token = json.readAddress(".token");
        rec.cardTable = json.readAddress(".cardTable");
        rec.tableChat = json.readAddress(".tableChat");
        rec.sigma = json.readAddress(".verifiers.sigma");
        rec.shuffle = json.readAddress(".verifiers.shuffle");
    }

    // ------------------------------------------------------------------ 1. code

    function _checkCode() internal {
        _hasCode(rec.core, "core");
        _hasCode(rec.bank, "bank");
        _hasCode(rec.token, "dollar token");
        _hasCode(rec.cardTable, "cardTable");
        _hasCode(rec.tableChat, "tableChat");
        _hasCode(rec.sigma, "SigmaVerifier");
        _hasCode(rec.shuffle, "ShuffleVerifier");
        if (vm.keyExistsJson(json, ".libraries")) {
            string[] memory libs = vm.parseJsonKeys(json, ".libraries");
            _require(libs.length > 0, "no libraries recorded");
            for (uint256 i = 0; i < libs.length; ++i) {
                _hasCode(json.readAddress(string.concat(".libraries.", libs[i])), libs[i]);
            }
        }
    }

    function _hasCode(address a, string memory name) internal {
        _require(a.code.length > 0, string.concat("no code at ", name));
    }

    // ------------------------------------------------------------------ 2. wiring

    function _checkWiring() internal {
        TrustPoker core = TrustPoker(rec.core);
        TokenBank bank = TokenBank(rec.bank);
        _require(bank.core() == rec.core, "bank.core() != core");
        _require(bank.token() == rec.token, "bank.token() != record token");
        address expectToken = vm.envOr("EXPECT_MONEY_TOKEN", rec.token);
        _require(rec.token == expectToken, "record token != the profile's dollar token");
        uint8 decimals = IDollarToken(rec.token).decimals();
        _require(
            decimals >= 2 && bank.UNIT() == 10 ** (uint256(decimals) - 2),
            "bank: one chip is not 0.01 of the token"
        );
        _require(rec.treasury != address(0), "record: zero treasury");
        _require(bank.treasury() == rec.treasury, "bank.treasury() != treasury");
        _require(core.bank() == rec.bank, "core.bank() != bank");
        _require(core.cardTable() == rec.cardTable, "core.cardTable() != cardTable");
        _require(core.sigmaVerifier() == rec.sigma, "core.sigmaVerifier() != record");
        _require(core.shuffleVerifier() == rec.shuffle, "core.shuffleVerifier() != record");
        _require(address(TableChat(rec.tableChat).core()) == rec.core, "tableChat.core() != core");

        (, string memory name, string memory version, uint256 chainId, address verifying,,) =
            core.eip712Domain();
        _require(_eq(name, json.readString(".eip712Name")), "EIP-712 name != record");
        _require(_eq(version, json.readString(".eip712Version")), "EIP-712 version != record");
        _require(chainId == block.chainid && verifying == rec.core, "EIP-712 chain id or verifying contract");

        bytes memory code = rec.core.code;
        _require(
            _embeds(code, rec.bank) && _embeds(code, rec.cardTable) && _embeds(code, rec.sigma)
                && _embeds(code, rec.shuffle),
            "core does not embed bank/cardTable/verifiers"
        );
    }

    /// @dev True if `code` contains `a` as a left-padded 32-byte word (an immutable value).
    function _embeds(bytes memory code, address a) internal pure returns (bool found) {
        bytes32 w = bytes32(uint256(uint160(a)));
        uint256 len = code.length;
        if (len < 32) return false;
        assembly ("memory-safe") {
            let p := add(code, 0x20)
            let end := add(p, sub(len, 31))
            for {} lt(p, end) { p := add(p, 1) } {
                if eq(mload(p), w) {
                    found := 1
                    break
                }
            }
        }
    }

    // ------------------------------------------------------------------ 3. precompiles and verifiers

    /// @dev On y² = x³ + 4 (x = 4) but not in G1.
    bytes internal constant NON_SUBGROUP =
        hex"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000a989badd40d6212b33cffc3f3763e9bc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c";

    function _checkPrecompiles() internal {
        Point memory g = G1.generator();
        _require(TestG1.eq(G1.add(g, g), TestG1.mulG(2)), "EIP-2537: G1ADD(G, G) != G1MSM(G, 2)");
        (bool ok,) = address(0x0c).staticcall{gas: 200_000}(
            abi.encodePacked(abi.encode(g, uint256(1)), NON_SUBGROUP, uint256(0))
        );
        _require(!ok, "EIP-2537: G1MSM accepted a point outside G1 (zero scalar)");
        bytes memory v = HashToCurve.hashToG1("abc", "QUUX-V01-CS02-with-BLS12381G1_XMD:SHA-256_SSWU_RO_");
        _require(
            keccak256(v)
                == keccak256(
                    abi.encodePacked(
                        bytes16(0),
                        hex"03567bc5ef9c690c2ab2ecdf6a96ef1c139cc0b2f284dca0a9a7943388a49a3aee664ba5379a7655d3c68900be2f6903",
                        bytes16(0),
                        hex"0b9c15f3fe6e5cf4211f346271d7b01c8f3b28be689c8429c85b67af215533311f0b8dfaaa154fa6b88176c229f2885d"
                    )
                ),
            "EIP-2537: MAP_FP_TO_G1 / RFC 9380 test vector"
        );
        console2.log("EIP-2537 precompiles: G1ADD, G1MSM (subgroup check), MAP_FP_TO_G1 ok");
    }

    function _checkVerifiers() internal {
        // The commitment key, recomputed here with RFC 9380 (protocol §2.6).
        Point[53] memory key = ShuffleVerifier(rec.shuffle).commitmentKey();
        bytes memory dst = "TRUSTPOKER-V1-BG-CK-BLS12381G1_XMD:SHA-256_SSWU_RO_";
        for (uint256 i = 1; i <= 53; ++i) {
            bytes memory m = i <= 52 ? abi.encodePacked("g", uint16(i)) : bytes("h");
            _require(
                keccak256(abi.encode(key[i - 1])) == keccak256(HashToCurve.hashToG1(m, dst)), "commitment key"
            );
        }
        // Fixture proofs of the client library.
        string memory fx = vm.readFile("test/fixtures/sigma/shuffle.json");
        bytes32 ctx = fx.readBytes32(".ctx");
        Point memory J = abi.decode(fx.readBytes(".J"), (Point));
        Point[104] memory X = abi.decode(fx.readBytes(".decks[1]"), (Point[104]));
        Point[104] memory Y = abi.decode(fx.readBytes(".decks[2]"), (Point[104]));
        bytes memory proof = fx.readBytes(".proofs[1]");
        uint256 g0 = gasleft();
        _require(
            ShuffleVerifier(rec.shuffle).verify(ctx, J, X, Y, proof), "ShuffleVerifier rejects the fixture"
        );
        console2.log("ShuffleVerifier.verify gas on this chain", g0 - gasleft());
        _require(
            !ShuffleVerifier(rec.shuffle).verify(ctx ^ bytes32(uint256(1)), J, X, Y, proof),
            "ShuffleVerifier: other ctx accepted"
        );

        string memory sx = vm.readFile("test/fixtures/sigma/sigma.json");
        KeyProof memory kp =
            KeyProof(abi.decode(sx.readBytes(".key.proof.R"), (Point)), sx.readUint(".key.proof.z"));
        Point memory pk = abi.decode(sx.readBytes(".key.pk"), (Point));
        bytes32 kctx = sx.readBytes32(".key.ctx");
        Point[] memory none = new Point[](0);
        _require(
            SigmaVerifier(rec.sigma).verifyKey(kctx, pk, kp, none), "SigmaVerifier rejects the key fixture"
        );
        _require(
            !SigmaVerifier(rec.sigma).verifyKey(kctx ^ bytes32(uint256(1)), pk, kp, none),
            "SigmaVerifier: other ctx accepted"
        );
        console2.log("verifiers accept the client fixtures and reject them changed");
    }

    // ------------------------------------------------------------------ 4. card table

    function _checkCardTable() internal {
        CardTable table = CardTable(rec.cardTable);
        for (uint256 k = 1; k <= 52; ++k) {
            _require(table.idOf(TestG1.mulG(k)) == k, string.concat("CardTable: card ", vm.toString(k)));
        }
        _require(table.idOf(TestG1.O()) == 0, "CardTable: identity is not a card");
    }

    // ------------------------------------------------------------------ 5. smoke

    function _smoke() internal {
        TrustPoker core = TrustPoker(rec.core);
        bool join = vm.envOr("SMOKE_JOIN", false);
        uint256[2] memory keys = [vm.deriveKey(ANVIL_MNEMONIC, 3), vm.deriveKey(ANVIL_MNEMONIC, 4)];
        address[2] memory owners = [vm.addr(keys[0]), vm.addr(keys[1])];
        broadcastSmoke = vm.envOr("SMOKE_BROADCAST", false);

        uint256 expected = core.nextTableId();
        TableParams memory p = _headsUpParams();
        _as(owners[0], keys[0]);
        uint256 tid = core.createTable(p, _noGrant(), "");
        _end();
        _require(tid == expected, "createTable: unexpected table id");
        TableView memory tv = core.tableView(tid);
        _require(tv.params.maxSeats == 2 && tv.params.bigBlind == 10, "tableView: params");
        _require(tv.params.bond == 100, "tableView: default bond (10 x BB) not resolved");
        // Every table records its creator (the owner wallet) as its host.
        _require(
            tv.host == owners[0] && tv.handId == 0, "tableView: the creator is not the host, or a hand exists"
        );
        _require(tv.seats[0].status == SeatStatus.Empty && tv.seats[1].status == SeatStatus.Empty, "seats");
        console2.log("smoke: table created and viewed, id", tid);
        if (!join) {
            console2.log("smoke: SMOKE_JOIN not set, joins skipped (view-level smoke only)");
            return;
        }

        for (uint256 i = 0; i < 2; ++i) {
            _join(core, tid, i, owners[i], keys[i]);
        }
        tv = core.tableView(tid);
        for (uint256 i = 0; i < 2; ++i) {
            _require(tv.seats[i].status == SeatStatus.Ready, "join: seat not ready");
            _require(tv.seats[i].owner == owners[i], "join: owner");
        }
        console2.log("smoke: two joins");

        _as(owners[0], keys[0]);
        core.startHand(tid);
        _end();
        HandView memory h = core.handView(tid);
        _require(h.state == HandState.KeyGen, "startHand: not in KeyGen");
        Point memory sum;
        for (uint256 i = 0; i < 2; ++i) {
            uint256 sk = TestG1.scalar(abi.encode("smoke-hand", tid, h.handId, i));
            bytes32 ctx = keccak256(
                abi.encode(Ctx.DOMAIN_HAND, block.chainid, rec.core, tid, h.handId, uint8(i), owners[i])
            );
            KeyProof memory kp = SigmaProver.proveKey(ctx, sk, TestG1.scalar(abi.encode("smoke-nonce", ctx)));
            Point memory pk = TestG1.mulG(sk);
            sum = G1.add(sum, pk);
            _as(owners[i], keys[i]);
            core.submitKey(tid, pk, _noEscrow(), kp);
            _end();
        }
        h = core.handView(tid);
        _require(h.state == HandState.Shuffle, "submitKey: hand did not reach Shuffle");
        _require(TestG1.eq(h.J, sum), "submitKey: J != pk_0 + pk_1");
        console2.log("smoke: hand started, two real hand keys accepted, state Shuffle");
    }

    function _join(TrustPoker core, uint256 tid, uint256 i, address owner, uint256 key) internal {
        uint128 buyIn = 500;
        uint256 chips = uint256(buyIn) + core.tableView(tid).params.bond;
        uint256 value = chips * TokenBank(rec.bank).UNIT();
        if (!broadcastSmoke) _fund(owner, value); // simulation on a fork
        _as(owner, key);
        // Rehearsal with TestDollar code at the token address: the players mint their dollars.
        if (broadcastSmoke && vm.envOr("SMOKE_MINT", false)) TestDollar(rec.token).mint(owner, value);
        TestDollar(rec.token).approve(rec.bank, value);
        TokenBank(rec.bank).deposit(chips);
        _end();
        // The seat key (protocol §4.2) with its `seat`-domain proof, computed outside the broadcast.
        uint256 encSk = TestG1.scalar(abi.encode("smoke-seat", tid, i));
        bytes32 ctx =
            keccak256(abi.encode(Ctx.DOMAIN_SEAT, block.chainid, rec.core, tid, uint64(0), uint8(i), owner));
        KeyProof memory kp =
            SigmaProver.proveKey(ctx, encSk, TestG1.scalar(abi.encode("smoke-seat-nonce", ctx)));
        Point memory encPk = TestG1.mulG(encSk);
        _as(owner, key);
        core.join(tid, uint8(i), buyIn, BotKind.None, encPk, kp, "", _noGrant(), "");
        _end();
    }

    function _noEscrow() internal pure returns (KeyEscrow memory e) {}

    /// @dev Simulation only: gives `owner` `value` more dollar tokens by writing the token's
    ///      balance slot, or with `MONEY_SHARES_NATIVE=true` (a token that mirrors the native
    ///      balance) by `vm.deal`.
    function _fund(address owner, uint256 value) internal {
        IDollarToken t = IDollarToken(rec.token);
        uint256 want = t.balanceOf(owner) + value;
        if (vm.envOr("MONEY_SHARES_NATIVE", false)) {
            uint8 d = t.decimals();
            vm.deal(owner, owner.balance + (d < 18 ? value * 10 ** (18 - uint256(d)) : value));
        } else {
            store.target(rec.token).sig("balanceOf(address)").with_key(owner).checked_write(want);
        }
        _require(t.balanceOf(owner) >= want, "smoke: cannot fund the player with the dollar token");
    }

    /// @dev Simulation: prank as `who`. Broadcast (rehearsal): sign with `key`, whose address
    ///      must be `who`.
    function _as(address who, uint256 key) internal {
        if (broadcastSmoke) {
            _require(vm.addr(key) == who, "smoke broadcast: owner is not the anvil dev account");
            vm.startBroadcast(key);
        } else {
            vm.startPrank(who);
        }
    }

    function _end() internal {
        if (broadcastSmoke) vm.stopBroadcast();
        else vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    function _require(bool ok, string memory what) internal {
        require(ok, string.concat("CheckDeployment: ", what));
        ++checks;
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
