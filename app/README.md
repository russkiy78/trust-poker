# Trust Poker — beta client (`app/`)

The player-facing client of the closed beta (spec: [`docs/CLIENT.md`](../docs/CLIENT.md),
rules: [`docs/PROTOCOL.md`](../docs/PROTOCOL.md), tester guide:
[`docs/TESTER_GUIDE.md`](../docs/TESTER_GUIDE.md)). One React application for the web and the
desktop shell (`desktop/`), built on [`@trust-poker/core`](../client/core/README.md).

What it does: wallets (browser EIP-1193 or built-in), the master key and session flow (nothing
to download: the proofs run in the core's Web Worker), the connection wizard, nicknames, the
lobby with its chat, private tables with invite links, live tables with the automation of
`client/core` always on, manual betting, the table chat, each table's hand history, the wallet
panel and settings. Scripted scenarios are available as a dev-only data source (`?mock`).

## Run

```bash
export PATH=<repo>/.tools/bin:$PATH      # Node 26.15.0 with npm 11, forge/anvil (make tools)
(cd client/core && npm ci)               # the core's own dependencies (viem, @noble/curves, …)
cd app && npm ci
npm run dev:chain                        # anvil + deploy + .dev/config.json + vite on :5180
```

`npm run dev:chain` (`scripts/dev-chain.sh`): starts anvil (chain 31337, port 8545, a block every
second besides one per transaction: the designated contender of a reveal is drawn from a later
block, PROTOCOL §6.11), builds and deploys `contracts/script/Deploy.s.sol`
(`CREATE_TABLE=true`: one public heads-up table) and the nickname registry
(`DeployNames.s.sol`), writes `.dev/config.json` (`scripts/write-config.mjs`, checked on chain
through `client/core/scripts/write-deployment.mjs`) and starts Vite. Env: `ANVIL_PORT`,
`CONTRACTS_DIR`, `SKIP_FORGE_BUILD=1`, `NO_VITE=1` (chain only), `PREVIEW=1` (serve the
production build). The local config is the `anvil` network profile with the deployed
`TestDollar`, built by `makeConfig` of `scripts/lib/networks.mjs` like the published one; it has
no lobby chat unless `write-config.mjs --chat <channel>` asks for one on a channel of its own. On
anvil the faucet links are replaced by a **dev faucet**: it sets the owner's gas (anvil cheat) and
mints $1,000 of `TestDollar`, without a wallet prompt.

| Command | |
|---|---|
| `npm run dev` | Vite only (serves `.dev/config.json` as `/config.json`) |
| `npm run build` | Static bundle in `dist/` (relative asset URLs; no `config.json`, `scripts/publish-beta.sh` writes it) |
| `npm run preview` | Serves `dist/` on port 4180 with the same `/config.json` as `dev` (`APP_CONFIG` overrides the file) |
| `npm run typecheck` | `tsc --noEmit` (TypeScript 7), app and the core sources it imports |
| `npm test` | vitest: betting rules and pre-actions, pots, hand ranking, history and event decoding, protocol status, table parameters and rules, costs, config, test and real money, keystore and backups, invites, nicknames, lobby model and chat, diagnostics, chain switching, RPC cool-down and stale-log handling, Web Locks, the table engine and its History tab loader, finishing hands, roster changes, the connection wizard's step state, the result banner, table windows, sound cues, scenario consistency, server-side render of every screen, wizard step and mock frame in every language, dictionary completeness and placeholders |
| `npm run test:e2e` | `scripts/e2e.sh`: the built app in headless Chrome contexts against throwaway local chains (below) |
| `npm run screenshots` | Review screenshots of the mock scenarios (`?mock&shot`) into `screenshots/`; `LANGS=de,es,zh` takes every shot again in those languages |
| `node scripts/live-lobby.mjs` | **Live** lobby run on a test network with the built app (below); sends testnet transactions |

URL switches (before the `#`): `?mock` scripted scenarios instead of the chain (with `?dev` the
scenario switcher shows in a production build; `&fresh` starts without a connected wallet),
`?shot` screenshot mode (with `?mock`: a frozen clock), `?lang=en|de|es|ru|zh`, `?money=test|real` the
network the window plays on (CLIENT §1.1; with `?mock` the look of real money).

Routes (hash based): `#/welcome`, `#/setup[/overview|/1–7|/ready][?check][&ret=<hash>]` (connection
wizard), `#/lobby`, `#/lobby/create`, `#/join/<tableId>/<inviteKey>`,
`#/table/<tableId>[?seat=<n>]` (`seat`: open the buy-in dialog for that free seat),
`#/settings[/<section>]`, `#/help`.

## End-to-end test

```bash
npm run test:e2e        # HEADED=1 to watch, CHROME=<path> for another browser, E2E_ONLY=play|money for one part
```

`scripts/e2e.sh` snapshots `contracts/` at the committed HEAD (`git archive`, so work in progress
in the tree cannot interfere; `CONTRACTS_DIR` uses a directory as it is) into a temporary
directory, deploys the core and the nickname registry to a throwaway anvil and the core to a second one
that stands for the network with real money, writes `config.json` with both,
builds the app and serves it with `vite preview`. `scripts/e2e.mjs` then runs headless Chrome
contexts (installed Chrome via `playwright-core`, nothing downloaded):

1. A and B (**built-in wallets**) walk the connection wizard in parallel: create the wallet (step 1;
   A saves its backup file after a reload with the wallet locked, B skips it); step 2 is automatic;
   step 3 gets gas and test dollars from the dev faucet and registers a nickname (`e2e_alice`,
   `e2e_bob`); steps 4–6 complete silently; step 7 adds $100 and ends the wizard;
2. A creates a private heads-up table, gets the invite link, opens the table in its own window
   (no app menu there) and sits down; B opens the invite link and joins (invite signed with the
   link's key, grant mode);
3. each table window leads its table and the lobby window behind it queues (the note under the
   seat says it would take over); a lobby link in A's table window during the hand opens in the
   main window, the table window stays on its table and the hand goes on;
4. hand 1 to the showdown: the pre-actions on the real engine (the big blind's ticked Check plays
   preflop without showing buttons, "Call any" checks on the flop, nothing carries over to the
   turn); after two actions B **reloads its table window mid-hand** (the stay-online guard asks;
   the test confirms): the built-in wallet is then locked, but the master secret on the device keeps
   the session key and the automation running, and B's hole cards come back from chain data
   (CLIENT §9); both hands are shown, both nicknames are on the seats and in the hand log, and the
   showdown is still on screen 4 s after its banner appeared;
5. hand 2: the first player to act folds (fold + release-share proof) — exactly one action,
   "You folded" (or the result banner) shows and "Deadline passed" never does, the banner says
   everyone else folded;
6. hand 3 with B's table window hidden (poll loops on Worker timers): a click in a stale window
   whose snapshot reads are held back gets `StaleAction`, sends nothing and shows no error; a single
   `A` only arms the all-in;
7. the History tab lists the three hands and hand 1's details name both players; amounts switch to
   big blinds and back; A renames in Settings → Nickname (main window) and B sees the new name in
   "Players now" after a reload; the Wallet panel lists A's seat; the account menu opens;
   Settings → Export keeps the password field's focus while the app state changes and downloads the
   backup; B leaves the table (after the running hand, which is folded out) and B's table window
   says the money is back and closes itself;
8. player C walks the wizard with a **browser wallet** (an injected EIP-6963 provider whose signing
   and sending run in Node with an anvil key; it starts on another chain and does not know the game
   chain yet, so step 2 adds it). Help prices the actions before any wallet is connected. In step 3 a
   taken nickname and a Cyrillic look-alike are refused while typing, then `e2e_carol` is
   registered. C declines the first `SessionGrant` prompt (the step shows "You declined…" and the
   retry succeeds). In step 7 the dev faucet mints C's test dollars (no prompt). Exactly eight
   confirmations after connecting: add network, `setName`, master key ×2, session permission,
   move-fee transfer, the `TestDollar` permit and `depositWithPermit` ($100). One screenshot per
   step, `screenshots/wizard-*.png`. The lobby does not list the public table #1 (nobody sits
   there); C opens its link with `?seat=0` and sits down; then C disconnects from the account menu
   (main window) and connects again: exactly master key ×2 and the session permission are asked
   again, and the seat is still C's;
9. player D's wallet signs `MasterKey` differently each time: the wizard creates a random master key
   and keeps step 4 open until its encrypted backup file is downloaded; on another device (D2, same
   wallet) the key is restored from that file and gives the same session key;
10. lobby (the header counts the listed tables), settings, diagnostics (no 64-hex secrets).

At the same time `scripts/e2e-money.mjs` goes through test and real money (CLIENT §1.1): a new device
starts with test money; the switch opens the other network, where the same wallet is set up again; a
private table of real money has its mark, its own window and an invite link that names the money; a seat
that waits for a hand holds the switch; a second new device opens the invite, starts with real money, is
set up and joins; the two play a hand to the showdown, with the switch refused during it; a seat that sits
out does not hold the switch; a pasted invite of the other money asks and opens there; a link that names
no money opens test money; when the network with real money stops answering, the error screen leads back to
test money. Screenshots: `screenshots/money-*.png`.

Timings go to `e2e-results/timings.json`, screenshots of the real flow to `screenshots/real-*.png`
and `screenshots/wizard-*.png` (all git-ignored).

## Live lobby run on a test network

```bash
node scripts/live-lobby.mjs [--skip-build] [--headed]   # sends testnet transactions
```

Builds the app, writes `.dev/<network>-config.json` with the builder of `scripts/publish-beta.sh`
(`betaConfig` of `scripts/lib/networks.mjs`: the profile of `LOBBY_NETWORK`, default the beta
network of `networks/index.json`, with its deployment and names records) and runs three Chrome
contexts with built-in wallets imported from `~/.config/trust-poker/<network>-lobby.env`
(`PLAYER1..3_PRIVATE_KEY`, override with `LOBBY_ENV`); the wallets need the network's gas and
dollar tokens (the profile's faucets). The keys are only typed into the wizard's import form; they
are never printed or written. Scenario: wizard ×3 (nicknames `tp_lobby_a/b/c`, registered on the
first run); A creates a public heads-up table, B sees it in the lobby without a reload and takes a
free seat from the lobby preview, C watches and sees both nicknames on the seats; A and B play to
the showdown and leave. A creates a private table, C does not see it, filters the lobby, opens the
invite link and joins; A joins and leaves during the hand: back in the lobby at once, the table
listed under "Finishing hands", the hand ends with A's automatic fold and the row goes away. A
rotates the invite and B's old link is refused up front; every chip is back in a free balance. The
report (`e2e-results/live-lobby-<network>.json`) has per-step latency, RPC requests per player (per
host and method, HTTP statuses, JSON-RPC errors) and gas and fees per transaction from the
receipts; screenshots go to `screenshots/live-*.png`.

## Layout

| Path | |
|---|---|
| `src/config/` | `config.json` loading and validation (CLIENT §1 schema; chain id, deployment and token checks) |
| `src/live/` | `livePort.ts` — the `ClientPort` on the core: start-up checks, wallet and session orchestration, lobby, table engines, commands. `tableEngine.ts` — one table: snapshot polling, incremental hand events, private state (hand keys, own hole cards), planner + executor with the trigger rule, betting, the table chat. `session.ts` — master key, session key, grant, gas, rotation, revocation. `lobby.ts` (lobby scan), `tableHistory.ts` (a table's History tab), `chat.ts` (lobby chat), `names.ts`, `invites.ts`, `rpc.ts` (cool-down transport, pollers, one-request snapshots), `locks.ts` (Web Locks), `price.ts` (gas token price), `decode.ts`, `prover.ts` (the core's `WorkerProver` with progress), `diagnostics.ts` |
| `src/wallet/` | `wallets.ts` (EIP-6963 / EIP-1193 browser wallets, chain switch/add; built-in wallet), `keystore.ts` (PBKDF2 + AES-GCM), `deviceSecrets.ts` (master secret at rest), `backup.ts` (backup bookkeeping), `desktop.ts` (optional desktop adapter) |
| `src/storage/` | IndexedDB key-value store (in-memory fallback) |
| `src/port/` | `port.ts` — **the seam** (`AppState` + `Commands`), `clock.ts` (chain-time countdowns) |
| `src/model/` | Contract types (re-exported from the core), cards, pots, hand ranking, events and history, protocol status, table parameters, action costs (`costs.ts`), lobby model, finishing hands, roster changes, wizard state (`setup.ts`), UI snapshot types |
| `src/betting/` | Pure action-bar rules (PROTOCOL §7), size buttons, pre-actions |
| `src/mock/` | `MockPort` and the scripted scenarios (dev only, separate chunk) |
| `src/i18n/`, `src/ui/`, `src/styles/` | Dictionaries (EN, DE, ES, RU, ZH; `en.ts` defines the keys), screens and components (`ui/sfx.ts`: synthesized table sounds), CSS |
| `public/` | `favicon.svg`, `licenses/` (copied into `dist/`) |
| `scripts/` | `dev-chain.sh`, `e2e.sh` + `e2e.mjs`, `write-config.mjs`, `live-lobby.mjs`, `screenshots.mjs` |

## How it works

**Start-up.** `config.json` is fetched relative to the page (GitHub Pages serves the app under
`/trust-poker-beta/`). Its `network` block is the network profile (config version 3, CLIENT §1;
core `parseNetwork` / `registerNetwork` make it the fee, RPC and gas-budget policy of its chain).
The client refuses to run when the config is malformed or of another version, when the deployment
lacks the Σ and shuffle verifiers or the table chat, when `deployment.token` is not the profile's
dollar token, when the RPC answers another chain id, when there is no code at `deployment.core` or
`core.bank()` differs from `deployment.bank`. Start-up also starts the prover and the lobby chat, and fetches the gas token's price once. The RPC list is the
config's, in order, plus the user's custom endpoints (Settings), behind one cool-down transport
(below).

**Wallets.** Browser wallets are discovered with EIP-6963 (fallback `window.ethereum`). Connecting
only asks for the account; switching the network is the wizard's step 2 (`wallet_switchEthereumChain`
and, on error 4902, `wallet_addEthereumChain` from `config.json`: chain id, name, the first RPC URL,
native currency, explorer). The client tracks the wallet's chain (`eth_chainId`, `chainChanged`)
and asks for the switch first if an owner prompt would otherwise go to the wrong chain. A
remembered browser wallet reconnects silently (`eth_accounts`), without a network prompt. The
**built-in wallet** key is encrypted with **PBKDF2-HMAC-SHA-256, 1,000,000 iterations** (WebCrypto
has no scrypt/Argon2; OWASP recommends ≥ 600,000 for this KDF) and **AES-256-GCM** (random salt and
IV, the address as authenticated data), stored in IndexedDB — or, in the desktop shell, as bytes in
the app data directory through the adapter's `walletStore`. Export: the encrypted keystore as a
file, and the raw key after the password.

**Connection wizard (CLIENT §4.1).** Seven numbered steps — 1 connect wallet, 2 network,
3 nickname, 4 master key (×2), 5 session permission, 6 move fees, 7 add money — after an
overview that lists them with the totals (8 wallet confirmations after connecting with a browser
wallet, two of them for adding money; none with the built-in one; 3–5 minutes). Every step has
the header "Step N of 7 — …" and a 7-segment bar (done ✓ / current / grey) and explains, before
its button, what the wallet will show (signature or transaction, the values to compare: site,
chain, addresses, amounts, the master-key message and that it is asked twice), why it is needed,
what it cannot do, and the warnings that are expected on this beta (wallets may not scan
the network for security; the wallet may not decode a contract call ("unknown method"), so compare the
contract address — its verified source is on the explorer; `SessionGrant` looks like a
permit) with "stop if the site, chain or amounts differ". While a browser-wallet prompt is open the
app says what it is for (adding money names its step: the permit or `approve`, then the deposit). A
declined prompt (EIP-1193 4001) shows "You declined in the wallet — nothing happened" and a retry. Completion is read from chain and
device state (`model/setup.ts`, unit-tested), so the wizard resumes at the first unfinished step;
creating a table or taking a seat opens it first and returns afterwards (`?ret=`; a built-in
wallet that only needed silent steps, e.g. a session top-up, goes straight back); Settings → Setup
reopens it. With the built-in wallet steps 4–6 complete silently one after the other; step 3 needs
a nickname typed and a little owner gas from a faucet of the profile, step 7 the amount to add. The
steps:

1–2. *Wallet and network* — as above; a created built-in wallet is offered its encrypted backup
   file (optional).
3. *Nickname* — below; `setName` by the OWNER wallet (about 90,000 gas).
4. *Master key* — the wallet shows `MASTER_KEY_PURPOSE` (core constant). Browser wallets sign it
   **twice** (the client compares, PROTOCOL §11); if the signatures differ, a random `S` whose
   encrypted backup file must be saved before the step completes (restored from that file on
   another device). `S` is kept on the device, encrypted with a non-extractable AES-GCM key stored
   as a `CryptoKey` in IndexedDB.
5. *Session permission* — one `SessionGrant` per device per day: any table (`tableId = 0`), budget
   default max(5 × largest buy-in, $100), 24 h; typed in dollars.
6. *Move fees* — owner → session key in the gas token, topping up to the profile's
   `gasBudget.sessionTarget` (0.003 XPL on Plasma Testnet), raised when fees are high (core
   `sessionGasBudget`); below what the largest transaction needs up front (gas limit ×
   maxFeePerGas) the client asks again — the built-in wallet tops up by itself while the owner is
   seated.
7. *Add money* — the owner signs an EIP-2612 permit for the amount typed in dollars and sends
   `TokenBank.depositWithPermit` (core `depositChips`; `approve` + `deposit` when the token's
   `DOMAIN_SEPARATOR` does not match the profile). $10 suggested; at most the wallet's dollars
   (less the owner's gas reserve where money and gas are one balance); without dollars the
   profile's faucet links. Done while the game balance or a seat holds money.

**Nicknames (CLIENT §4.2).** `config.json` `names: { registry, startBlock }` (written by
`scripts/publish-beta.sh`; locally `DeployNames.s.sol` + `write-config.mjs --names`). The name
belongs to the seat owner, never the session key. The client resolves the owners it shows (lobby
seats, the open table, result banners, history) with one `namesOf(address[])` call per batch of
unknown addresses and keeps the answers for the session: no log reads. Another player's new name
shows after a reload, the owner's own change at once. Seats, the hand log, result banners,
history, the lobby preview (players and host), the top bar and Settings show the nickname with the
short address in the tooltip; the table's info tab lists each seat's nickname and full address;
without a name the short address. The input mirrors `NameRegistry.isValid` / `isReserved` (3–16
of [a-z0-9_], a letter first, no `__`, no trailing `_`, reserved prefixes; Latin capitals are
lowered while typing, and a Cyrillic or Greek look-alike is named as such) and asks
`isAvailable(name, owner)` 400 ms after typing stops. Settings → Nickname changes it (the old name
is released) or clears it.

**Session.** Built-in wallets sign all owner messages silently after unlock. After a reload the
built-in wallet is locked, but the table engines keep running with the session key derived from the
device's `S`; only owner actions (grant, gas transfer, money, rotation, revocation, a rename) ask
for the password. Session key `k` (device index): the key that already operates one of the owner's
seats (recovery from chain data after a reload or on a new device), else the stored `k`, else 0.
Settings → Sessions: rotate (`setOperator` with the new key's `OperatorConsent`, one owner
transaction per seated table), revoke the grant, send gas.

**Proofs.** The core's `WorkerProver` (behind `PriorityProver`, wrapped by
`ProgressProver` for the status card) runs the shuffle rounds, share batches, a new deck's
re-encryptions, blinds and openings in a Web Worker with `@noble/curves`, in the browser and in the
desktop webview alike; key proofs are made in place. Nothing is downloaded or cached. The table
engine prepares the seat's shuffle round as soon as `J` is known (CLIENT §5a), prepares the next
hand while the current one is played (CLIENT §5b) and plays its part of a new deck after a
community failure (CLIENT §5c). Settings → Diagnostics times a shuffle round.

**Lobby (CLIENT §4 "Lobby requests").** Every 10 s one Multicall3 `eth_call` reads `openTables`
(the tables where someone sits) and `nextTableId` at one block (`live/lobby.ts`); each table's
summary (`tableInfos`) is read once per session. Tables created or invited on this device are
listed from their summaries even when nobody sits there; recent empty public tables come from one
read of `TableCreated` and `SeatLeft` logs over the player's "hide empty" age. Private tables are
listed only for their host, seated players and invite holders. A free seat in the preview opens
the table with the buy-in dialog for that seat. The lobby chat (`live/chat.ts`, CLIENT §4.3) runs
while a lobby is shown.

**RPC hygiene.** The public endpoints are rate-limited. The RPC list is one transport
(`live/rpc.ts`, `cooldownTransport`): endpoints in order, failing over on transport errors like
viem's `fallback`, but an endpoint that answers with a rate limit cools down (2 s, doubling up to
60 s, ±20 % jitter) while the next ones take its requests, and is never retried right after a 429;
when every endpoint is limited a request waits for the first cool-down (at most 20 s in all);
reverts are final. Poll loops back off exponentially with jitter when every endpoint is limited (a
table poll at most 4× slower: obligations have deadlines), and poll modestly: the open table 1 s
(0.5 s while a hand the owner plays is running, CLIENT §5b), seated tables 3 s, lobby 10 s,
balances 15 s, RPC probes 60 s; in a hidden tab the lobby, balances and probes pause and a watched
(not seated) table slows to 30 s, while seated tables keep playing. A table poll is one request:
block number, timestamp, `tableView`, `handView`, `obligations`, `nextHand` and `redealView` in a
single Multicall3 `eth_call` where the chain has it (the profile's `multicall3`); other views read
together are batched the same way. A table engine reads the core's logs from the hand's start block by
address and keeps the table's own, decoded locally (core); they are read when the table's state
changes, once more 12 blocks later and otherwise
every 15 s, each time re-reading a 32-block overlap and de-duplicating, because a lagging backend
may answer with slightly stale logs. Transactions carry chain id, nonce, gas and fees, so viem
never calls `eth_fillTransaction` (some endpoints refuse it); fees follow the profile: max(floor,
2 × base fee) + tip (Plasma Testnet: no floor, 0.01 gwei tip); receipts are polled with
`eth_getTransactionReceipt` alone; the transactions of one session key are sent one at a time (two
at once read the same pending nonce) and re-broadcast to every enabled endpoint while they wait.

**Private tables and invites.** The host derives a per-table invite key from `S`
(`deriveInviteKey`, `n` = rotation counter), creates the table with its address as `inviteSigner`
(predicting the id with `nextTableId()`; if another table was created first, `setInviteSigner`
with the key for the real id), and shares `…/#/join/<tableId>/<inviteKey>`. The joiner signs
`Invite(tableId, owner)` with the link's key; the key stays in the fragment and in this device's
store. "Rotate link" (create dialog, or the host's lobby preview) sends `setInviteSigner` with key
`n + 1`. A link whose key is no longer the table's `inviteSigner` is refused when opened ("no
longer works, ask for the new link") and before a join — no prompt, proof or transaction.
`createTable` is sent by the session key with the owner's grant, so the table's host is the owner
wallet and the session key its host operator (PROTOCOL §4.1); host calls go out from that session
key while this device has it, else from the owner wallet.

**Tables.** For the open table and every table where the owner is seated a `TableEngine` reads the
snapshot (all views at one block), the hand's events incrementally, derives the hand and seat keys
from `S`, recovers the own hole cards, and runs the core planner with Auto protocol always on and
the triggers `startHand`, `settle`, `timeout`, `evict` (CLIENT §4 trigger rule: the designated seat
sends `settle` and `startHand` at once, the others back it up after 1 s plus 0–2 s; a random
0–3 s before `timeout` and `evict`; then re-read, re-plan, `eth_call` simulation inside
`sendContractTx`; never `timeout` on the own seat). Betting is manual; a fold is built with its
release-share proof (`buildFoldCall`) and the action bar stays locked until the transaction is
mined. The result banner shows only a hand that ended while the table was open, and "you" means
the viewer's seat in that hand's roster (seats change hands between hands); older results are in
the History tab. While the owner's seat is in a running hand the window asks before closing, a
folded or all-in player sees the stay-online warning, and "Leave" explains that obligations
continue until the hand ends.

Engines of tables where the owner is seated keep running whatever the screen: an engine whose own
snapshot shows the owner seated, or that is building or sending an obligation, is never stopped,
even if the lobby scan has not seen the seat yet (`wantedEngines`, unit-tested).

After the owner's fold the status says "You folded" and whether this device still owes shares
(stay online) or nothing (leave after the hand); Settle has no deadline, so it never shows
"Deadline passed" — it shows "Hand over — settling…". A finished hand stays on screen — board,
shown cards, winners and the result banner — for 6 s after `HandEnded` (3 s without a showdown),
even if the next hand has started (its progress shows in the status pill as "Next hand"); the hold
ends at once when the next hand deals this player's cards or asks for a bet. This client's
automatic `startHand` waits after the previous hand ended (`startPauseS`, wall clock), on top of
the trigger wait: 5 s when hole cards were shown, 3 s after a fold with board cards out, none when
no card was turned face up (everyone folded preflop).

**Amounts.** Dollars (default) or big blinds of the table: a switch in the table footer (next to
"Sit out next hand", same style) and in Settings (per device, `localStorage`). Stacks, bets, pots,
result banners, the hand log, history, the action bar and the raise input (typed in the chosen
unit: "12.5" BB) follow it; lobby blinds and buy-ins stay in dollars.

**Table windows.** "Open", "Watch", a free seat and "Open table" open the table in its own browser
window (`tp-table-<id>`, focused if already open; a blocked pop-up falls back to in-app). Every app
window is a full client, so one table could have several engines: Web Locks (`live/locks.ts`) make
it exactly one — the table's own window holds `tp-table:<chain>:<core>:<owner>:<id>` (it steals it
on open), other windows queue for it and the first of them takes over if the table window closes
or reloads; a window that does not lead a table runs no automation for it and does not poll it
unless it shows it. One session key's transactions go one at a time across windows (a Web Lock
around nonce read, send and receipt). While the seat is in a hand the table window's close guard
asks, and a note under the seat says whether another app window would continue the protocol. A
table window shows only its table (CLIENT §4 "Table windows"): no app menu (`App.tsx`,
`tableWindow.ts`); links to other pages open in the main window, another table in its own window,
and the setup wizard stays and leads back. Its side panel has the table's **History** tab
(`live/tableHistory.ts`: the table's own logs by topic filter, newest page first). After the player
left the table (`ui/table/leaveWatch.ts`) and once `canCloseWindow()` allows it, it counts down and
closes itself (`ui/table/LeftTableDialog.tsx`). A built-in wallet stored on the device counts as
connected even while locked in a new window (its session key plays; owner actions such as a rename
ask for the password there). The desktop shell keeps a single window: tables switch in-app.

**Money and the wallet panel (CLIENT §3.3).** One chip is one cent of the network's dollar token
(`TokenBank`, PROTOCOL §3.1): `fmt.chips` shows dollars (`Intl` currency format: `$12.50`,
`12,50 $`), inputs take dollars (`parseDollars`), and the words "gas" and "chips" are not shown.
The wallet has two balances: its dollars (the token, shown in dollars) and its gas (the network's
coin, shown in its unit, e.g. XPL, or in dollars where it is the dollar token). The header
balances (game balance, wallet) open Settings → Wallet (`ui/screens/WalletPanel.tsx`, forms in
`MoneyForms.tsx`): the game balance large with **Add money** (permit + `depositWithPermit`, wallet
dollars → bank; where money and gas are one balance it keeps the owner's gas reserve) and
**Withdraw** (`withdraw(to, amount)` to "My wallet" or another address); money at tables (per
seat, with Leave), the wallet's dollars, a "For network fees" card with the wallet's gas (only
where gas is a separate token), each with the profile's faucet links, and the session key's money
"for move fees" with "Return to wallet" (all but the fee; not while the seat is in a hand). Costs
shown wherever money is spent are each action's measured gas (`model/costs.ts`) times the current
gas price (base fee + the profile's tip), in dollars at the gas token's market price, read once per
load from the profile's `gasUsdFeeds` (`live/price.ts`; in the token while unknown). Leaving
returns stack + bond to the game balance (`release`). Joining with too little game balance
deposits the shortfall first. The account menu (avatar / nickname) has Wallet, Nickname, "Revoke
session on chain" (`revokeGrant`, one owner transaction), "Disconnect" (forgets the connection,
the master secret and the session data on this device; warns while a seat is in a hand) and, for
the built-in wallet, "Forget built-in wallet" (only once its backup is saved).

**Hand history (CLIENT §4 "Table history").** Per table, in its side panel: one `eth_getLogs`
filter per window with topic 1 = the table id, read backwards from the head page by page and
grouped by hand. Owners at hand start, posted blinds (min(blind, stack one block before
`HandStarted`)) and the hand's time come from one Multicall3 call at that block when the RPC
serves historical state, else the nominal blinds and the `HandStarted` block's time.

**Diagnostics** (Settings): build version and commit, shell, user agent, prover mode, the public
config values (network, RPC list, core, bank, start block, verifiers), wallet kind with owner and
session addresses, the open table, table engine states (planner reasons, in-flight action keys,
last read error), lobby chat relays, the RPC endpoints in use and recent RPC errors, recent
transaction hashes and the last 50 log lines. Never keys, the master secret, grant signatures or
invite keys; any other 0x + 64-hex string is masked as a second line of defence, and every URL not
in `config.json` keeps only its origin (a custom RPC may carry an API key) (unit-tested).

## Desktop shell

`src/wallet/desktop.ts` loads `desktop/adapter/index.ts` lazily (a 2 kB chunk, only inside Tauri)
and uses `isDesktop`, `walletStore`, `saveFile` (backup files through the shell's "Save as"
dialog) and `setCloseGuard`. The app's external links (the faucets) are plain `target="_blank"`
links, which the shell's opener plugin sends to the system browser. `@tauri-apps/api` 2.13.0 is pinned in `app/package.json` and deduplicated, so a build
needs no packages from `desktop/`, only `npm ci` in `client/core/` and `app/`. The shell has a
single window: tables open in-app there (no `window.open`).

## Versions (exact pins in `package.json`)

| Package | Version | Notes |
|---|---|---|
| react, react-dom | 19.3.1 | |
| viem | 2.58.13 | same as the core (deduplicated) |
| @trust-poker/core | `file:../client/core` | its own pins: @noble/curves 2.5.0, @noble/hashes 2.5.0, viem 2.58.13 |
| @tauri-apps/api | 2.13.0 | same as `desktop/` |
| @fontsource-variable/inter | 5.3.2 | |
| vite | 8.4.4 | dev |
| @vitejs/plugin-react | 6.3.1 | dev |
| vitest | 5.1.2 | dev |
| typescript | 7.0.2 | dev |
| @types/react / react-dom / node | 19.3.4 / 19.3.0 / 26.6.12 | dev |
| playwright-core | 1.66.0 | dev (e2e, screenshots, live runs) |

## Sources for external facts

| Fact | Source |
|---|---|
| Plasma Testnet (the beta network): chain id 9746, RPC, explorer, XPL gas, Circle USDC and its permit domain, faucets, price feeds (verified 2026-12-01) | `networks/plasma-testnet.json` (`verified`, with its sources), `docs/DEPLOYMENT.md` |
| Plasma (real money): chain id 9745, RPC, explorer, XPL gas, USDT0 and its permit domain, bridge and markets, price feeds (verified 2026-12-30) | `networks/plasma.json` (`verified`, with its sources), `docs/DEPLOYMENT.md` |
| PBKDF2-HMAC-SHA256 work factor (OWASP: 600,000) | https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html (see `src/wallet/keystore.ts`) |
| Inter, SIL OFL 1.1 | https://github.com/rsms/inter/blob/master/LICENSE.txt |
| One chip = 0.01 of the dollar token (`TokenBank.UNIT = 10^(decimals − 2)`, 1e4 for 6-decimal USDC) | `contracts/src/TokenBank.sol`; the token's decimals in `networks/<id>.json` |

Third-party notices: [`NOTICES.md`](NOTICES.md).
