# Trust Poker — instructions for AI assistants

Fully on-chain No-Limit Texas Hold'em with mental-poker cryptography (ElGamal on BLS12-381 G1, transparent Σ-protocols and a Bayer–Groth shuffle argument verified with the EIP-2537 precompiles; current version: `docs/PROTOCOL.md`). No server, no dealer, no admin.

## Read first

| File | Role |
|---|---|
| `docs/PROTOCOL.md` | **Normative rules.** Source of truth for behaviour |
| `docs/ARCHITECTURE.md` | Contract design, storage, obligation engine, test architecture |
| `docs/THREAT_MODEL.md` | Security assumptions and guarantees |
| `docs/BOARD_KEY.md` | Security argument for the board key of a resilient hand; requirements on contract and client |
| `docs/TEST_UI.md` | Manual-testing web UI |
| `docs/CLIENT.md` | Beta client (web + desktop) |
| `docs/DEPLOYMENT.md` | Deployments to any network (profiles in `networks/`), per-network facts |
| `contracts/src/interfaces/` | External API (`ITrustPoker`, `IBank`, shared types) |

If code needs behaviour the protocol does not define, or contradicts it: stop, update `docs/PROTOCOL.md` (bump the version, add a row to §16), then implement. Never let code and spec diverge silently.

## Commands

```bash
make tools          # pinned Foundry and Node into .tools/bin
export PATH="$PWD/.tools/bin:$PATH"
git submodule update --init --recursive
make test           # contracts + client core unit tests
```

Details: `Makefile`, `client/core/README.md`.

## Rules

- **Language:** all files (docs, comments, commit messages) in English. Only the app's UI translations (`app/src/i18n/`) and test data are in other languages.
- **No privileged roles:** no owner, admin, setters of dependencies, proxies, `selfdestruct`, or functions that let an external address change chips. Dependencies are constructor immutables. The bank's treasury (protocol §10.4) is not a role: an immutable, public address that only receives unreceivable penalties and lost frozen amounts and has no function other addresses lack.
- **Every state change** is either the caller's own obligation, the caller's own seat, or a permissionless trigger whose effect depends only on state (`docs/ARCHITECTURE.md` §7).
- **Deadlines** are armed only by the contract on state transitions (protocol §13 inv. 3).
- **Tests:** scenario tests carry the protocol §15 ID in the name (`test_D3_...`). Every bug fix gets a regression test. Keep `forge snapshot` up to date.
- **Gas:** every transaction < 10M gas at 9 seats; every contract < 24 KB (`forge build --sizes`).
- **Versions:** use the latest stable releases; re-check online before changing a dependency or the toolchain and record in `docs/ARCHITECTURE.md` §11. Never use pre-releases.
- **External facts:** never rely on memory for external services or resources (RPC endpoints, chain parameters, faucets, explorers, APIs, library versions, docs URLs). Always verify them online from the official source first and cite it.
- **Third-party code** enters only as a declared dependency (git submodule or pinned npm package) listed in `NOTICE`. Never copy code from other projects into the source tree.
- **License:** MIT OR Apache-2.0 (`LICENSE-MIT`, `LICENSE-APACHE`). New files carry `SPDX-License-Identifier: MIT OR Apache-2.0`. Dependencies must be compatible with it: no GPL/AGPL.
- **Docs describe the current state.** No version history, "owner request" notes or stage logs in docs or in new code comments; the changelog lives only in `docs/PROTOCOL.md` §16.
- **Networks:** never deploy, send transactions, or use funds on any public network without the user's explicit permission. Local `anvil` is fine.
- **Public repository.** Only the owner changes its visibility. Write everything as if it were public: never commit private keys, RPC or API keys, personal data or private infrastructure details (server addresses, whose test accounts are whose). Keys live in `~/.config/trust-poker/<id>.env`, outside the repo. `old/` (gitignored) holds material moved out of the repository; never commit it.
- **Commits:** only when the user asks; small, focused; message body explains why.
