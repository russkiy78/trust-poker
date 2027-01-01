# Trust Poker bots

Bot players for Trust Poker on a test network of `networks/` or a local anvil. They keep public
tables company: when a person sits at a public table that admits bots and seats are free, bots
join, play honest hands with a playing style of their own, and leave when the person is gone. They
are ordinary clients built on `@trust-poker/core` — the same planner, executor, prover inputs and
session flow as the app (`docs/CLIENT.md` §3.2, §4) — so every protocol obligation (keys with
their escrows, shuffles, shares, releases, recovery shares for a player who left a resilient hand
(PROTOCOL §8.11), a new deck after a community failure (§9), showdown reveal) and every escrow
complaint (§6.13) runs automatically, and a bot only ever sees its own cards and what the table
shows every player.

TEST NETWORKS ONLY: chips are bought with the network's test dollar token (`TokenBank`, one chip =
0.01 of it); gas is paid in the network's gas token (XPL on Plasma Testnet). The network profile
(`networks/<id>.json`) must be a test network, and its deployment record
(`contracts/deployments/<id>.json`) must be of the core this checkout plays: it names the dollar
`token`, `verifiers.sigma`, `verifiers.shuffle`, and `RedealLib` among the core's libraries (a
record of an older core is refused). At start the bots check that the core's `sigmaVerifier()` /
`shuffleVerifier()` match the record.

## Strategies

A strategy's name is `<kind>-<style>`. The kind is what the bot declares when it joins a table
(PROTOCOL §4.2: `botKind`, medium = 1, strong = 2), and tables limit bots per kind. `sim-…`
strategies are sparring partners for the off-chain simulator only; `fill`, `start` and `join`
refuse them.

| Name | Kind | Play |
|---|---|---|
| `medium-loose` (default) | medium | Equity-based, medium-wide ranges by position, value bets, bluffs and semi-bluffs |
| `medium-tight` | medium | The same engine, tight-aggressive: narrow ranges, wide margins, few bluffs |
| `medium-aggro` | medium | The same engine, loose-aggressive: the widest ranges, frequent light re-raises and bluffs |
| `strong-exploit` | strong | Learns every player's habits from the public actions, keeps a Bayesian range of each opponent within the hand, decides by expected value with fold equity |
| `sim-simple`, `sim-station`, `sim-random` | — | Simulator baselines: rule-based by made hand; always check or call; weighted random |

Details of each are in [Strategy details](#strategy-details); `sim` measures them against each
other.

## Limits

- **At most five bots at a table.** `--bots-per-table` (fill daemon, default 5) and `join --count`
  accept 1..5; heads-up tables get one bot.
- **The table decides which bots may sit** (PROTOCOL §4.1): `maxMediumBots` and `maxStrongBots`
  are set by its creator and are 0 and 0 unless the creator chose otherwise, so a table gets no bot
  by default. Every seat that declared a kind counts against that kind's limit, bots of other
  processes included; the core refuses a declared bot over the limit (PROTOCOL §4.2), and the bots
  check it before sending anything. When the host of a private table lowers a limit below the bots
  seated (PROTOCOL §4.3), the core keeps them; ours of that kind leave after the running hand, the
  excess only, highest seats first.
- **Private tables only by invite link** (`join --invite`); the fill daemon fills public tables only.
- **Never without a person:** a bot starts a hand only while a person is seated and ready, and
  leaves when no person has been seated for 2 minutes (`--idle-leave`). A person sitting out keeps
  the bots seated but starts no hand (neither do the bots, nor the app, docs/CLIENT.md §4); a
  newcomer waiting for the big blind is ready, so the hands until the big blind reaches them may deal
  in the bots alone (PROTOCOL §5).
- One table per bot.

## Running on a local anvil

`npm run test:local` (in `bots/`) runs a whole session unattended: a throwaway anvil, the
contracts, a scripted person and two bots (see [Tests](#tests)). To play against the bots yourself,
from the repository root:

```bash
export PATH="$PWD/.tools/bin:$PATH"                  # pinned Node and Foundry (make tools)
make deps && (cd bots && npm ci) && (cd app && npm ci)   # once

(cd app && npm run dev:chain)   # terminal 1: anvil on 127.0.0.1:8545, contracts, the app on :5180

# terminal 2: the local deployment in the form the bots read, then the fill daemon
node client/core/scripts/write-deployment.mjs --rpc http://127.0.0.1:8545 --chain-id 31337 \
  --local contracts/deployments/local.json --out bots/.run/local-deployment.json
node bots/cli.mjs fill --network local --deployment bots/.run/local-deployment.json --bots anvil:6,anvil:7
```

Open the app on `http://127.0.0.1:5180`, take money from its dev faucet, create a **public** table
that allows medium bots and sit down: within a few seconds a bot takes a seat and starts the hand
once you are ready. On anvil the bots use anvil's public dev accounts (`anvil:<n>`, n = 1..10) and
mint the local `TestDollar`s their chips need; `--bots` is required. `--names <address>` (the
registry in `contracts/deployments/local-names.json`) gives them nicknames. Ctrl-C makes them
leave.

## Running on a test network

1. **Keys, outside the repository.** `bash scripts/new-keys.sh plasma-testnet` writes fresh
   testnet keys to `~/.config/trust-poker/plasma-testnet.env` (permissions 600; `DEPLOYER`,
   `PLAYER1..3`) and prints the addresses only. The default bots are `PLAYER1` and
   `PLAYER2`; `PLAYER3` is kept for playing by hand and never used as a bot. More bots: an
   `<id>-<suffix>.env` with `PLAYERn` keys (`<id>-lobby.env` is part of the default roster).
   `TRUST_POKER_ENV_DIR` moves the directory. Keys are read into memory only: never from a command
   line, never logged or written anywhere.
2. **Funds.** Send each bot address gas and test dollars from the network's faucets (listed in
   `networks/<id>.json`; `status` prints the addresses and balances). The bots deposit the chips
   they need themselves and move gas to their session keys.
3. **RPC.** By default the profile's public endpoints. Your own: `--rpc <url>[,<url>…]` (logs show
   the host only, since a URL may carry an API key; other users of the machine can still see a
   command line). With two or more endpoints the bots confirm secret-dependent inputs on two of
   them (see [Behaviour](#behaviour)).
4. **Run** (from the repository root):

```bash
export PATH="$PWD/.tools/bin:$PATH"
make deps && (cd bots && npm ci)   # once

node bots/cli.mjs status       # bots, balances, nicknames, seats, daemon
node bots/cli.mjs start        # fill daemon in the background (--network <id>, default the beta network)
tail -f bots/.run/fill.log     # what the bots do ("bot_ace t#7 h#3 call 20")
node bots/cli.mjs stop         # bots finish their hands, leave (chips back), daemon exits
```

Then open the app, create a **public** table that allows medium bots (or sit at one) and wait up
to ~10 s: a bot takes a seat and starts the hand once you are seated and ready.

Private table: send bots with the invite link (the key stays in this process; never logged):

```bash
node bots/cli.mjs join --invite "https://…/#/join/12/0x…" --count 2   # 2 bots; Ctrl-C makes them leave
node bots/cli.mjs join --table 12 --seat 3 --buy-in 1500             # a public table, one bot
```

`join` runs in the foreground and ends when the bots have left (no person seated for 2 minutes, or
Ctrl-C). `--count` is the number of bots at the table in all (1..5, default 1), `--buy-in` is in
chips. Do not run `join` with the same bots while the fill daemon uses them.

Everyone out: `node bots/cli.mjs leave --all` (stops a running daemon first; seated bots finish a
running hand, then leave; chips return to the owners). `--sweep` also sends the session keys' gas
back to the owner wallets.

### Activity report (`activity`)

`node bots/cli.mjs activity` prints what happened in the last 24 hours on both networks of the app
(`networks/index.json`): a report for test money, then a separate one for real money; their amounts
are never added up. `--network <id>` reports that network only. The report only reads the chain: the
bots themselves still refuse a network with real money. The window is one of `--hours <n>`, `--days
<n>`, `--week` (Monday 00:00 UTC to now; `--week <date>`: the whole calendar week of that date) or
`--from <time> [--to <time>]` (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, UTC unless a zone is given);
`--json <file>` also writes the reports as a JSON list, one entry per network. It needs no keys and
sends no transaction. A weekly report reads about 600,000 blocks and takes a few minutes at the
public endpoints' rate; `--no-gas` skips the receipts and is faster.

On each network it reads every core that was live during the window: the network's deployment
record, the earlier versions of that record in git (a redeploy replaces it) and records named with
`--record <file>[,<file>…]` (retired deployments kept outside the repository). Each core's logs are
decoded with the ABIs of the commit it was deployed from (the record's `source.commit`, else the
commit that recorded it). From each core: its logs (seat and table events from its deploy,
everything else in the window), its bank's deposits, withdrawals and burns, its `TableChat`,
`tableView` of the tables where someone sits at the window's start and end, and the `NameRegistry`.
With the gas: the receipts of every transaction that left a log there in the window and the senders'
nonces.

The report gives:

- **Summary**: people active, sat down, played (dealt into a hand), played with other people, new on
  the network (no seat, deposit or nickname before the window at the known cores and the
  `NameRegistry`) and how many of them played; hands; people's money added and withdrawn, won and
  lost at the tables and their gas; the same for **you** (bots, your own accounts, the deployments
  made in the window) and what the banks burned (lost frozen amounts, PROTOCOL §10.4); a **check**
  that people + you + burned sum to zero chips (it does unless a hand was running at the window's
  start or end).
- **By day** (windows over a day): hands, hands with two or more people, bots only, people who
  played, new people, money added and withdrawn, chat.
- **Tables** played and created (with several cores, ids are `<deploy date>:<table id>`), each with
  its blinds, hands, hands with two or more people, hands dealt to bots only, the people and the
  number of bots seated, the time of its first and last hand, its creator and table-chat messages.
- **Hands** by outcome; people's timed-out actions and penalties.
- **People**: everyone who sat down, with nickname, whether new, tables, hands, hands with other
  people, time seated, result (chips that left the tables or sit there at the end, minus chips
  brought in or sitting there at the start of the window), pots won, timeouts, penalties, money
  added and withdrawn, gas and transactions sent, chat; then those active without sitting down.
- **Your accounts** and **bots** in the same columns, and **gas** by group (people, your accounts,
  bots, others' triggers, deployments) in the gas token and dollars (the profile's price feeds).
  Transactions that left no log (failed ones, gas sent to session keys) are counted, not priced.

A bot is a seat that declared a bot kind at `join` (PROTOCOL §4.2) or an owner whose nickname starts
with `bot_`. Your own accounts are the `*_ADDRESS` values of the env files under
`~/.config/trust-poker` (deployer, test players; keys are not read); without those files everyone
but the bots counts as people. Gas goes to a seat's owner when sent by the owner or by one of its
session keys (the seat's operator). Watching a table or opening the app leaves nothing on chain and
is not counted. The networks are read at the same time, each at its own rate (`--rps` is per
network); if one cannot be read, the other's report is still printed and the command exits with 1.
`--rpc` needs `--network`, and a `--record` file goes to the network of its chain id. The RPC must
serve `eth_getLogs` over the profile's `rpc.logsBlockRange`, historical state (nonces and
`tableView` at the window's start) and JSON-RPC batches (the public endpoints of Plasma and Plasma
Testnet do).

## Bots and keys

Identities are `<file>:<PLAYERn>`, where `<file>` names an env file of the network, `<id>` or
`<id>-<suffix>` (`~/.config/trust-poker/<file>.env`). A bot's key is `PLAYERn_PRIVATE_KEY` of that
file; a `PLAYERn_ADDRESS` there must match it.

| Identity | Key | Notes |
|---|---|---|
| `<id>:PLAYER1`, `<id>:PLAYER2` | `~/.config/trust-poker/<id>.env` | e.g. `plasma-testnet:PLAYER1` |
| `<id>-<suffix>:PLAYERn` | `~/.config/trust-poker/<id>-<suffix>.env` | `<id>-lobby:PLAYER1..3` join the default roster if that file exists |
| `anvil:<n>` | anvil dev account n (1..10) | local chain only |

Default roster on a test network: `<id>:PLAYER1,<id>:PLAYER2`, plus `<id>-lobby:PLAYER1..3` if
that env file exists (`--bots` picks others, e.g. `--bots plasma-testnet:PLAYER1`). `<id>:PLAYER3`
is refused as a bot; only `PLAYERn` keys can be bots (`DEPLOYER` keys are never used).

Every seat owner that is not in the roster and did not declare itself a bot counts as a person
(nicknames do not matter). Bots of another process count as bots through their declaration
(PROTOCOL §4.2): they take part of their kind's limit and keep no table alive. Do not use the
roster's keys elsewhere while the daemon runs (e.g. `app/scripts/live-lobby.mjs` uses the
`<id>-lobby` keys): the daemon resumes every seat its owners hold and would play it too.

Per bot, as a real client does (CLIENT §3.2): master secret from the owner key (`MasterKey`
signed twice), session key `k = 0`, a `SessionGrant` for any table (24 h, signed in process,
renewed when it nears expiry or its budget), session gas topped up from the owner to the
profile's session budget when it falls below what the largest transaction needs (core
`sessionGasBudget` at the current fees; `--session-gas` overrides), `join` sent by the session key
(funds lock from the owner). When the owner's free chips are short of a buy-in, top-up or bond,
the owner deposits exactly the missing chips in the dollar token (core `depositChips`: a permit
signature and `depositWithPermit`, else `approve` + `deposit`; log line
`deposited $11.00 (had $0.00, need $11.00)`), if its wallet holds those dollars; otherwise the join
or top-up fails with an error naming the owner address, the missing dollars and the profile's
faucets. On the local anvil the owner first mints the `TestDollar`s it lacks. Chips stay in the
owner's bank balance between tables (bots never withdraw). On first start each owner without a
nickname registers one in `NameRegistry` (`bot_ace`, `bot_river`, … with a digit when taken;
`--no-names` skips it). An existing name is kept.

## Behaviour

- **Fill** (`fill` / `start`): the lobby (PROTOCOL §4.6: one `openTables` call, then `tableView`
  of the tables where a bot of the roster sits or that admit bots and have someone else ready) is
  scanned every 10 s. A public table gets bots while a person is seated, ready and not leaving and
  seats are free, and only bots of a kind the table allows (see [Limits](#limits)). A seat that
  declared itself a bot (any roster) counts against its kind's limit and is never taken for a
  person.
- **Kind**: each bot's kind is the prefix of its strategy's name (`src/policy/strategy.ts`
  `strategyKind`) and is declared in `join`; `join --invite` says before sending anything when the
  table admits no more bots of that kind.
- **Hands**: a bot calls `startHand` only while a person is seated and ready, as soon as the last
  hand has ended (`--hand-pause` can add a pause; CLIENT §4 trigger rule: no wait for the
  designated seat, a short random one for the others, re-read, simulate). One bot per table also
  runs `settle`, `timeout` (never on its own seat) and `evict`. The bots prepare the next hand's
  keys and shuffle rounds while a hand is played (PROTOCOL §6.10).
- **Leaving**: no person seated for 2 minutes (`--idle-leave`) → leave. A person who leaves mid-hand
  makes the bots leave at the end of that hand, and so does a bot's own gas falling below the
  minimum (below); a leaving bot keeps fulfilling its obligations until the hand is over.
- **Betting**: the bot acts as soon as it sees its turn (`--think` can add a pause, never closer
  than 15 s to the action deadline). Every action is checked against PROTOCOL §7
  (`src/policy/legal.ts`) and names the turn it answers (handId, street, currentBet of the
  snapshot the bot decided on, PROTOCOL §7.2); a `StaleAction` revert means the turn moved on, and
  the bot decides again on a fresh snapshot. Folds carry the release shares.
- **Secret-dependent inputs** (THREAT_MODEL §4.5): with two or more RPC endpoints (the Plasma
  Testnet profile lists two; `--rpc` replaces the list) the chain data behind every share,
  release, escrow, complaint, recovery share, hole re-encryption and opening is confirmed by two
  endpoints first (core
  `quorumConfirm`); the c1 of the bot's own hole cards is recorded once the deck is final
  (`ownHoleC1`). A refused or unconfirmed input makes the bot wait and retry, it is not an error.
  Signed transactions go to every endpoint and are re-broadcast while waiting (core
  `sendContractTx` `broadcast`).
- **Seat upkeep** between hands: top-up back to the buy-in when the stack is below 30 BB, rebuy
  when busted (then sit in), bond restored; within the session grant, else by the owner.
- **Gas**: checked once a minute per bot (`fill` and `join`). Below the profile's budgets at the
  current fees (owner + session; `--min-gas` overrides) the bot joins no table, a seated bot leaves
  at the end of its hand, and it warns every 10 min, naming the profile's gas faucets. The minimum
  leaves the session key enough to finish that hand and leave: a seated bot whose session key ran
  dry could not send its next transaction, stalling the hand to its deadline at the cost of its
  bond penalty.

## Strategy details

`--policy <names>` picks the strategies; a comma list gives the roster's bots these strategies in
turn (e.g. `--policy medium-tight,medium-loose`); `status` and the log's start lines show each
bot's.

| Name | Play |
|---|---|
| `strong-exploit` | Bot kind *strong* (`src/policy/strong.ts`). Learns every player's habits across hands from the public actions (`src/policy/model.ts`: VPIP, PFR, re-raises, folds to raises, postflop aggression, folds to bets; a stranger counts as the population average, a small sample is shrunk toward it) and keeps a Bayesian range of every live opponent within the hand: each action seen multiplies the 1326 combinations' weights by how likely that player's style makes it with that hand (`src/policy/ranges.ts`; preflop by starting-hand percentile, on the board by the combination's strength there, draws counted; a raise over a bet needs about two pair or better from a typical player — two dozen percentile points above a bet — and is bluffed half as often). Preflop it plays the `medium-loose` frame against the raiser's tracked range (value re-raises with its top, calls when realized equity beats the pot odds), steals more against blinds that fold a lot, and against a wide raiser in a two-way pot re-raises light when that beats calling by EV (the raiser's fold rate, its continuing and re-re-raising part). Postflop it compares check or fold, call, and bets or raises of ⅓, ⅔, 1 pot and all-in by expected value: each opponent folds the part of its range below the strength its style needs to call that size, so it bluffs players who fold and value-bets thinner and never bluffs players who do not. Near-equal options are mixed at random. Reads the hand's actions from the core's events (`src/handlog.ts`); without them it plays `medium-loose`. The book is saved in `bots/.run/opponents-<network>.json` (public habits per owner address) |
| `medium-loose` (default) | Equity-based (`src/policy/profiles.ts`), medium-wide. Preflop: opens the top 13 % (early) to 42 % (button) of starting hands, 62 % heads-up; raises 2.2–2.8 BB, more over limpers; limps behind limpers with pairs and suited hands; facing a raise it re-raises the top ~28 % of the raiser's estimated range (an open is taken as the top 22 %, a re-raise 8 %, more 3.5 %), sometimes bluff-re-raises suited aces and suited broadways from late position, calls when its equity against that range beats the pot odds by 3 points (pairs and suited hands less when deep) with the top 32 % of hands cold — any hand it raised itself this street (an opener facing a small re-raise goes by the price) or in the big blind — else folds. Postflop: Monte Carlo equity against each remaining opponent's estimated range (narrower the more chips per player are in the pot; players still in mostly hold hands that connect with the board — a pair with a hole card or a draw — a bettor more so); bets for value from 58 % heads-up (less multiway), raises from 74 %, commits from 85 % or a low stack-to-pot ratio; calls when equity beats the pot odds by 3 points (draws less when deep); bluffs when checked to heads-up 30 % flop / 15 % turn / 8 % river (on the river only with nothing: a pair made with a hole card checks), multiway 8 % on the flop; bets draws 45 % of the time, sometimes raises a flop bet with a draw |
| `medium-tight` | The same engine, tight-aggressive: opens the top 9 % (early) to 26 % (button), 42 % heads-up; re-raises the top 20 % of the raiser's range, never bluff-re-raises, never limps, calls a raise only with the top 16 % (any hand in the big blind or after its own raise by pot odds) and 8 points above the pot odds; value bets from 64 %, raises from 80 %; calls postflop 7 points above the pot odds; bluffs rarely (12 % heads-up on the flop, 4 % turn, never on the river or multiway) |
| `medium-aggro` | The same engine, loose-aggressive: opens the top 16 % (early) to 55 % (button), 75 % heads-up; re-raises the top 35 % of the raiser's range and bluff-re-raises suited aces and broadways often; calls 2 points above the pot odds; value bets from 55 %, raises from 70 %; bluffs heads-up 45 % on the flop, 25 % turn, 15 % river, multiway 12 %; bets draws 60 % of the time |
| `sim-simple` | Simulator only, a baseline: preflop by starting-hand group: premium (JJ+, AK) raise / re-raise; good (88–TT, AQ, KQ, ATs+, KJs) raise, call small raises; speculative (small pairs, suited aces and connectors, broadways) limp or call cheap raises, fold to big ones; the rest fold (free check in the big blind). Postflop by made hand on the visible board: monster (set, straight+) bet/raise ⅔–1 pot and may go all-in; strong (two pair, overpair, top pair good kicker) bet ½–¾ pot, call up to a pot-sized bet; medium (top/middle pair, pocket pair) check, call moderate bets; draws call with pot odds; weak check/fold, 10 % bluffs heads-up. All-in only with a monster or a short stack |
| `sim-station` | Simulator only. Always check or call |
| `sim-random` | Simulator only. Weighted: check 60 % / bet 37 % / all-in 3 %; facing a bet fold 20 % / call 55 % / raise 22 % / all-in 3 % |

The equity strategies use only what a player sees (own hole cards, revealed board, position,
bets, pot). Their pieces: `src/policy/eval.ts` (7-card evaluator, the order of PROTOCOL §10.3),
`src/policy/preflop.ts` (the 169 starting-hand classes ordered by equity against one and three
random hands, computed once per process with a fixed seed: same order in every run),
`src/policy/equity.ts` (Monte Carlo equity against ranges, optionally weighted toward hands that
connect with the board; 600 samples per decision preflop, 900 postflop), `src/policy/position.ts`
(position and players behind from the order of action of PROTOCOL §5).

### Strategy tournaments (`sim`)

`node bots/cli.mjs sim --players strong-exploit,medium-loose,medium-tight,sim-simple,sim-station,sim-random --deals 3000`
plays the line-up off chain (no network, no keys) on `src/sim/holdem.ts`, a hand engine with the
core's rules (blinds and order §5, betting §7, side pots and odd chips §10.2, hand strength §10.3;
every decision goes through the same `isLegal` check as on chain). Duplicate format: each deal is
played once per seat rotation, so every strategy plays every seat's cards; stacks start at
`--stack-bb` (100) every hand. It prints big blinds won per 100 hands with a 95 % confidence
interval per strategy. Defaults: the line-up above, `--deals 200`, `--seed 1` (a run is
reproducible).

Results with `--seed 1` and 100 BB (heads-up `--deals 15000` = 30,000 hands per pair,
six-handed `--deals 10000` = 60,000 hands; ± is the 95 % interval):

| Line-up | Result (BB/100) |
|---|---|
| `strong-exploit` vs `medium-loose`, heads-up | +37 ± 10 |
| `strong-exploit` vs `medium-tight`, heads-up | +75 ± 9 |
| `strong-exploit` vs `sim-simple`, heads-up | +36 ± 7 |
| `strong-exploit` vs `sim-station`, heads-up | +765 ± 25 (`medium-loose`: +308 ± 12) |
| `medium-loose` vs `sim-simple` / `medium-tight`, heads-up | +22 ± 6 / +10 ± 6 |
| `medium-tight` vs `sim-simple`, heads-up | +9 ± 5 |
| `medium-aggro` vs `medium-loose` / `sim-simple`, heads-up | +10 ± 6 / +31 ± 7 |
| six-handed, `strong-exploit`, `medium-loose`, `medium-tight`, `sim-simple`, `sim-station`, `sim-random` | `strong-exploit` +697, `sim-simple` +355, `medium-loose` +292, `medium-tight` +193 |
| six-handed, two each of `strong-exploit`, `medium-loose`, `medium-tight`; one `strong-exploit` against five `medium-loose` | all within ±5 of zero |

So `strong-exploit` beats the medium strategies heads-up and takes far more from weak, predictable
players (its opponent model), but six-handed among the equity-based medium strategies alone it only
breaks even: it decides one step at a time.

## Options

`node bots/cli.mjs help` lists them: `--network <id>` (default the beta network of
`networks/index.json`, for `activity` both networks there; `local` with `--deployment
<deployment.json>` for anvil), `--bots <ids>`, `--policy <names>` (default `medium-loose`),
`--bots-per-table <n>` (1..5, default 5), `--max-players <n>` (players per table, people included;
default the table's seats), `--tables <ids>` (fill only these), `--think <s>` or `<min>-<max>`
(default 0), `--idle-leave <s>` (120), `--hand-pause <s>` (0), `--buy-in-bb <n>` (100),
`--top-up-below-bb <n>` (30), `--min-gas <amount>` and `--session-gas <amount>` (in the gas token;
default the profile's budgets), `--poll <s>` (1 on a test network, 0.3 on anvil), `--lobby <s>` (10,
anvil 2), `--rps <n>` (default the profile's `rpc.requestsPerSecond`, 10 on Plasma Testnet, else 3;
anvil 50), `--rpc <urls>` (default the profile's list), `--names <address>` (default
`contracts/deployments/<id>-names.json`) / `--no-names`, `--json-log <file>`, `--seed <n>`,
`--verbose`. `start` takes the same options as `fill` and writes `bots/.run/fill.log` and
`bots/.run/fill.jsonl` (events and every transaction with gas, fee, proving and send time). `sim`
takes `--players <names>` (2..9, any strategy), `--deals <n>`, `--seed <n>` and `--stack-bb <n>`.

## Costs

On Plasma Testnet a heads-up hand to showdown (about 10M gas for both players,
`docs/ARCHITECTURE.md` §10) costs about 0.0001 XPL at the profile's fees (a priority fee of
0.01 gwei over a base fee of a few wei). Chips come on top on any network: the default buy-in of
100 BB costs $10 of the dollar token at a 5/10 table, plus the bond (default 10 BB = $1), paid by a
deposit and returned to the owner's chip balance on leaving, less losses. A bot whose owner lacks
the dollars for the missing chips does not join (the join fails and is retried after 10 minutes;
the warning is logged once per half hour per bot, also when a seated bot cannot top up). Fund the
owner address shown by `status` from the profile's faucets (dollars and, where it is a separate
token, gas); the bot moves gas to its session key itself.

- **RPC**: the process shares one client: a token bucket over every request (the profile's
  `rpc.requestsPerSecond`, `--rps`) with a process-wide pause after a rate-limit answer, and three
  lanes — *high*: the table runners (snapshots, obligations, turns, triggers) and every
  transaction being sent; *normal*: the rest; *low*: the next hand's preparation, the lobby,
  upkeep. A request goes out when its due time comes first: its arrival plus its lane's delay
  (0, 1 s, 4 s), so optional work does not delay a turn or an obligation and nothing starves (the
  lane follows the async call chain, `AsyncLocalStorage`). The RPC list is used in order; an
  endpoint that answers with a rate limit or a transport error cools down while the next one takes
  its requests; the profile's `rpc.retryCodes` are retried on the same endpoint. Where the chain
  has Multicall3, a table snapshot is one `eth_call` and concurrent reads are batched into one;
  the c1 of the used cards is read once per hand for all bots of a table, the base fee is reused
  for 3 s and the fee is taken from the receipt already read (core `sendContractTx`). Tables are
  polled every `--poll` (1 s) during a hand and while a person sits there, every 3 s otherwise; the
  lobby every 10 s. The daemon logs `rpc: {requests, rateLimited, failovers, …, byMethod}` every
  30 minutes and at exit. The app in a browser on the same IP shares the endpoints' limits; with
  several busy tables lower `--rps` or add `--rpc` endpoints.
- **CPU**: prover jobs (shuffle rounds, share batches, escrows, a new deck's re-encryption, blinds
  and openings; PROTOCOL §2) run in the process itself (core `LocalProver`), one at a time,
  obligations before the preparation of the next hand (core `PriorityProver`); a seated bot's
  shuffle round is prepared as soon as the hand's J is known (CLIENT §5a). Nothing is downloaded
  and there are no proving keys.
- **Tables**: one table per bot, so at most two tables with the default roster (five with an
  `<id>-lobby.env`).

## Tests

| Command | |
|---|---|
| `npm test` (in `bots/`) | Unit: §7 legality (incl. random states), hand reading, the 7-card evaluator (against a reference evaluator on random hands), Monte Carlo equity, board connection and the starting-hand order against known values, positions (§5), strategies (`medium-*`: ranges by position, value re-raises, pot odds, bluff frequencies, regressions of live hands; `strong-exploit`: opponent model, ranges, bluffs only players who fold; every strategy legal in random situations, reproducible with a seed), the simulator (side pots, odd chips, heads-up order, short all-in raises §7.3, chips conserved in random games of 2..9 players; the medium and strong strategies beat the random and calling-station bots), fill logic over lobby snapshots and bot limits per kind, lobby reads, deployment records (an older core's record is refused), invite links, nicknames, CLI options, real money (refused by every command but `activity`, and by the engine), the activity report (the networks it reads, seats across the window's start, people, own accounts and bots apart, new people, results checked against the burned chips, several cores, gas by owner and session key, days, window options, cores live in a window, ABIs of a deploy commit), own addresses from the env files, the RPC limiter (lanes, failover, broadcast, shared quorum reads), when the hand's events are read (shuffle inputs, a new deck's rounds, recovery, prepared rounds) and which escrows need the recipient check, why a seated bot leaves (low gas among the reasons), the hand log |
| `npm run test:local` | `scripts/local-e2e.sh`: throwaway anvil (`Deploy.s.sol`, `DeployNames.s.sol`): a scripted person (core's `Driver`) and two bots of the fill daemon play 10 hands at a 3-seat resilient table (anvil mines a block per transaction and one per second, for the designated contender's draw, PROTOCOL §6.11; bots mint `TestDollar`s for their chips and top up after every loss; some hands start from a prepared next hand); checks chip conservation (the bank holds exactly their value in the dollar token), that bots start every hand and never a bots-only one, no timeouts or penalties. Second case: a bot joins a private table by invite link and plays a hand; a replaced link is refused before any transaction. Third case (`join`, no fill loop): one of two bots is cut below the gas minimum mid-session (`anvil_setBalance`); it leaves at the end of its hand and the person and the other bot play on, with no timeout or penalty. Env: `CONTRACTS_DIR`, `ANVIL_BLOCK_TIME`, `E2E_RPS`, `E2E_DIAG` (script header) |
| `bash scripts/live-smoke.sh` | **A test network of `networks/` (`LIVE_NETWORK`, default the beta network), real transactions from your keys** (sets `LIVE_RUN=1`): `src/e2e/network.live.ts`, a scripted person (core's `LiveDriver`, `<id>:PLAYER2`) creates a public heads-up table, the daemon (the default roster without `<id>:PLAYER2`, limited to that table) fills it, 3 hands, everyone leaves; report with gas and fees per bot and hand in `bots/.run/`. Env: `LIVE_HANDS`, `LIVE_BOTS`, `LIVE_IDLE_LEAVE`, `LIVE_DAEMON_RPS`, `LIVE_HUMAN_RPS`, `LIVE_OUT` |
| `npm run typecheck` | TypeScript 7 |

## Layout

`cli.mjs` runs `src/cli.ts` through Vite's SSR module runner with the core's plugin (the core
ships TypeScript source; no build step). `src/engine.ts` (identities, funds, joins, fill loop),
`src/table.ts` (one table: planner, betting, upkeep, leave rules), `src/fill.ts` (pure fill
plan), `src/policy/` (§7 legality, hand reading and evaluation, equity, positions, opponent model
and ranges, strategies), `src/sim/` (off-chain hand engine and duplicate tournaments),
`src/chain.ts` (snapshots, lobby), `src/rpc.ts` (rate limiter, failover transport, broadcast),
`src/handlog.ts` (a hand's actions from the core's events), `src/activity.ts` (the activity
report), `src/names.ts`, `src/invite.ts`,
`src/config.ts` (networks, deployment records, keys), `src/errors.ts`, `src/log.ts`, `src/e2e/`
(the local and live end-to-end tests). The live smoke imports `LiveDriver` and `RpcMeter` from
`client/core/src/live/` by path: the core package does not export them.
