# Trust Poker — Test Web UI Specification v0.5

Purpose: a minimal browser interface for **manual testing** of the protocol on one computer. One person opens several browser tabs, each tab acts as a different player, and plays real hands against the contracts.

This is a developer tool, not the product client. Protocol: `docs/PROTOCOL.md` v2.5. Contract API: `contracts/src/interfaces/ITrustPoker.sol`. Implementation: `web/` (`web/README.md`) on the client core `client/core`; what is implemented: §9.

---

## 1. Scope

**In scope**
- Create tables (public and private), join, leave, sit out, top up.
- Play full hands: all protocol steps, betting, showdown.
- Several players in several tabs of one browser; several tables at once.
- Deliberately trigger failures (miss an obligation, go offline) and call `timeout()`.
- See the full public state and the player's private state.

**Out of scope**
- Wallet extensions, real networks with real value, mobile layout.
- Visual design, animations, sounds, chat, hand history, statistics.
- Localization, accessibility polish, production key storage.

---

## 2. Environment

| Item | Choice |
|---|---|
| Chain | Local `anvil` (chain id 31337, Prague), mining a block every second besides one per transaction (`--block-time 1 --mixed-mining`): the designated contender of a reveal is drawn from a block after the phase opened (PROTOCOL §6.11), so the chain must advance without transactions |
| Accounts | The ten standard anvil dev accounts, pre-funded. Private keys are embedded in the UI. **Test only** |
| Stack | Vite, React, TypeScript, viem. No backend, no database, no indexer |
| Proving | The client core's `WorkerProver` (`@noble/curves`, BLS12-381) in a Web Worker; one worker per tab |
| Location | `web/` in the repository |
| Start | One command (`make dev`): starts anvil, deploys the core, verifiers, `CardTable`, a `TestDollar`, the `TokenBank` bound to it, `TableChat` and a public heads-up table #1 (`contracts/script/Deploy.s.sol`; anyone may mint the TestDollar), writes addresses to `web/public/deployment.json`, starts the dev server |

Desktop browser only. A shuffle round takes a fraction of a second (nothing to download); job times are shown in the developer panel.

---

## 3. Identity model

- Each tab has one **identity**: one of `Player 1 … Player 10`, chosen from a dropdown in the header.
- The choice is stored in `sessionStorage`, so different tabs of the same browser hold different players and a reload keeps the player.
- The identity is the seat **owner**. The master secret is derived exactly as in `docs/PROTOCOL.md` §11 (EIP-712 signature of the dev account), so the production derivation is exercised. Seat, hand and session keys follow §11.
- The dev account plays directly (owner = operator). Step UI-3 (§9) adds a "Use session key" switch that joins through a `SessionGrant` (PROTOCOL §4.5): the tab derives the session key, funds it with gas from the dev account, and signs game transactions with it.
- A reload restores hole cards from the chain and the master secret; this is the test of private-state recovery.
- Transactions are signed in the tab with the embedded key and sent straight to the RPC.
- The same player may be open in two tabs (for two tables). The UI sends transactions with the `pending` nonce and retries once on a nonce conflict.

---

## 4. Screens

Two screens. Plain layout: text, tables, buttons.

### 4.1 Lobby

| Element | Behaviour |
|---|---|
| Table list | Built from `TableCreated` events. Columns: table id, mode (resilient or strict), blinds, seats taken / max, public or private, hand state. Refreshed every 2 s |
| Open | Opens the table screen in the same tab |
| Create table form | Fields: max seats (2–9), small blind, big blind, min and max buy-in, mode (Resilient by default, or Strict, PROTOCOL §4.1), private (checkbox). Timeouts use defaults; an "advanced" section exposes them (key generation, shuffle round, deal, action, and reveal, which also covers each step of a new deck) |
| Private table | On creation the UI generates an invite key pair, sets `inviteSigner`, stores the invite private key in `localStorage` for the host, and shows an **invite link** |

**Invite link:** `…/#/table/<tableId>?invite=<invitePrivateKey>`. A tab opened with this link signs `Invite(tableId, player)` for its own identity and uses the signature in `join`. The host also sees a "rotate invite key" button (`setInviteSigner`).

### 4.2 Table

Header: table id, parameters with the table's mode, `handId` with the hand's mode (a hand of two players is strict at any table), current state, deadline countdown, current identity. During a share state with phases: the phase (A: the folded holders' releases and recovery shares; B: the contenders, with the open tier, PROTOCOL §6, §6.11) and the designated contender once drawn, until a transaction fixes the draw marked "not fixed yet"; during a recovery the recovered seat (PROTOCOL §8.11). In `Redeal` (a new deck after a community failure, PROTOCOL §9): the deck generation and the step, with the number of holders (folded ones too) in the re-encryption, the shuffling round out of the holders (every holder shuffles), or the candidates of the current pass.

| Block | Contents |
|---|---|
| Seats | One row per seat: seat number, player label, stack, bond, status (ready / sitting out / empty), strikes, markers for button, SB, BB; in a hand: contribution, folded / all-in / active, `released`, holder of the current deck (a folded player holds a new deck too; an offender holds none of it), penalized, "to act" marker |
| Board | Community cards revealed so far; pot total (contributions only: penalties wait in the hand's penalty pool and are shared at its end, PROTOCOL §10.4) |
| My hand | Own two hole cards as soon as they can be computed; otherwise "waiting for shares (k of n-1)" |
| Seat controls | For an empty seat: buy-in amount and "Join" (deposits the missing chips from the owner first if needed, minting the TestDollars it lacks; one chip = 0.01 TestDollar). A "Bank" row shows the owner's free chips in dollars with Deposit (amount in dollars) and Withdraw (amount, recipient; empty = the owner). For own seat: "Leave", "Sit out", "Sit in", "Post to enter" / "Wait for BB" (PROTOCOL §5 rule 5a: `postToEnter(true/false)`), "Top up", "Top up bond" |
| Betting controls | Shown when it is this player's turn: Fold, Check, Call (amount), Raise to (number input with min and max filled in), All-in |
| Hand controls | "Start hand" (enabled in `Idle` with two ready seats); "Call timeout()" (enabled after the deadline); "Settle" (enabled in `Settle`) |
| Obligations | List of the current obligations (recovery shares included): seat, type, cards (deck indices) or, for blinds and openings, the candidates of the pass, fulfilled or not. Own unfulfilled obligations have a "Do it now" button |
| Showdown | Revealed hands, winners, amounts per pot level |
| Log | Chronological list of contract events for this table, plus own transactions with status, gas used, and proving time |

Cards are shown as text (`A♠`, `10♦`).

---

## 5. Automation switches

Per tab, in the table header. They decide how much the tab does on its own.

| Switch | Default | Effect when on |
|---|---|---|
| **Auto protocol** | on | The tab fulfils its own non-betting obligations as soon as they appear: keys (in a resilient hand also the board key with its escrow), shuffle, hole shares (in a resilient hand with the community cards' hand-key parts, and only after every escrow addressed to the seat is checked), street shares, release, runout shares, recovery shares, its late shares when it is the recovered seat and back online, a complaint about a wrong escrow share addressed to the seat, `designate` when the draw is not fixed and the tab has nothing to send, and for a new deck its hole re-encryption, its shuffle round, blinds and openings, also after the tab's player folded. Blinds go out in parts of at most 32 pairs (candidates × targets) per transaction, openings for the whole pass in one; while the designated contender of a reveal is not drawn yet, contender shares wait one block. A manual fold carries release shares (§6.5 of the protocol) when this switch is on |
| **Auto reveal at showdown** | on | Sends `submitShares` for the seat's own two hole cards at `Showdown` (off: the player chooses Reveal or Muck) |
| **Auto start** | off | Calls `startHand` when the table is `Idle` with two ready seats, the tab's own among them |
| **Auto settle** | on | Calls `settle()` when the hand is in `Settle` |
| **Offline** | off | The tab sends nothing at all, including betting. Used to simulate a disconnect |

Betting is always manual. With Auto start / Auto settle on in several tabs, all tabs may send the same call; the losers revert with `WrongState`, which the UI shows as harmless.

With **Auto protocol** off, every obligation needs a click on "Do it now". Leaving one unclicked and calling `timeout()` from another tab is the way to test each failure path.

---

## 6. Developer panel

Collapsible, on the table screen.

| Tool | Purpose |
|---|---|
| Advance time | Buttons +30 s, +60 s, +120 s: `evm_increaseTime` and `evm_mine`. Shown only on chain id 31337 |
| Raw state | JSON dump of the table snapshot and the hand snapshot |
| My secrets | Owner and signer, the master secret's prefix, the seat key's public key, the hand and board public keys (the board key in a resilient hand) and whether the hand key matches the on-chain `pk`, the status of the input deck of the seat's shuffle round; in a resilient hand the escrow shares addressed to the seat, per dealer: verified or wrong, and whether the escrow's hash matches the hand view |
| Proof timings | Time of each prover job made in this tab (`shufflePrep`, `shuffle`, `shares`, `escrow`, `reencrypt`, `blinds`, `openings`) and a shuffle benchmark with a proof check |
| Reload private state | Drops all in-memory state and rebuilds it from the chain and the master secret |

---

## 7. State handling

- No local source of truth. Every 1 s the tab reads the table snapshot and hand snapshot (§8) and re-renders.
- Events are read for the current hand only (shuffle decks, a new deck's rounds, shares), starting from the block where the hand started.
- Automation is a pure function of (snapshot, identity, switches): it decides the next transaction, if any. An obligation is never attempted twice while its transaction is pending.
- A failed transaction is shown in the log with the decoded revert reason; automation for that obligation pauses until "Do it now" is clicked.

---

## 8. Requirements on the contracts

The UI uses `ITrustPoker` and `IBank` (`contracts/src/interfaces/`), and for deposits `TokenBank` and `TestDollar`:

| Need | Interface |
|---|---|
| Table list | `TableCreated` events |
| Table and seats | `tableView(tableId)` |
| Current hand, betting variables, board | `handView(tableId)` |
| Obligations with card masks | `obligations(tableId)` |
| Ciphertexts and accumulators | `card(tableId, deckIndex)` |
| A new deck's exclusion (targets, candidates, pair sums) | `redealView(tableId)` |
| Hand events (keys with their escrows, shuffle decks, recoveries, complaints, a new deck's re-encrypted hole cards and rounds, blinds, openings, shares, reveals, actions, penalties, pots) | Events in `ITrustPoker`, filtered from `handView().startBlock` |
| Rejection reasons | Custom errors in `ITrustPoker` |
| Bank | `TestDollar.mint`, `TokenBank.depositWithPermit(...)` (EIP-2612 permit signed by the owner), `TokenBank.withdraw(to, amount)`, `IBank.balanceOf` |

## 9. Delivery steps

Each step is usable on its own.

| Step | Delivers | Status in `web/` |
|---|---|---|
| UI-1 | Environment and `make dev`; identities; a public heads-up table from the deployment; full hand with automation; betting; showdown; log; time advance; timeout button | Implemented |
| UI-2 | Lobby and create-table form; any seat count; side-pot display; obligations block; "Do it now"; Offline switch | Implemented |
| UI-3 | Invite links; rotate invite key; leave, sit out, sit in, top up, evict; session keys with grant budget, `setOperator`, `revokeGrant` | Invite links, leave, sit out, sit in, top up, top up bond, post to enter and the bank row implemented; rotate invite key, evict and session keys not yet (the client core has them; session keys run headless in its e2e suite) |
| UI-4 | A new deck after a community failure (hole re-encryption, shuffle rounds, blinds, openings), folded players taking part; phases and the designated contender in the header | Implemented |
| UI-5 | Resilient tables: the mode in the create form, the lobby and the header; keys with escrow, escrow checks and complaints, recovery shares; the recovered seat in the header; escrow shares in My secrets | Implemented |

---

## 10. Manual acceptance checklist

Run after each step; rows apply from the step shown. Scenario IDs refer to `docs/PROTOCOL.md` §15. Rows 1–9 are also automated: headless against a local deployment (`client/core`, `npm run test:e2e`) and through the UI in two headless Chrome tabs (`web`, `npm run test:ui`). The headless suite also plays rows 15a and 15b (session keys), the scenarios of rows 16, 19 and 20 (R1, R12, R13) at strict tables of three and four players, and of rows 21–23 (V1, V2, V11) and a complaint (E1) at a resilient table of three.

New tables are resilient unless the form says Strict. Rows 11 and 16–20 test the new deck and need a strict table; at a resilient table the same failures are recovered (rows 21–23).

| # | From | Check | Scenario |
|---|---|---|---|
| 1 | UI-1 | Two tabs, two players, play a hand to showdown; chips add up | T6 |
| 2 | UI-1 | Fold preflop; winner's cards are never shown | B8 |
| 3 | UI-1 | Reload a tab mid-hand; hole cards reappear | — |
| 4 | UI-1 | Turn Auto protocol off in one tab during `KeyGen`, advance time, call timeout from the other | F1 |
| 5 | UI-1 | Same during `Shuffle` and `DealHole` | F2, F5 |
| 6 | UI-1 | Go Offline on the flop reveal; opponent calls timeout and wins the pot | D1 |
| 7 | UI-1 | Both all-in preflop; board runs out with all cards shown | B11 |
| 8 | UI-1 | Muck at showdown | T5 |
| 9 | UI-1 | Let the action clock expire with and without a bet to face | B9, B10 |
| 10 | UI-2 | Three tabs; three all-ins of different size; side pots correct | T1 |
| 11 | UI-2 | Strict table, three tabs; a player folds by timeout and goes Offline before the flop; the two others make a new deck and the flop comes from it | D3 |
| 13 | UI-2 | Two tables running at once in four tabs | — |
| 14 | UI-3 | Join a private table by invite link; join without it fails; rotate key and retry the old link | S1, S3 |
| 15 | UI-3 | Leave mid-hand; seat frees at hand end | S4 |
| 15a | UI-3 | Join through a session key; play a hand without wallet prompts; leave; chips return to the owner | S11, S14 |
| 15b | UI-3 | Replace the session key mid-hand from the owner; the hand continues | S15 |
| 16 | UI-4 | Strict table, three tabs; an active player goes Offline at the flop reveal; timeout; the two others make a new deck (both re-encrypt their hole cards, two shuffle rounds, one pass of blinds and openings), the flop comes from it, the hand completes | R1 |
| 17 | UI-4 | Four tabs at a flop reveal: the header names the designated contender, which sends its shares last | L1 |
| 18 | UI-4 | Strict table, three all-in players at the runout; one goes Offline; new deck among the two others; the board completes and the best hand wins | R7 |
| 19 | UI-4 | Strict table, four tabs; one player folds preflop and stays online; an active player goes Offline at the flop reveal; timeout. The folded tab holds the new deck: it re-encrypts its hole cards with the two players left, shuffles in its turn (three shuffle rounds), blinds and opens, then sends its release of the new flop in phase A and owes nothing after that; its hole cards are never revealed; the hand completes and the penalty is shared among the three others | R12 |
| 20 | UI-4 | As 19, but the folded tab goes Offline once the new deck starts; timeout in the re-encryption step: it is penalized and stays folded, and the two players left start another new deck at once, without it | R13 |
| 21 | UI-5 | Resilient table, three tabs; a player folds by timeout and goes Offline before the flop; timeout: it is penalized, the two others send their recovery shares with their flop shares, the flop opens from the first deck, turn and river need no further step of the offline seat; no new deck | V1 |
| 22 | UI-5 | Resilient table, three tabs; an active player goes Offline at the flop reveal; timeout: folded, penalized, its shares recovered; the hand goes on heads-up with the same deck | V2 |
| 23 | UI-5 | Resilient table, three all-in players at the runout; one goes Offline; its board shares are recovered, the board completes from the first deck and the best of the two others wins | V11 |
| 24 | UI-5 | Resilient table, four tabs; one seat recovered on the flop; on the turn another player goes Offline: second failure, a new deck among the two left | V7 |
| 25 | UI-5 | Two tabs at a resilient table: the hand has no escrow (the header says strict); a failure on the flop gives the other the pot | V8 |
