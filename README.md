# Trust Poker

Fully on-chain No-Limit Texas Hold'em for 2 to 9 players with no dealer, server or operator. The players
shuffle and deal the cards themselves with mental-poker cryptography: ElGamal encryption on the BLS12-381
curve, transparent Σ-protocols and a Bayer–Groth shuffle argument, verified on chain with the EIP-2537
precompiles. Smart contracts enforce every rule: betting, deadlines, penalties for players who stop
cooperating, and settlement. The contracts have no owner, no administrator, no upgrade path and no function
that lets anyone move another player's chips.

No trusted third party: nobody outside the table receives a chip. There is no fee, no rake and no treasury;
penalties go to the other players of the hand (back to the payers if every player failed), and a frozen
amount that is lost is burned. The developers have the rights of any player. What remains to trust is the
network, the dollar token's issuer and the client you run, which is open source
([`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) §3).

![A six-player table in the Trust Poker app: the flop is open, two players are all-in and it is your turn](docs/images/table.png)

## Status

- Protocol: [`docs/PROTOCOL.md`](docs/PROTOCOL.md) v2.5.
- Public beta on Plasma Testnet, played for test USDC (one chip = $0.01): web app and desktop installers at
  https://github.com/russkiy78/trust-poker-beta. Contract addresses: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)
  §B1 and [`contracts/deployments/`](contracts/deployments/).
- The same app plays for real dollars (USDT0) on Plasma once the contracts are deployed there: a switch between
  test and real money, test money by default ([`docs/CLIENT.md`](docs/CLIENT.md) §1.1,
  [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) §B2).
- License: MIT or Apache-2.0, at your option ([`LICENSE-MIT`](LICENSE-MIT), [`LICENSE-APACHE`](LICENSE-APACHE));
  third-party code in [`NOTICE`](NOTICE).

## How a hand works

1. Every player of the hand publishes a hand key; the joint key encrypts the deck.
2. The players shuffle and re-encrypt the deck in turn, each with a proof that the output is a permutation of
   the input. One honest shuffler makes the order unknown to everybody.
3. Cards are opened with decryption shares, each with a proof. A player's hole cards stay encrypted to
   everyone else; community cards are opened for all.
4. Betting follows the usual no-limit rules; a player who misses a betting deadline checks or folds. A
   player who withholds a cryptographic step pays a penalty that compensates the others: before the deal the
   hand is cancelled; later the offender is folded and the others finish the hand, with a new deck that
   leaves out the cards in play when a community card can no longer be opened.
5. At showdown the contract ranks the hands and pays the pots from the bank.

The next hand is prepared during the current one. Details: [`docs/PROTOCOL.md`](docs/PROTOCOL.md).

## Documentation

| Document | Contents |
|---|---|
| [`docs/PROTOCOL.md`](docs/PROTOCOL.md) | Protocol specification (normative): proofs, table, hand states, betting, failures, settlement, invariants, scenario matrix |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Contract architecture, storage, obligation engine, testing, gas, toolchain, network profiles |
| [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) | Assets, assumptions, adversaries, mitigations, residual risks |
| [`docs/BOARD_KEY.md`](docs/BOARD_KEY.md) | Why the key escrow of a resilient hand opens no hole card: the argument and what it requires of contract and client |
| [`docs/CLIENT.md`](docs/CLIENT.md) | Beta client specification (web and desktop) |
| [`docs/TEST_UI.md`](docs/TEST_UI.md) | Developer test UI specification |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | Deploying to a network, facts and deployments per network |
| [`docs/TESTER_GUIDE.md`](docs/TESTER_GUIDE.md) | Guide for beta players |
| [`docs/references/`](docs/references/) | External documents the protocol relies on (papers, EIPs, RFC 9380) |

## Repository layout

| Path | Contents |
|---|---|
| `contracts/` | Solidity (Foundry): core `TrustPoker` and its libraries, Σ and shuffle verifiers, `TokenBank`, `TableChat`, `NameRegistry`, tests, deploy scripts, deployment records |
| `client/core/` | Framework-free TypeScript library: BLS12-381 protocol and provers, chain access, hand automation, session keys, chat |
| `app/` | Beta client (React), for the browser and the desktop shell |
| `desktop/` | Desktop shell (Tauri 2): wallet storage, close guard, allow-listed links |
| `web/` | Developer test UI for manual testing on a local chain |
| `bots/` | Bot players for testing tables |
| `networks/` | Network profiles (chain, RPCs, dollar token, fees, where to get tokens); `index.json` names the networks for test and for real money |
| `scripts/` | Toolchain installers, network-profile library, deploy, source verification and publish scripts |
| `docs/` | Specifications and documentation (above) |

## Build and test

Linux x86-64 (the tool hashes are pinned for that platform).

```bash
make tools                          # pinned Foundry and Node into .tools/bin
export PATH="$PWD/.tools/bin:$PATH"
make deps                           # git submodules + client/core npm packages
make build                          # forge build
make test                           # contract tests and client-core unit tests
make dev                            # local anvil chain + deployment + developer test UI
```

Further checks (the same as CI, `.github/workflows/ci.yml`):

```bash
cd contracts
forge build --sizes && bash script/check-sizes.sh     # every contract < 24,576 bytes
forge fmt --check
FOUNDRY_PROFILE=ci forge test                          # more fuzz and invariant runs
FOUNDRY_PROFILE=gas forge test                         # real proofs, every transaction < 10M gas at 9 seats
bash script/check-scenarios.sh 6                       # every scenario of PROTOCOL §15 has its test
node script/gen-card-table.mjs --check                 # generated CardTable.sol is up to date
```

Clients: `npm ci && npm run typecheck && npm test` in `client/core`, `app`, `web` and `bots` (install
`client/core` first). Desktop: `make rust` and `make desktop-test`.

## Third-party code

Only as declared dependencies (git submodules, pinned npm packages and crates), listed in [`NOTICE`](NOTICE).
