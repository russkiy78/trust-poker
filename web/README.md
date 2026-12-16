# Trust Poker — manual-testing web UI

Developer tool for playing real hands against the contracts on a local anvil, several
browser tabs acting as different players. Specification: `docs/TEST_UI.md`. Protocol:
`docs/PROTOCOL.md` v2.5 (Σ-protocols and a Bayer–Groth shuffle on BLS12-381; no trusted setup,
no ZK artifacts).

> **TEST ONLY.** The ten anvil dev private keys are embedded. Local anvil (chain 31337) only.

## Start

```bash
export PATH=<repo>/.tools/bin:$PATH     # Node 26.15.0, forge/anvil 1.10.1 (make tools)
(cd client/core && npm ci) && (cd web && npm ci)
make dev                                # = bash web/scripts/dev.sh
```

`scripts/dev.sh`:

1. starts `anvil` on `127.0.0.1:8545` (chain id 31337, hardfork Prague for the BLS12-381
   precompiles of EIP-2537; a block every second besides one per transaction, for the
   designated contender's draw of PROTOCOL §6.11; fails if the port is taken);
2. `forge build` in `contracts/` and copies the ABIs into `client/core/src/chain/abi/`;
3. `forge script script/Deploy.s.sol --broadcast` with `CREATE_TABLE=true` (anvil key 0):
   `TestDollar` (the local dollar token, 6 decimals, anyone may `mint`), verifiers, `CardTable`,
   `TokenBank` bound to it, core, `TableChat`, and **table #1** (public heads-up, SB 5 / BB 10,
   buy-in 100–2000, bond 100). The script writes `contracts/deployments/local.json`. Chips are
   bought with `TestDollar` (one chip = 0.01 of it); gas is anvil's ETH;
4. `client/core/scripts/write-deployment.mjs` checks that file against the chain (code at core
   and bank, `bank.core() == core`, `bank.token()`, the core's `sigmaVerifier()` /
   `shuffleVerifier()` are the recorded ones) and writes `public/deployment.json` (with `token`
   and the `anvil` network profile as `network`). Without a deploy script the UI runs on
   **mock data**;
5. starts Vite on `http://127.0.0.1:5173`. Ctrl-C stops anvil too.

Env: `ANVIL_PORT`, `VITE_PORT`, `SKIP_DEPLOY=1`, `SKIP_FORGE_BUILD=1`, `NO_VITE=1`,
`CONTRACTS_DIR=<foundry project>` (deploy from another checkout, e.g. a snapshot of a commit
while `contracts/` is being edited). Run one instance at a time: anvil and the dev server use
fixed ports (`strictPort`), and every run rewrites `public/deployment.json`.

Open several tabs; pick a different **Identity** (Player 1…10 = anvil accounts 0…9) in
each. The choice is kept in `sessionStorage`, so a reload keeps the player.

## Scripts

| Command | |
|---|---|
| `npm run dev` | Vite only (expects anvil + `public/deployment.json`, or runs on mock data) |
| `npm run build` / `npm run preview` | Production bundle into `dist/` / serve it on `127.0.0.1:4173` |
| `npm run typecheck` | `tsc --noEmit` (TypeScript 7) |
| `npm test` | Runs the tests of `client/core` (the code under test lives there): `unit`; `e2e` is skipped without a deployment |
| `npm run test:e2e` | `client/core/scripts/e2e.sh`: throwaway anvil (Prague) + `Deploy.s.sol` + TEST_UI §10 rows 1–9, a seat recovered at a resilient table, a new deck after a community failure at a strict one, session keys, prepared hands, all with real proofs, headless in Node. `CONTRACTS_DIR`, `E2E_VERBOSE=1` |
| `npm run test:ui` | `scripts/ui-checklist.mjs`: TEST_UI §10 rows 1–9 through the real UI in two headless Chrome tabs against a running `make dev` (it plays on that chain). `--url`, `--table`, `--players 1,2`, `--rows 1,7`, `--headed`; `CHROME=<path>` |
| `npm run abi` / `abi:check` | Copy ABIs from `contracts/out/` (run `forge build` first) / check they are current |

## Layout

The client code lives in [`client/core`](../client/core/README.md) (`@trust-poker/core`, consumed
here through `"file:../client/core"` and its Vite plugin); `web/` holds only the test UI.

| Path | |
|---|---|
| `src/main.tsx`, `src/styles.css`, `index.html` | Entry point and plain styles |
| `src/ui/` | React screens: header + identity switcher (`App.tsx`, `env.tsx`), lobby (`Lobby.tsx`), table (`TablePage.tsx`), developer panel (`DevPanel.tsx`), log (`LogView.tsx`, `log.ts`); `hooks.ts` = the reference client loop (snapshot polling, private state, escrow shares, the input decks of shuffle rounds and of a new deck's rounds, automation with pending-until-covered bookkeeping) |
| `scripts/dev.sh` | anvil + deploy + `deployment.json` + Vite |
| `scripts/ui-checklist.mjs` | TEST_UI §10 rows 1–9 through the UI in two headless Chrome tabs |
| `vite.config.ts` | `trustPokerCore()` from `@trust-poker/core/vite` |

## Prover

Every proof is a Σ-protocol or the Bayer–Groth shuffle argument on BLS12-381, computed with
`@noble/curves` by `client/core`: nothing is downloaded and there is no setup. The jobs that take
noticeable time — `shufflePrep` and `shuffle` (a shuffle round, also a round of a new deck),
`shares` (a share batch), `escrow` (a resilient hand key's escrow, PROTOCOL §6.13), `reencrypt`
(the own hole cards under a new deck's key), `blinds` and `openings` (the new deck's exclusion) —
run in the tab's prover worker (`WorkerProver`, warmed up when the page loads); key and complaint
proofs are made in place. *My secrets* in the developer panel shows the seat key and each
received escrow share with its `P_ij` check and the hash against the core's `escrowHash`; an
escrow to this seat that fails the check is complained about in the current hand with *Auto
protocol* on (`complainEscrow`). The test UI computes a shuffle round in its
turn and does not prepare the next hand (PROTOCOL §6.10); the bots and the beta client do both.
The developer panel lists every job with its time and benchmarks one shuffle round of deck_0
(`shufflePrep` + `shuffle`, the proof checked on the main thread).

## Manual test (TEST_UI §10 rows 1–9)

One-time setup, from the repository root:

```bash
make tools && export PATH="$PWD/.tools/bin:$PATH"
make deps                        # submodules + client/core npm packages
(cd web && npm ci)
```

Each session: `make dev` and wait for `starting Vite on http://127.0.0.1:5173`. Use a desktop
Chrome. Every session starts a fresh chain; stop with Ctrl-C.

Tabs: **Tab 1** → open `http://127.0.0.1:5173`, header *Identity* = **Player 1**, lobby → table
**#1 (deploy default)** → *Open*. **Tab 2** → same URL, *Identity* = **Player 2**, open #1.
Tab 1: *Seat* block → seat **0**, buy-in **1000** → *Join* (the log shows
`TokenBank depositWithPermit $11` for the missing buy-in + bond, then `join seat 0 … success`).
Tab 2: seat **1** → *Join*. The *Bank* block shows the free chips and deposits or withdraws a
dollar amount (a deposit first mints the `TestDollar`s the owner lacks, then signs a permit and
sends `depositWithPermit`; withdraw goes to the identity's owner unless another address is typed).

The player to act sees a *Your turn* block; positions alternate every hand. Deadlines:
KeyGen 60 s, Shuffle 120 s per round, DealHole 60 s, action 45 s, Reveal / Runout / Showdown
60 s. *Call timeout()* becomes active once the header says *deadline passed*. Penalties go to the
hand's other players at its end (`PenaltiesShared`, PROTOCOL §10.4).

1. **Hand to showdown (T6).** Tab 1 *Start hand*. Wait for the keys, two shuffle rounds and
   the hole shares. Both tabs show two cards in *My hand*. Bet: *Call* / *Check* until the river;
   reveals and settle are automatic. Expect: *Showdown* lists both hands, the log has
   `PotAwarded`, and stack + bond of both seats still add up to 2200.
2. **Fold preflop (B8).** *Start hand*; the player to act clicks *Fold*. Expect `act Fold +
   release … success`, the hand settles at once, the other player wins the blind, *Showdown
   (last hand)* shows `··` for both players and the log has no `CardRevealed` with
   `deckIndex` 0–3 for that hand.
3. **Reload (no scenario).** During any hand after the deal, press F5 in Tab 2. Expect the
   identity stays Player 2 and the same two hole cards reappear within a few seconds.
4. **Missed KeyGen (F1).** Tab 2: untick *Auto protocol*. Tab 1: *Start hand*. Tab 1 submits its
   key; Tab 2's *Key* obligation stays open. Developer panel in Tab 1: *+60 s*, *+30 s*, then
   *Call timeout()*. Expect `OffenderPenalized … seat=1 penalty=10`, `PenaltiesShared …
   amount=10 seats=[0]`, `HandEnded … outcome=2` (cancelled), Tab 2's seat *sitting out* with a
   bond of 90, Tab 1's stack 10 higher. Recover: Tab 2 tick *Auto protocol*, *Top up bond*,
   *Sit in*.
5. **Missed shuffle / DealHole (F2, F5).** F2: *Start hand*; as soon as the header says
   *Shuffle round 0/2* untick *Auto protocol* in the tab of seat 1 (it shuffles round 1). When
   the header says *round 1/2*, wait, then *+120 s*, *+30 s*, *Call timeout()* in the other
   tab → `penalty=10`, cancelled. F5: keep both on until seat 1's tab shows `pending:
   …/shuffle/1` in its *Obligations* line, untick its *Auto protocol*, wait for *DealHole*,
   then *+60 s*, *+30 s*, *Call timeout()* → `penalty=20`, cancelled. Recover as in 4. (Three
   such penalties within 20 hands vacate the seat: re-join.)
6. **Offline on the flop (D1).** *Start hand*; in the preflop betting untick *Auto protocol* in
   Tab 2 (betting stays manual) and finish preflop with *Call* / *Check*. At *Reveal Flop*, tick
   *Offline* in Tab 2. Tab 1: *+60 s*, *+30 s*, *Call timeout()*. Expect
   `OffenderPenalized … seat=1 penalty=50 … folded=true`, the hand settles and Tab 1 wins the
   pot (`PotAwarded … winners=[0]`) and the penalty (`PenaltiesShared … amount=50 seats=[0]`).
   Recover: Tab 2 untick *Offline*, tick *Auto protocol*, *Top up bond*, *Sit in*.
7. **All-in preflop (B11).** *Start hand*; the player to act clicks *All-in*, the other *Call*.
   Expect `StateChanged … state=6` (Runout), all five board cards and both hands shown, 9
   `CardRevealed` for the hand.
8. **Muck (T5).** Untick *Auto reveal at showdown* in both tabs; play *Check* to the end; at
   *Showdown* click *Muck* in one tab. Expect the hand settles at once, the other player wins,
   no hole cards revealed (`Mucked … forced=false`).
9. **Action clock (B9, B10).** B9: *Start hand*; the player to act does nothing; in the other
   tab *+60 s*, *Call timeout()* → `ActionTaken … action=0 … timedOut=true` (fold), that player
   sits out next hand (*Sit in*). B10: next hand, play preflop with *Call* / *Check*; on the
   flop the first player does nothing; *+60 s*, *Call timeout()* in the other tab →
   `ActionTaken … action=1 streetTotal=0 timedOut=true` (check); finish the hand.

## Versions

Exact pins in `package.json`, checked with `npm view <pkg> dist-tags` (registry.npmjs.org) on
2026-12-16. The other dependencies of `client/core` (`@noble/curves`, `@noble/hashes`, `vitest`)
are pinned in `client/core/package.json`.

| Package | Pinned | npm `latest` on 2026-12-16 |
|---|---|---|
| react, react-dom | 19.3.1 | 19.3.1 |
| viem | 2.58.13 | 2.58.13 |
| vite | 8.4.4 | 8.4.4 |
| @vitejs/plugin-react | 6.3.1 | 6.3.1 |
| typescript | 7.0.2 | 7.0.2 (native compiler) |
| @types/react / react-dom / node | 19.3.4 / 19.3.0 / 26.6.12 | the same |
| playwright-core (`test:ui` only) | 1.66.0 | 1.66.0 |

TypeScript 7 works as the type checker (`tsc --noEmit`); Vite and vitest transpile without
TypeScript, so nothing in the toolchain needs the TypeScript 5 JS API.
