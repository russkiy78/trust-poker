# Trust Poker — Beta Tester Guide

Trust Poker is No-Limit Texas Hold'em that runs entirely on a blockchain. There is no dealer and no server: the players' own devices shuffle and deal the cards with cryptography, and a smart contract enforces every rule. The beta runs on **Plasma Testnet** and is played for **test USDC**, which is free from Circle's faucet; the network's fees are paid in **test XPL**, also free from a faucet. Nothing you play for there has monetary value. All amounts in the client are shown in dollars.

Where the app also offers **real money**, it has a **Test / Real** switch at the top (on a phone: in the account menu). On a new device it starts with test money; it asks before it changes and remembers your last choice. A link to a real-money table says so and opens the app with real money. Real money is marked in gold on every page and at every table; test and real money have separate tables, balances and invites. This guide is about test money.

---

## 1. What you need

| | Web | Desktop app |
|---|---|---|
| Where | https://russkiy78.github.io/trust-poker-beta/ | Installer from the latest release, https://github.com/russkiy78/trust-poker-beta/releases/latest (Windows, Linux AppImage or .deb; no macOS build for now: on a Mac, play in the browser) |
| Computer | Desktop or laptop with a recent browser (Chrome, Edge, Firefox, Brave, …). Phones are not supported | Desktop or laptop, 64-bit, 8 GB of memory or more |
| Wallet | A browser wallet (MetaMask, Rabby, …) **or** the built-in wallet | Built-in wallet |
| Money | Test USDC to play, a little test XPL for network fees (free, see §2) | Same |

Nothing besides the client itself is downloaded: the cryptography runs on your device in a fraction of a second per step.

Desktop app notes: the Linux build needs glibc 2.39 or newer (Ubuntu 24.04, Debian 13, Fedora 40 or newer). Installers are unsigned during the beta: Windows SmartScreen warns before the first start; the release page says how to get past the warning. There is no automatic update: install the new version over the old one.

## 2. Get test USDC and test XPL

On Plasma Testnet the stakes are in **USDC** and the network fees in **XPL**, the network's own coin. Both are free test tokens without value; you need both. On each faucet site, select the **Plasma Testnet** network.

1. Open the client and create or connect a wallet. The client shows your address (Settings → Wallet: "Wallet address to paste into a faucet") and, with a browser wallet, asks to switch it to Plasma Testnet or to add the network.
2. **USDC:** open https://faucet.circle.com, choose **Plasma Testnet**, paste your address and request USDC. The faucet gives 20 USDC per address and network every 2 hours (its page, 2026-12-04).
3. **XPL:** open https://openfaucet.org/plasma-testnet, paste your address and let the page work for a minute or two (it "mines" in your browser instead of asking for an account); a claim gives 0.01–0.05 XPL (its page, 2026-12-04). That lasts a long time: a hand costs each player about 0.00005 XPL in fees.
4. Back in the client, the balances update by themselves within seconds.

Your wallet's USDC is the money you play with: the client moves it to your **game balance** ("Add money"; "Withdraw" brings it back whenever you like). Your XPL pays the network fees: a little goes to the session key as **money for move fees** (0.003 XPL by default, about 60 hands; the client asks to top it up when it runs low) and the rest stays in the wallet for its own transactions. A new table starts at $0.10/$0.20 blinds with buy-ins of $8–$40 plus a $2 bond, so one faucet request of each is enough to start. The client shows the network fees where you spend money, in dollars at XPL's market price (Help → "What things cost").

## 3. First start

A **connection wizard of 7 steps** sets up each device once; it resumes at the first unfinished step. Before each step it shows what your wallet will display, why the step is needed and what it cannot do. With a browser wallet, expect 8 confirmations after connecting:

1. **Connect wallet.** A browser wallet asks to connect to the site. Or create a built-in wallet (a password encrypts it) or import a key. A newly created built-in wallet is offered its encrypted backup file at once; you may skip it and save it later (Settings → Account → "Export encrypted backup").
2. **Network.** Your wallet asks to switch to Plasma Testnet, or to add it: chain ID 9746, currency XPL. Stop if the values differ.
3. **Nickname.** One small transaction to the nickname registry: other players see this name instead of your address.
4. **Master key (signature, twice).** Your wallet shows "Trust Poker master key v1. Sign this only in the Trust Poker app…". This signature unlocks your cards and your session keys; it is asked twice to check that your wallet signs the same way every time. **Sign it only inside the Trust Poker client, never on another site.** It costs nothing.
5. **Session permission.** A "SessionGrant" signature lets a session key on this device play for you, up to a budget you choose (in dollars), for 24 hours. It can never withdraw your money. It costs nothing; your wallet may flag it as a token permit, although it moves nothing by itself.
6. **Move fees.** A small XPL transfer (0.003 XPL by default) from your wallet to the session key, which pays the network fees of your moves.
7. **Add money.** You choose an amount ($10 suggested); your wallet asks you to sign a permit for exactly that amount (no fee) and then to confirm the transaction that moves it to your game balance in the Trust Poker bank.

After that, the game runs without wallet pop-ups (except when you sit down with more than your game balance: the difference is added from your wallet first, with one confirmation). The built-in wallet confirms every step itself once it is unlocked with your password; you only choose your nickname and the amount to add. Your wallet may warn that it has no security alerts for this network or does not recognise a contract method: the wizard explains these warnings. Stop if the site address, the network or the amounts differ from what the wizard shows.

If your wallet signs the master key differently the two times (some smart-contract wallets), the client creates a random master key on this device and keeps step 4 open until you have downloaded its encrypted backup; nothing is funded before that. Keep that file and its password: on another device, use "Restore the master key from a backup file" in step 4 instead of signing.

## 4. Play

- **Lobby:** your private tables first, then public tables under "Open to anyone". A table's button reads "Join", "Open" (you sit there) or "Watch" (full). Public tables nobody has sat at for more than an hour are not listed; change the age with "Hide empty for more than … h" (up to 24 h). Such tables still exist and their links work. Join a table, open an invite link a friend sent you, or create a table. The **lobby chat** under the table preview shows what people wrote in the last few minutes; nothing is stored. Your first message asks your wallet once to confirm your chat key (the built-in wallet does it silently). Never sign anything because of a link someone posts there.
- **Create a table:** an optional name, seats (2 to 9), blinds, buy-in range, private or open to anyone, which bots may sit there (only at a table open to anyone: private tables admit no bots), and whether the table chat is on; timeouts and penalties under "Advanced". The settings are fixed once the table exists; only the host of a private table can turn the chat on or off later. Private tables give you an invite link; anyone with the link can join, and "Rotate link" makes earlier links stop working.
- **Sitting down:** the buy-in and the bond come from your game balance; the bond is returned when you leave. You are dealt in when the big blind reaches you, or sooner with "Play next hand: post …" (you post the big blind and a small blind).
- **At the table:** fold, check/call, raise with the slider or the size buttons (multiples of the big blind or of the bet before the flop, fractions of the pot after it, Pot, All-in). Keyboard: F, C, R, and A twice within 2 seconds for all-in. While others act you can tick what to do on your turn (Check/Fold, Check, Call, Call any, Fold). If the hand moves on before your action arrives (a timeout, another action), it is not applied and the table shows the new state: decide again. While the devices shuffle or deal, the table shows the progress ("Shuffling 3/6").
- **Table chat** (if the table has it on): seated players write short messages and send reactions; watchers read them. Everything written is public on the chain for good. Click a name to hide that player's messages on your device.
- **Stay online until the hand ends.** Even after you fold, your client still has to send its share of the cards still to be revealed, and it helps make a new deck if one is needed. A missed step costs a penalty from your bond. The client warns you before you close the window mid-hand.
- **Leaving:** between hands, "Leave table" returns your stack and bond to your game balance. During a hand the button reads "Leave now": you go back to the lobby and the app finishes the hand for you in the background (it folds when your turn comes, an all-in hand plays out, and it sends the steps your device still owes); the lobby lists the table under "Finishing hands". Keep the app open until that hand ends; then your stack and bond return to your game balance.

## 5. What happens when someone drops out

Every protocol step has a deadline, and anyone at the table can trigger the timeout (your client does it automatically). A player who misses a step while the cards are shuffled, dealt or opened pays a penalty from their bond:

- **Before or during the deal:** the hand is cancelled and the blinds are returned.
- **During the betting:** the player is checked if checking is free, otherwise folded; no penalty.
- **While a board card is opened:** the player who missed it folds, even if all-in. If one player is left, they win the pot. At a resilient table (the default, three or more players) the others open its board cards for it and the hand goes on with the same deck; its own cards stay hidden. At a strict table, or when a second player misses a step, a new deck is made for the board cards still to come: everyone in the hand who did not miss a step makes and shuffles it, players who folded too, and it leaves out the cards already on the board and in everyone's hands, folded hands included. This takes extra time: one shuffle per player who makes it and a check of the cards. A player who misses a step of the new deck pays the same penalty.
- **At the showdown:** the last player who bet or raised on the river shows first (without a bet on the river, the first player after the dealer button), then the others. A player who does not show their cards in time gives up the pot; no penalty, but it counts as a strike. If nobody still in the hand shows in time, they split the pot.

A player who missed a step sits out from the next hand until they press "Sit in"; a seat that sits out longer than the table allows (15 minutes by default) can be removed by anyone, and its stack and bond go back to the owner. Penalties go to the other players of the hand who did not miss a step. At a table with a **pot penalty** (an option of resilient tables), a player still in the pot who misses a board card with three or more players in the pot also has part of the pot held from their bond and table money; it comes back at the end of the hand unless the board had to come from a new deck. If every player of the hand missed a step, nobody can receive the penalties, and each player gets their own back. A pot penalty that is lost is burned: it goes to nobody. Each penalty also counts as a strike; a seat that reaches the table's strike limit (3 by default) is removed from the table. With three or more players still in the hand, one of them, drawn at random (at a table with a pot penalty, among those whose money covers the most of it), gives the last share of each board card; your client handles this, and the table shows who it is.

## 6. Fairness: what you can check

- Nobody, including the developers, can see your hole cards or choose the order of the deck: every player shuffles and re-encrypts the deck in turn and proves it with a zero-knowledge proof that the contract verifies.
- Every action, proof, timeout and payout is a public transaction on Plasma Testnet (explorer: https://testnet.plasmascan.to).
- The proofs need no trusted setup: there are no secret keys behind them that anyone, the developers included, could abuse.
- The contracts have no owner and no admin and cannot be upgraded; their source code is published and verified on the explorer and on Sourcify.
- No money goes to anyone outside the table: there is no fee, no rake and no treasury, and the developers have the same rights as any player. Penalties go to the other players of the hand; a lost pot penalty is burned.

## 7. What is public

Your wallet address, your nickname, your seat, your bets, the timing of your moves, penalties, the cards shown at showdown and everything written in a table chat are public on the chain. Lobby chat messages travel through public relays: anyone in the lobby can read them, and they disappear after a few minutes. Folded and mucked cards stay hidden; your keys and the order of the deck are never public.

## 8. Reporting problems

Open an issue at https://github.com/russkiy78/trust-poker-beta/issues with what you did, what you expected, what happened, the table number and hand number shown in the client, the time, and a screenshot. Settings → Diagnostics → "Copy diagnostics" copies versions, configuration, RPC state, recent errors and transaction hashes, never keys, signatures or invite links.

## 9. Recovery and safety

- **Same wallet, new device or cleared browser:** connect the same wallet and sign the master key again. The client finds your session, cards and seats from the chain. (Random master key: restore it from its backup file instead.)
- **Built-in wallet:** save the backup file the wizard offers at the first start (or later: Settings → Account → "Export encrypted backup") and keep the password. Without both, a built-in wallet cannot be recovered.
- **Your browser profile holds your keys.** The built-in wallet is encrypted with your password, but the master key is only bound to this browser profile: anyone with a copy of the profile can read your cards and use the session key within its budget. Do not share or sync the profile; revoke the session (account menu → "Revoke session on chain") if a device is lost.
- **RPC endpoints:** keep at least two enabled (Settings → Network). With one, the client cannot cross-check chain data before it computes card shares; a dishonest endpoint could then trick it. The client comes with two for Plasma Testnet (Plasma's own and Tenderly's); you can add your own ("Add custom RPC"; the "Official RPC list" link names providers). If the public endpoints refuse the connection at start-up, the error screen lets you add one.
- A session key can only play your seats within its budget; it can never withdraw. Rotate it ("Rotate key") or revoke its grant ("Revoke grant") in Settings → Sessions if a device is lost.
- **Getting your money back:** leave your tables (stack and bond return to the game balance at the end of the hand), then Settings → Wallet (also in the account menu) → **Withdraw** sends it to your wallet or any address you type. "Return to wallet" next to "For move fees" brings back the session key's XPL.
