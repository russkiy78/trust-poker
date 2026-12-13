# Trust Poker — deployments

How Trust Poker is deployed to a network, what it costs and how it is checked. Every network is described by a profile, `networks/<id>.json` (`docs/ARCHITECTURE.md` §13); one script deploys to any of them, and `networks/index.json` names the network the published beta runs on. Contract design: `docs/ARCHITECTURE.md` §2.

Deployments use `TokenBank` (chips bought for the network's test-network dollar token, PROTOCOL §3.1); `scripts/deploy-network.sh` refuses a profile that is not a test network. The chain must have the EIP-2537 BLS12-381 precompiles (Prague): the `ShuffleVerifier` constructor hashes its commitment key to the curve with `MAP_FP_TO_G1`, and every proof check is a `G1MSM` call.

Part A is the same for every network; Part B records each network's facts and its current deployment.

---

# Part A — any network

## A1. Networks

| Profile | Chain id | Gas token | Dollar token (bank) | Deployment |
|---|---|---|---|---|
| `plasma-testnet` (**beta**, `networks/index.json`) | 9746 | XPL | Circle USDC `0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D` (6 decimals, EIP-2612) | protocol v2.3 (§B1) |
| `anvil` | 31337 | ETH (anvil) | the `TestDollar` that `Deploy.s.sol` deploys | local only (`web/scripts/dev.sh`, e2e tests) |

Adding a network: write `networks/<id>.json` from the official sources (every fact verified online and cited in `verified`), check it (`node scripts/lib/networks.mjs check <id>`), add its explorer and faucets to the desktop link allow-list (`desktop/adapter/index.ts`, `desktop/src-tauri/capabilities/main.json`; a test enforces it), rehearse, dry-run, deploy, then switch `networks/index.json`. Requirements on the chain: `docs/ARCHITECTURE.md` §12.

## A2. What is deployed

`contracts/script/DeployNetwork.s.sol` deploys exactly the contract set of the local `Deploy.s.sol` (both use `DeployBase.sol`). It refuses a chain id other than the profile's and a profile that is not a test network, takes the deployer key from `DEPLOYER_PRIVATE_KEY` and the treasury from `TREASURY_ADDRESS` in the environment, and the dollar token from the profile. The treasury receives only a penalty nobody can receive and a frozen amount that must reach no player (PROTOCOL §10.4); it is immutable and public and must not be the deployer. There is nothing to configure after deployment: no owner, no setters, every dependency (the token included) is a constructor immutable.

14 transactions, in this order; gas as deployed on Plasma Testnet (`contracts/deployments/plasma-testnet.json`):

| # | Contract | How | Gas |
|---|---|---|---|
| 1–8 | `PrepLib`, `ViewLib`, `SettlementLib`, `ComplaintLib`, `RedealLib`, `SeatsLib`, `HandLib`, `CryptoLib` | the core's linked libraries, deployed by forge through the CREATE2 deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` | 1,578,417 – 4,204,786 each, 25,522,792 together |
| 9 | `SigmaVerifier` (key, share, re-encryption, blinding and complaint proofs) | CREATE | 1,739,179 |
| 10 | `ShuffleVerifier` (Bayer–Groth; its constructor hashes the 53 commitment-key generators to the curve and stores them with SSTORE2) | CREATE | 3,905,418 |
| 11 | `CardTable` | CREATE | 2,211,049 |
| 12 | `TokenBank(core = predicted address, treasury, token)` | CREATE | 862,222 |
| 13 | `TrustPoker(bank, cardTable, sigmaVerifier, shuffleVerifier)` | CREATE, must land at the predicted address | 4,109,213 |
| 14 | `TableChat(core)` (the table chat of `docs/CLIENT.md` §4.4; events only, no storage) | CREATE | 389,077 |
| | **Total** | | **38,738,950** |

Every transaction is below the EIP-7825 per-transaction cap of 2^24 (16,777,216) gas; the largest is `RedealLib`, 4.20M.

## A3. Steps

Prerequisites:
- `make tools` (Foundry, Node) and `make deps`. The smoke's Σ proofs are made inside `CheckDeployment`; nothing else needs building.
- Keys: `bash scripts/new-testnet-keys.sh <id> [players=3] [file]` writes `~/.config/trust-poker/<id>.env` (mode 600; `NETWORK_ID`, `DEPLOYER_*`, `TREASURY_*`, `PLAYER1..n`, a commented `RPC_URL` line for a private endpoint), refuses to overwrite an existing file and prints only the addresses and the profile's faucets. Fund the deployer with the gas token; `TREASURY_ADDRESS` must not be the deployer. The scripts read the file from that path (`NETWORK_ENV_FILE` overrides it).
- Commit first: `--yes` refuses while `contracts/` (outside `contracts/deployments/`) has uncommitted changes (`--allow-dirty` overrides), so that the recorded commit is the deployed source.
- Source verification (A8): an Etherscan API v2 key, `ETHERSCAN_API_KEY`, from the environment or from `~/.config/trust-poker/etherscan.env` (mode 600; `ETHERSCAN_ENV_FILE` overrides the path). Without it the sources go to Sourcify only.

```bash
bash scripts/deploy-network.sh <id> --rehearse   # whole flow on a local node with the profile's chain id (A4)
bash scripts/deploy-network.sh <id>              # dry run against the network: nothing is sent
bash scripts/deploy-network.sh <id> --yes        # broadcast, record, check, publish the sources (A8)
git add contracts/deployments/<id>.json          # the record is committed
bash scripts/deploy-network.sh <id> --check      # any time later: read-only checks, bytecode included
bash scripts/deploy-names.sh <id> [--yes]        # the nickname registry (independent of the core; A8 with --names)
```

The dry run reads the env file (`set -a`; the key reaches forge through the environment only, never a command line), checks the chain id and that the dollar token has code, shows balance, nonce, fees and the expected cost, and simulates the deployment on a fork of the live chain. Fees follow the profile: `maxFeePerGas = max(fees.minMaxFeePerGasWei, 2 × base fee) + fees.priorityFeeWei` (overrides: `TIP_WEI`, `MAX_FEE_WEI`); a value below the profile's floor or below base fee + tip is refused. `--yes` refuses to replace an existing record (`git mv` it to `<id>-vN.json` first), refuses a balance below 50M gas × maxFeePerGas (the dry run only warns), broadcasts one confirmed transaction after another (`--slow`), writes the record from forge's broadcast log (`contracts/script/net/record-deployment.mjs`, A6), runs the post-deploy checks (A5) and publishes the sources (A8). If the broadcast stops midway nothing is recorded; run `--yes` again: libraries already deployed through CREATE2 are reused at the same address, the other contracts are deployed again.

`deploy-names.sh` deploys `contracts/src/NameRegistry.sol` (nicknames, `docs/CLIENT.md` §4.2; the core never reads it) to a test network with the same fee formula and writes `contracts/deployments/<id>-names.json` (`chainId`, `deployer`, `registry`, `startBlock`, `commit`). Without `--yes` it only simulates; `--yes` refuses an existing record and uncommitted changes to `NameRegistry.sol` or `DeployNames.s.sol`, and after the deployment publishes the sources (`verify-deployment.sh <id> --names`, A8).

## A4. Rehearsal

`--rehearse` starts a local node with the profile's chain id on port 8547 (`REHEARSAL_PORT`), `anvil --hardfork <tooling.hardfork>`, and places the runtime code of `contracts/src/dev/TestDollar.sol` at the dollar token's address (`anvil_setCode`), so the smoke players can mint dollars. The deployer is anvil dev account 0, the treasury dev account 9; the record goes to `contracts/deployments/<id>-rehearsal.json` (git-ignored), the broadcast logs to a temporary directory (kept, with the node's log, if the run fails). The checks then run twice: with real transactions (anvil dev accounts 3 and 4 buy chips with `approve` + `deposit`, join, start a hand and submit hand keys with real Σ proofs; their gas is printed) and as the read-only simulation that `--yes` and `--check` use. Last, the bytecode is compared with the build of the commit (A8, `--check-only`).

## A5. Post-deploy checks

`contracts/script/CheckDeployment.s.sol` reads the record and checks it (165 assertions with the broadcast smoke of the rehearsal, 159 in the simulation). Without `--broadcast` forge runs it on a local fork of the chain: the state comes from the chain, the execution (precompiles included) is forge's, and nothing is sent; the table the smoke creates never exists on chain.
1. **Code** at every recorded address: core, bank, dollar token, card table, table chat, both verifiers, every library.
2. **Wiring:** `bank.core() == core`, `bank.token()` is the recorded token and the profile's (`EXPECT_MONEY_TOKEN`), one chip is 0.01 of it (`UNIT == 10^(decimals − 2)`), `bank.treasury()`, `core.bank()`, `core.cardTable()`, `core.sigmaVerifier()`, `core.shuffleVerifier()`, `tableChat.core()`, the EIP-712 domain, and the core's runtime code embeds every dependency address.
3. **Precompiles and verifiers:** EIP-2537 `G1ADD`, `G1MSM` (including its subgroup check) and `MAP_FP_TO_G1` (an RFC 9380 test vector) answer correctly; the shuffle verifier's commitment key, which its constructor computed on chain, equals the hash-to-curve of PROTOCOL §2.6 recomputed by the script; both verifiers accept the client library's fixture proofs (`contracts/test/fixtures/sigma/`) and reject them with another context; the shuffle verification's gas is logged.
4. **CardTable:** `idOf` maps the 52 card points to 1..52 and the identity to 0.
5. **Smoke:** a public heads-up table is created and viewed (default bond resolved, the creator recorded as host); with `SMOKE_JOIN=true` (set by `deploy-network.sh`) two players buy chips and join, a hand starts, both submit hand keys with real Σ proofs made inside the script for the exact chain id, core and table (fixed test secrets), and the hand reaches `Shuffle` with J = pk_0 + pk_1. In the simulation the players get dollars by a storage write (or `vm.deal` where the token is the native balance, `money.sharesNativeBalance`).

## A6. Deployment record

`contracts/deployments/<id>.json` is committed. It keeps every key of `deployments/local.json` — `chainId`, `deployer`, `startBlock`, `core`, `bank`, `treasury`, `token`, `cardTable`, `tableChat`, `verifiers.sigma`, `verifiers.shuffle`, `tableId`, `eip712Name`, `eip712Version` — and adds `description`, `networkId`, `network`, `rpcUrl` (always the profile's public endpoint, never `RPC_URL`), `explorer`, `libraries`, `reusedLibraries`, `transactions` (contract, address, hash, block, gas used, effective gas price), `totals` (transactions, gas, the fee in the gas token), `source` (commit, dirty flag, tool), `deployedAt`, and after source verification `verification` (A8). `record-deployment.mjs` refuses a broadcast log with a failed or pending transaction, an unexpected or missing contract, or a second sender; the treasury and the token come from the bank's constructor arguments. `startBlock` is the first deployment block; clients scanning events from it page `eth_getLogs` by the profile's `rpc.logsBlockRange`.

The client's `config.json` is built from the profile and the records (`scripts/lib/networks.mjs`, `docs/CLIENT.md` §1). It refuses a record of another chain, a record whose token is not the profile's, a record without `verifiers.sigma`, `verifiers.shuffle` or `tableChat`, and a record of another core: the `libraries` of a network record must be exactly the core's external libraries in the sources (`contracts/src/core/<Name>Lib.sol`, `docs/ARCHITECTURE.md` §3), so an earlier core's record, or sources changed since the deployment, stop the build (a local record of `Deploy.s.sol` lists no libraries and comes from the sources). A nickname registry record of another chain is refused too. The bots refuse a record without the token or the verifiers, and a record of an earlier core (one whose `libraries` lack `RedealLib`).

## A7. Publishing the beta client and live checks

`scripts/publish-beta.sh` publishes the web app to the public build-only repository `russkiy78/trust-poker-beta`, served by GitHub Pages at `https://russkiy78.github.io/trust-poker-beta/`. Desktop builds bundle the same `config.json` (`desktop/scripts/beta-config.mjs`; both use `betaConfig` of `scripts/lib/networks.mjs`).

```bash
bash scripts/publish-beta.sh --dry-run          # build and show what would be pushed
bash scripts/publish-beta.sh                    # app + config.json of the beta network (networks/index.json)
bash scripts/publish-beta.sh --network <id>     # another profile and its records
bash scripts/publish-beta.sh --placeholder      # a holding page instead of the app
```

1. `config.json` first, from the profile and the records `contracts/deployments/<id>.json` and `<id>-names.json`; the script stops if they do not make a valid config (A6).
2. The app is built from a clean export of the committed HEAD (`app`, `client`, `desktop/adapter`); uncommitted changes there are reported and not published. The version shown is `desktop/scripts/version.mjs --web` (A9).
3. The build replaces `site/` in the public repository; the script writes the repository's Pages workflow (`scripts/publish/pages.yml`), commits (`site: v<version>, build <commit>, protocol v<x>`) and pushes over SSH. The workflow deploys `site/` and refuses symbolic links. The script needs push access to that repository over SSH; only build output leaves the machine, never keys or sources.

GitHub limits (GitHub Docs "Using custom workflows with GitHub Pages", actions/upload-pages-artifact README, checked 2026-11-30): the Pages artifact under 10 GB, sites up to 1 GB, a deployment times out after 10 minutes; release assets up to 2 GiB each. The workflow's actions are pinned by commit: checkout v7.0.1, configure-pages v6.0.0, upload-pages-artifact v5.0.0, deploy-pages v5.0.1 (the latest releases, checked 2026-12-04; `docs/ARCHITECTURE.md` §11).

Live hands on a deployed network send real testnet transactions:
- `bash client/core/scripts/live.sh [<id>]` (`client/core/src/live/network.live.ts`): PLAYER1 and PLAYER2 of the env file, funded from DEPLOYER where they lack gas or dollars (`LIVE_FUND_GAS`, `LIVE_FUND_MONEY`), play hand A with owner signatures to showdown, hand A2 prepared during hand A, and hand B through session keys with a preflop fold, then leave; proofs are computed in the process; a JSON report (`LIVE_LOG`) lists gas, fee and latency per transaction.
- `bash bots/scripts/live-smoke.sh` (`LIVE_NETWORK`, default the beta network): a scripted player opens a public heads-up table, the bots' fill daemon fills it, three hands.
- `node scripts/live-lobby.mjs` in `app/`: the built app with three built-in wallets (`~/.config/trust-poker/<id>-lobby.env`, PLAYER1..3) runs the wizard, a public table with a spectator, a private table joined by invite, a leave during a hand and a rotated invite.

## A8. Source verification

`CheckDeployment` (A5) shows that the recorded addresses hold code and are wired as expected; it cannot show that the code has no other function. `scripts/verify-deployment.sh <id>` closes that gap. It ties the code on chain to the commit the record names, and it publishes the sources, so that anyone can check the claim "no owner, no admin, no upgrade" without trusting the deployer.

```bash
bash scripts/verify-deployment.sh <id> --check-only   # bytecode comparison only: nothing published or written
bash scripts/verify-deployment.sh <id>                # compare, publish, write `verification` into the record
bash scripts/verify-deployment.sh <id> --names        # the nickname registry's record <id>-names.json
# options: --record <file> (a record other than contracts/deployments/<id>.json), --rpc-url <url>
```

1. **Build of the recorded commit.** `source.commit` is checked out into a temporary git worktree with its submodules and built with that commit's own `foundry.toml` (solc version and settings). A record made from a dirty tree (`source.dirty`) is refused: its sources are in no commit.
2. **Bytecode** (`contracts/script/net/verify-deployment.mjs`), for every transaction of the record:
   - the creation code sent on chain equals the build's with the recorded libraries linked: for a plain CREATE, input = initcode + constructor arguments, and the receipt's address is the recorded one; through the CREATE2 deployer (the libraries), input = salt + initcode, and the address derived from both is the recorded one;
   - the runtime code at the address equals the build's. Immutables are masked; they come from the constructor arguments checked above. A library must hold its own address.

   Equal code includes the CBOR metadata hash, which commits to every source file the contract imports. A changed comment therefore gives different code: the comparison is with the recorded commit, never with HEAD.
3. **Publishing** (not with `--check-only`): `forge verify-contract` with the exact compiler version, constructor arguments and library addresses. The sources go to Sourcify (no key) and to the network's explorer through Etherscan API v2 (`ETHERSCAN_API_KEY`, A3). Each publisher is used only if it lists the chain when the script runs (Sourcify `/chains`, Etherscan `/v2/chainlist`). Then both are asked for every contract's status. **Publishing makes the contract sources public.**
   - Libraries: the deployment links them after compiling, so the deployed metadata names no library addresses. Sourcify therefore gets none and links the placeholders itself, which gives an exact match; with the addresses it would compile them into the metadata and reach only `match`. The explorer's API needs them.
   - The explorer may already show sources that Sourcify verified, so the script asks each publisher for the status before it submits. Sourcify's plain lookup is cached for minutes after a verification; the script asks with `?fields=compilation`, which is not.
4. **Record:** `verification` = `checkedAt`, `commit`, `tool`, the publishers used, and per contract `bytecode` (`match`), `sourcify` (`exact_match`: bytecode and metadata equal; `match`: bytecode only) and `explorer` (`verified`).

The script exits non-zero when any code differs or any contract stays unverified. `deploy-network.sh` runs it: `--rehearse` and `--check` compare only, `--yes` publishes after the post-deploy checks (a failure there does not undo the deployment; rerun the script). A deployment from uncommitted sources skips it with a note.

The nickname registry (`--names`, run by `deploy-names.sh --yes`) goes through the same steps. Its record names the commit abbreviated (`commit`, resolved in this repository; `deploy-names.sh` refuses uncommitted registry sources) and lists no transaction: the registry's creation is found on chain as the contract creation by the record's `deployer` at or after `startBlock` (within 1,000 blocks) whose receipt names `registry`. `verification` is written into `<id>-names.json`.

## A9. Desktop releases

Installers for Windows and Linux are built by `.github/workflows/release.yml` on GitHub-hosted runners of the source repository and published from the developer's machine into the public build repository (`docs/CLIENT.md` §8, `desktop/README.md` "Releases"). The build matrix has no macOS jobs at present (its two macOS lines are commented out); `publish-release.sh` takes dmg files when a run has them.

```bash
node desktop/scripts/version.mjs --set auto        # X.Y kept, patch = commits in the history + 1 (CLIENT §8); `--set X.Y` starts a new minor
V=$(node desktop/scripts/version.mjs)              # prints the version; fails if the five files disagree
git commit -m "chore(desktop): version $V" desktop/package.json desktop/package-lock.json \
  desktop/src-tauri/Cargo.toml desktop/src-tauri/Cargo.lock desktop/src-tauri/tauri.conf.json
git push origin main
git tag -a "v$V" -m "Trust Poker $V" -m "- First change for players
- Second change"                                     # the body goes under the notes' "What's new" heading
git push origin "v$V"                               # starts the Release workflow
gh run watch "$(gh run list -w release.yml -L 1 --json databaseId -q '.[0].databaseId')"
bash scripts/publish-release.sh "v$V" --dry-run     # every check, prints the notes, uploads nothing
bash scripts/publish-release.sh "v$V"               # creates the release, updates the README download table
```

The workflow checks, before building, that the tag equals the app version and that the site's `config.json` names the core of the beta network's record; it publishes nothing: the installers are workflow artifacts, kept 14 days. `publish-release.sh` takes the newest Release run of the tagged commit that can supply the release (`scripts/lib/release-runs.mjs`; a run cancelled before its jobs started, such as the duplicate run of a re-pushed tag, is passed over; `--run <id>` names one) and requires that the tag is pushed and equal on origin, that the run built the tagged commit, that the version check and a build job succeeded and no job failed (a build job cancelled by hand only leaves its files out; the Windows and Linux installers are required, the macOS ones optional), that each file matches its build job's `SHA256SUMS`, that the public site plays on the same core, and that the release does not exist yet. After a redeploy the order is therefore: publish the site (A7), then tag.

`Actions → Release → Run workflow` builds any branch as a test (the site check only warns then); its artifacts can be published only under a tag that points at the same commit (`--run <id>`). Without CI, `make desktop-release` builds the Linux and cross-compiled Windows installers locally into `desktop/dist-release/`, and `publish-release.sh vX.Y.Z --dir desktop/dist-release` publishes them.

## A10. Treasury report

```bash
node scripts/treasury-status.mjs [network-id] [record.json ...] [--json] [--no-logs] [--no-price]
```

Read-only. For the network's current record (the beta network by default) and any further records of the same network named, such as retired deployments, it reads from each bank `treasury()` (checked against the record), `totalForfeited()`, the treasury's free balance, `totalLocked()` and `totalChips()`; it pages the banks' `Forfeited` and `Swept` events and the treasury's own `Deposited` and `Withdrawn` from the earliest start block with the profile's `rpc.logsBlockRange` (the sum of `Forfeited` must equal `totalForfeited()`, otherwise it warns). For the treasury's wallet it reports the gas token, the transactions sent, the dollar token, the gas its own bank transactions paid, and for each bank where it has a free balance the estimated gas and cost of withdrawing it, at the latest base fee plus the profile's priority fee. Forfeits and sweeps are what the treasury received (PROTOCOL §10.4); its free balance also holds whatever the address deposited or won as an ordinary player. `--no-logs` skips the event scan, `--no-price` the gas token's dollar price from the profile's `gasUsdFeeds`. RPC: `RPC_URL` first, then the profile's endpoints; a page an endpoint refuses goes to the next one.

---

# Part B — networks

## B1. Plasma Testnet (`networks/plasma-testnet.json`)

### Facts (verified 2026-12-01)

| Fact | Value | Source |
|---|---|---|
| Chain id | 9746 (mainnet beta: 9745) | docs.plasma.org testnet-details, connect-to-plasma; `eth_chainId` |
| RPC | Plasma's own `https://testnet-rpc.plasma.to` ("rate limited and not for production") and Tenderly's keyless public gateway `https://plasma-testnet.gateway.tenderly.co` (Tenderly is an official Plasma RPC partner; measured: same head, CORS `*`, `eth_getLogs` over 9,999 blocks, history, batches, no HTTP 429 at about 11 calls/s). Two independent operators, so the client's quorum check (THREAT_MODEL §4.5) works by default. The other partner providers (QuickNode, Alchemy, Chainstack) need an account; not used: dRPC (testnet on paid plans only), Tatum (`eth_getLogs` ≤ 100 blocks) | docs.plasma.org connect-to-plasma, rpc-providers; docs.tenderly.co rpc-reference |
| Explorer | `https://testnet.plasmascan.to` | docs.plasma.org connect-to-plasma |
| Gas token | XPL (18 decimals); paying gas in stablecoins is "in development" | same; network-fees |
| Consensus, blocks | PlasmaBFT, an implementation of Fast HotStuff; validator selection by Proof of Stake, rolled out in three phases: a small group of known validators at mainnet launch, then a larger set, then permissionless participation (the page marks staking and committee formation as under active development; read 2026-12-04). Blocks every 1 s (measured), `finalized` 2 blocks behind | docs.plasma.org/docs/plasma-chain/architecture/consensus; RPC |
| Fees | base fee 7 wei (measured), no floor; the profile tips 0.01 gwei | RPC |
| EVM | Prague level; MODEXP at EIP-2565 prices (probes); Multicall3 (`0xcA11…CA11`) and the CREATE2 deployer present. EIP-2537: the current deployment's `ShuffleVerifier` computed its commitment key on chain and it matches the recomputed one (A5), and every proof of the live hands below was verified on chain | RPC (`eth_call`, `eth_getCode`) |
| Dollar token | Circle USDC `0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D`, 6 decimals, EIP-2612 permit with domain `USDC` / `2` | developers.circle.com usdc-contract-addresses; `eth_call` |
| Faucets | USDC: faucet.circle.com ("Plasma Testnet", 20 USDC per address every 2 hours). XPL (third-party): OpenFaucet (proof-of-work in the browser, no account and no mainnet balance; 0.01–0.05 XPL per claim, per its page's configuration). Not in the profile: QuickNode (refuses addresses without a small Ethereum mainnet balance) | faucet.circle.com; docs.plasma.org faucets |
| RPC limits (measured) | single calls fine at 15 requests/s; a batch of 100 calls gets HTTP 429; `eth_getLogs` up to 10,000 blocks (20,000 → HTTP 413); open CORS. The profile's `rpc.requestsPerSecond` is 10, two thirds of the measured 15; Plasma's docs give no number (read 2026-12-03) | RPC; docs.plasma.org connect-to-plasma |
| Source verification (checked 2026-12-02) | The explorer runs on Etherscan: Etherscan API v2 lists "Plasma Testnet", chain id 9746, explorer `testnet.plasmascan.to`, API `api.etherscan.io/v2/api?chainid=9746`, free tier; an Etherscan API key is needed. The endpoint `testnet.plasmascan.to/api` that Plasma's guide names answers "Invalid API URL endpoint". Sourcify lists chain 9746 as supported (no key). Routescan answers "chain not supported" | `api.etherscan.io/v2/chainlist`; `sourcify.dev/server/chains`; docs.plasma.org guides/smart-contracts/verify-a-contract; requests to each API |

### Current deployment

Protocol v2.3, `contracts/deployments/plasma-testnet.json`: source commit `8cd93383dd84efc122201a33321f0b408643982d` (forge 1.10.1), deployer `0xe4785763ba397cb0B564C0a863FE3c7c570136b5`, start block 41164186, deployed 2026-12-11 15:11:47 UTC; 14 transactions, 41,469,443 gas, 0.000415 XPL.

| Contract | Address |
|---|---|
| `TrustPoker` (core) | `0xD8a44C3032EB92f535ddFA9d2E8B171158017621` |
| `TokenBank` (dollar token: Circle USDC `0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D`) | `0x818a340c655149a425bEB855192B4aB7BcBb740e` |
| Treasury (receives only unreceivable penalties and lost frozen amounts, PROTOCOL §10.4) | `0x68483fDF9BE189D48e4af712DB6b7842E85023BD` |
| `SigmaVerifier` | `0x2Dd4B11770A73343EAD94B66Dfd0378026690906` |
| `ShuffleVerifier` | `0xe2b0955D42f57e39545138676c22F7d8518046c0` |
| `CardTable` | `0x5cE710DdC8320382A3C453a9Cf5A4472B5eB3cA9` |
| `TableChat` | `0x2C5c08403744b1A47690DBD5EF6E760F6A0BfF8A` |
| `PrepLib` | `0xe0Ea90a85BB9eAD6Cf1DfE0101a7625a20632fF9` |
| `ViewLib` | `0x74B146111C0D96ff88E0d69C88DCb225E4B28be0` |
| `SettlementLib` | `0x554Bf5a907A200Ff8febc176531FbF366dd012b0` |
| `ComplaintLib` | `0x172da8a7484219b22250407F715F8b8291890d18` |
| `RedealLib` | `0x622A81F0caCF805c3BCb8aC22263aDc05d642DA2` |
| `SeatsLib` | `0x814fAaEca16d227139b1E965533cC3e9b0837365` |
| `HandLib` | `0x447b18C0A51D402C5D1Acf5340b28Fb69C81bd57` |
| `CryptoLib` | `0xA4111B34ce52E96319566E65Fe3f75B6fC072A6e` |
| `NameRegistry` (`plasma-testnet-names.json`: start block 40292738, commit `d7556b0e4e86`) | `0x78715489d6beAAFcBDf5A494999aCe1Af45E13e8` |

Checks: the rehearsal on anvil passed 165 assertions with the broadcast smoke and 159 simulated; after the broadcast the 159 post-deploy checks passed (A5, simulated smoke). Source verification (A8, 2026-12-11): creation and runtime code of all 14 contracts equal the build of `8cd9338`; all 14 are `exact_match` on Sourcify and verified on testnet.plasmascan.to. The `NameRegistry` (2026-12-04, `--names`): creation and runtime code equal the build of `d7556b0`; `exact_match` on Sourcify, verified on testnet.plasmascan.to. The commit `d7556b0` is not in this repository's history, so `verify-deployment.sh` cannot rebuild that record here; its sources and compiler metadata are public on Sourcify (exact match) and on the explorer.

### Live checks

`bash client/core/scripts/live.sh plasma-testnet` (A7) on table #1 of the current core, 2026-12-11: hand A to showdown in 55.2 s, hand A2 prepared during hand A (4 transactions, 12.8 s) and played in 48.7 s, hand B with session keys and a preflop fold in 22.1 s, then both players left; 70 transactions, 30,983,926 gas, 0.000310 XPL, no failed attempt. At the testnet's fees a heads-up hand costs both players together about 0.0001 XPL.

The live run is heads-up, so its hands are strict, and it has no failure in it. A new deck after a community failure and the designated contender, and at resilient tables the board key escrow, a complaint, the recovery of a failed seat and its late shares, are run with real proofs by the client's e2e tests on anvil (`client/core/src/e2e/redeal.e2e.test.ts`, scenarios R1, R12, R13; `client/core/src/e2e/resilient.e2e.test.ts`, scenarios V1, V2, V11, V14, E1) and by the contract tests; the pot penalty's tiers and freeze by the contract tests (M1–M19).
