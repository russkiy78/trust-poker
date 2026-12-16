# `@trust-poker/core`

Framework-free TypeScript client core of Trust Poker (`docs/CLIENT.md` §2): protocol library,
prover, chain module, automation (planner + executor), wallet and session management. Used by
the developer test UI (`web/`), the beta client (`app/`) and the bots. Protocol: `docs/PROTOCOL.md`
(Σ-protocols and a Bayer–Groth shuffle on BLS12-381 G1; key escrow and recovery at resilient
tables; a new deck after a community failure); contract API:
`contracts/src/interfaces/`.

> There are no proving keys and nothing to download: every proof is computed here with
> `@noble/curves` (MIT). The anvil dev keys in `ANVIL_KEYS` / `identityFor` are public test
> material.

## Use it from an app

The package ships **TypeScript source**; consumers bundle it with Vite.

```jsonc
// app/package.json
"dependencies": { "@trust-poker/core": "file:../client/core", "viem": "2.58.10" }
```

```ts
// app/vite.config.ts
import { trustPokerCore } from '@trust-poker/core/vite';
export default defineConfig({ plugins: [react(), trustPokerCore()] });
```

`trustPokerCore()` dedupes `viem` (the app and the core must share one copy), allows the dev server
to read the core's files, and builds workers as ES modules (the prover worker).

Setup: `npm ci` in `client/core` (its own dependencies), then `npm ci` in the app (npm symlinks
`node_modules/@trust-poker/core` → `client/core`). `tsconfig` of the app: `moduleResolution:
"bundler"`, `allowImportingTsExtensions`, `types: ["vite/client"]`.

| Entry | Contents |
|---|---|
| `@trust-poker/core` | Everything below (browser-safe) |
| `@trust-poker/core/node` | Plus the headless table `Driver` |
| `@trust-poker/core/vite` | `trustPokerCore()` |
| `@trust-poker/core/abi/<Name>` | Generated ABIs (`ITrustPoker`, `IBank`, `TokenBank`, `TestDollar`, `TableChat`) |

## Public API

### Protocol (`src/protocol/`, details in [`src/protocol/README.md`](src/protocol/README.md))

| Area | Exports |
|---|---|
| Group | `crypto()` / `getCrypto()` → `Crypto` (BLS12-381 G1: `add`, `sub`, `neg`, `mul`, `mulG`, `msm`, `eq`, `isZero`), `Point` (a noble point), `ChainPoint` (`{ xHi, xLo, yHi, yLo }`), `toChainPoint`, `fromChainPoint` (checks canonical, on curve, in G1; throws `InvalidPointError`), `R`, `G`, `O`, `D0`, `MAX_BATCH` |
| Deck | `initialDeck`, `deckHash` (keccak256 of the 104 points), `deckToChain` / `deckFromChain` (`Point[104]`, card i = c1 at 2i, c2 at 2i + 1), `deckHashOfChain` (from the words, no decoding) |
| Cards | `cardText` (`A♠`), `parseCard`, `CardTable` (point → id), `holeIndices`, `communityIndices`, `streetIndices`, `maskToIndices` |
| Keys (§11) | `deriveMasterSecret(signer, chainId, core)`, `masterSecretFromSignature`, `normalizeSignature`, `seatKeyPair` / `deriveSeatKey` (the seat key `encPk`, PROTOCOL §4.2), `handKeyPair`, `boardKeyPair` (the board key of a resilient hand), `preparedHandKeyPair`, `preparedBoardKeyPair`, `HandKeySet` and `fullKey` (`q = sk + bk`, `Q = pk + bpk`; the hand key alone in a strict hand), `participantsFingerprint` (with the seat keys), `deriveSessionKey(S, scope, k)`, `deriveInviteKey(S, { chainId, core, tableId, host }, n)` (invite links, CLIENT §4; client-only salt `TrustPoker/v1/invite`, `n` in the handId slot); `masterSecretOrRandom` with `encryptMasterBackup` / `decryptMasterBackup` (the random `S` of §11 and its password-protected backup). Seat and hand keys use the v2 salts, mod r |
| Context | `proofContext({ domain: 'seat' \| 'hand' \| 'escrow' \| 'shuffle', chainId, core, tableId, handId, seat, owner })` → bytes32 |
| Key proof (§2.2) | `keyProof(ctx, sk)` → `{ R, z }`, `checkKeyProof` |
| Shuffle (§2.4) | `prepareShuffle(J)` (deck-independent part: π, ρ, commitments; secret, one round only), `proveShuffle(ctx, deckIn, prep)` → `{ deck, proof }` (6,080 bytes), `checkShuffle` |
| Key escrow (§6.13, §8.11) | `escrowRecipients`, `buildKeyEscrow` (Feldman commitments and padded shares to the recipients' seat keys), `escrowHash`, `parseEscrow`, `openEscrowShare` (the recipient check), `complaintEvidence` (`K` and its complaint proof), `lagrangeCoefficient`, `recoverySecret`, `recoveryStatement` (`P = λ_j·P_ij`) |
| Shares (§2.3) | `decryptionShare`, `recoverOwnCard`, `openCard`, `splitIntoBatches` (≤ 26 cards), `shareBatch(c, { P, secret }, cards)` → `{ cards, d, proof }`, `checkShareBatch` |
| New deck (§2.5, §2.8, §9) | `reencryptHoleCards(c, sk, holes, J')` → `{ holeH1, holeH2, proof }` (holes = `card()` with `acc`), `checkReencryption`, `exclusionTargets(c, holeH1, holeH2, board)` (hole re-encryptions in holder order, then `(O, cardId·G)` per board card), `exclusionDifferences`, `pairIndex(k, t, passStart, targets)` (candidate-major), `blindPairs` / `checkBlinds`, `openPairs(c, sk, S1)` / `checkOpenings`, `MAX_EXCLUSION_PAIRS` (127) |
| Low level | `src/protocol/bls/`: group, Fiat–Shamir transcript, Σ provers and verifiers, Bayer–Groth prover and verifier (byte for byte as the contracts) |

### Prover (`src/prover/`)

```ts
type ProverJob =
  | { kind: 'warmup' }
  | { kind: 'shufflePrep'; J }
  | { kind: 'shuffle'; ctx; deckIn; prep }
  | { kind: 'shares'; P; secret; cards }
  | { kind: 'escrow'; ctxDealer; sk; n; selfIndex; encPks }  // §6.13: the key's escrow
  | { kind: 'reencrypt'; sk; J; holes }         // §2.5: the holder's two hole cards under J'
  | { kind: 'blinds'; candidates; targets }     // §2.8, §9.3 step 1
  | { kind: 'openings'; P; secret; S1 };        // §9.3 step 2
interface Prover {
  run(job, opts?: { priority?: 'normal' | 'low' }): Promise<{ result; timings: { job, totalMs } }>;
}
```

Inputs and results are chain structs, so they cross the worker boundary by structured clone.

| Implementation | Where |
|---|---|
| `new WorkerProver()` | Browsers and the desktop webview: the jobs run in a Web Worker (`worker.ts`, about 90 kB). `warmup()` derives the shuffle commitment key ahead of the first round; `history`, `onProof` for timings |
| `new LocalProver()` | Node (bots, tests, the e2e and live drivers): the same code in the calling thread; `history` |
| `new PriorityProver(inner)` | One job at a time, obligations before `priority: 'low'` (the next hand's preparation) |

### Chain (`src/chain/`)

| Area | Exports |
|---|---|
| Clients | `makeClients(chainId, rpc: string \| string[], retry?)` → `{ chain, transport, publicClient, testClient }` (chain definition and retry codes from the registered profile); `rpcTransport(urls)` (viem `fallback`, order kept, each endpoint retries the profile's retry codes, default `-32014`; when every endpoint answers with a rate limit the list is asked again after a pause, `retryRateLimited`), `retryOnRpcCodes`, `chainFor`, `walletFor(clients, account)`, `advanceTime` (anvil) |
| Chains | `ANVIL_CHAIN_ID`, `isLocalChain`; everything network-specific comes from the network profile |
| Network (`network.ts`, ARCHITECTURE §13) | `parseNetwork` (the `network` block of `config.json` v2 / `deployment.json`), `registerNetwork` (makes it the policy of its chain id), `networkFor`, `policyFees` (`maxFeePerGas = max(floor, 2 × base fee) + tip`), `logsBlockRange`, `sessionGasBudget` / `ownerGasReserve` (gas-token amounts, raised when the largest transaction needs more), `faucetsFor`, `chainOf` (viem chain definition) |
| Money, bank | `chipUnit(decimals)`, `chipsToUnits`, `unitsToChips`, `parseDollars`, `dollarsInput` (`money.ts`); `depositChips` (EIP-2612 permit + `depositWithPermit` if the token's `DOMAIN_SEPARATOR` matches the profile, else `approve` + `deposit`) (`bank.ts`) |
| Types | Mirror of `ITrustPokerTypes.sol`: `TableView`, `SeatView` (owner, operator, grantId), `HandView` (incl. `runoutStep`, `sharePhase`: 1 = phase A, 2 = phase B, 0 otherwise; `tier` (`Tier`: the open phase or tier); `deckGen`, `designating`, `designatedSeat`, `designationFixed`, `phaseBlock`, `openerSeat`, `liability`, `recoveredSeat`, `redealStep`, `redealRound`, `passStart`, `passEnd`, `cleanMask`), `HandPlayerView` (`level`, `raiseOpen`, `holder`, `penalized`, `bpk`, `tier`, `cover`, `frozen`, `frozenBurned`), `RedealView` (holders' re-encrypted hole cards, targets, candidates, pair `S1` / `Z`), `NextHandView` (the next hand's preparation), `Obligation`, `ShareBatch`, `ChainReencProof`, `ChainBlindProof`, `SessionGrant`; enums `HandState` (incl. `Redeal`), `RedealStep`, `Street`, `Action`, `ObligationKind` (incl. `Reencrypt`, `RedealShuffle`, `Blind`, `Open`), `SeatStatus`, `BotKind` |
| Reads | `ChainSource(client, core, deployBlock)`: `readSnapshot(tableId)` (all views at one block; `snapshot.next` the next hand's preparation, `snapshot.redeal` while the hand is in `Redeal`), `listTables()`, `readCard`, `readRedealView`, `readHandEvents(tableId, fromBlock)`; `pagedContractEvents` (the profile's `rpc.logsBlockRange` per `eth_getLogs`, default 9,999 blocks; without `eventName` / `eventNames` an address-only filter, decoded locally, instead of a topic-0 OR-list of every event of the ABI) |
| Lobby (`lobby.ts`, PROTOCOL §4.6) | `readOpenTables(client, core)` → `{ blockNumber, tables }` (the tables where someone sits, `decodeOpenTables`), `readTableInfos(client, core, ids)` → `TableInfo[]` (a table's summary, read once) |
| Quorum (`quorum.ts`, THREAT_MODEL §4.5) | `quorumConfirm({ clients, core, quorum })` → `ConfirmInputs`: the chain data behind a secret-dependent computation (hand state, the obligation, every `c1`, the pairs' `S1`, an escrow's recipients and seat keys, the escrow hashes, a prepared escrow's `KeySubmitted` event) confirmed by `quorum` endpoints at one block; `QuorumError` while they disagree |
| Writes | `sendContractTx(publicClient, wallet, { address, abi, functionName, args })`: simulate (decoded custom error → `TxRevertedError`), gas = estimate × 1.5 + 100k (≤ 10M), fees by the profile (`policyFees`; the chain's base fee read is reused for `BASE_FEE_TTL_MS` = 3 s, the policy doubles it), `pending` nonce with one retry; a transaction signed by a local key (session key, built-in wallet) is re-broadcast while it waits (`SendOptions.broadcast`: e.g. to every endpoint) and its fees are bumped if it is not mined; the result carries the receipt's `effectiveGasPrice` |
| EIP-712 | `sessionGrantTypedData`, `inviteTypedData` / `signInvite`, `operatorConsentTypedData` (`OperatorConsent(uint256 tableId,address owner,address operator)`, core domain, PROTOCOL §4.5) |
| Deployment | `loadDeployment()` / `parseDeployment` (`deployment.json` written by `scripts/write-deployment.mjs`, which also checks `bank.token()`; carries `token` and the `anvil` profile as `network`) |
| Test data | `MockSource`, `mockScenario`, `ANVIL_KEYS`, `identityFor`, `withSessionSigner` |

### Automation (`src/automation/`)

| Function | Purpose |
|---|---|
| `planNext({ …plan input, next })` → `{ action, waiting }` | PROTOCOL §6.10, CLIENT §5b: the next hand's preparation this seat would do now (`submitNextKey`, then its `submitNextShuffle` round), asked only when `plan` has nothing to send (switch `prepareNext`, default on). `predictNextRoster` (PROTOCOL §5 as the contract), `preparationWindow`, `isPreparation`; `preparedDeck` (the preparation's input deck, by DeckHash), `nextHandKeys` / `currentHandKeys` (the prepared keys of §11 and which keys a hand holds, as a `HandKeySet`); executor `buildNextKeyCall`, `buildNextShuffleCall`. Run the preparation through a `PriorityProver` with `priority: 'low'` |
| `ShufflePrecomputer`, `prepareRounds`, `roundKeyFor`, `nextRoundKeyFor` | CLIENT §5a: the deck-independent part of the seat's shuffle round (`shufflePrep`) prepared as soon as the hand's `J` is known, in the background, for the current hand, a new deck's rounds and a prepared next hand; `ExecutorContext.rounds` takes it in the turn |
| `plan({ tableId, hand, table, obligations, identity: { owner }, switches, local, now? })` → `{ action, waiting }` | Pure: next transaction of this seat or why it waits (TEST_UI §5, §7). Betting is never automated. Includes the Runout step-1 rule, the phase and tier guard (`phaseGate(hand, kind, seat?)`: no own street/runout/showdown shares in phase A, no release in phase B, a contender only in its tier, `HandPlayerView.tier`; `obligations()` lists only the open tier), the designated contender of PROTOCOL §6.11 (while `designationPending(hand)` the contenders wait for a block after `phaseBlock`; the designated one delivers alone in the last tier; `designateFor`: a contender with nothing to send fixes the draw with `designate`), the key class of every share (`shareKeyClass`: full key, hand-key part or board-key share), the recovered seat's late shares (`lateSharesFor`, PROTOCOL §8.11), all-in players' street shares, and a new deck (§9): `submitReencrypt` (every holder, folded ones too, `reencryptGuard`), `submitRedeal` (the round of every holder in turn, folded ones too, `redealGuard`), `submitBlinds` (`blindChunk(targets)` = max(1, ⌊32 / targets⌋) candidates per transaction), `submitOpenings` (the whole pass, `openChunk`). Permissionless triggers (CLIENT §4): `startHand`, `settle`, `timeout` (after the deadline, never on the own seat's obligation), `evict` (switches `autoStart`, `autoSettle`, `autoTimeout`, `autoEvict`; `now` = chain time) |
| `isTrigger(action)`, `triggerWaitMs(action, hand, seat)`, `designatedTrigger`, `triggerDelayMs()` | Trigger rule (CLIENT §4): `settle` / `startHand` at once from the designated seat (roster index `handId mod n`), after 1 s plus a random 0–2 s from the others; `timeout` / `evict` after a random 0–3 s; then re-read and send (`sendContractTx` simulates first); `isBenignRace` = another client was first |
| `planForObligation(input, obligation)` | "Do it now" for one obligation |
| `buildCall(ctx: ExecutorContext, action)` → `{ functionName, args, note }` | Proofs + calldata for: `startHand`, `settle`, `designate`, `submitKey(tableId, keys)` (`HandKeys`: the hand key with its proof; in a resilient hand the board key with its proof and escrow), the recovered seat's late shares (`submitShares` with its board-key shares), `submitRecoveryShares(tableId, escrow, batches)` (local guard `recoveryGuard`), `complainEscrow(tableId, handId, dealerSeat, escrow, K, proof)`, `submitShuffle(Last)(deckIn, deckOut, proof)`, `submitShares`, `submitReencrypt(holeH1, holeH2, holeProof)` (checks `J'` = Σ holders' full keys with the own one, the own hole cards and their `acc`; quorum-confirmed), `submitRedeal(deckIn, deckOut, proof)`, `submitBlinds(candidates, b1, b2, proof)`, `submitOpenings(candidates, e, proof)` (every `S1` quorum-confirmed against `redealView`; refuses `S1` equal to a known `c1`). `ExecutorContext.readCard` and `.redeal` (the snapshot's `RedealView`) feed the new-deck calls |
| `buildJoinCall(ctx, { tableId, seat, buyIn, botKind?, seatKey, table, inviteSig, grant? })` (direct or grant mode; 9 arguments with the seat key and its `seat`-domain proof; `botKind` for a bot, PROTOCOL §4.2, default `BotKind.None`), `buildFoldCall` (fold + release shares for exactly the unrevealed community cards of the current deck, none for a non-holder, PROTOCOL §6.5), `buildSetOperatorCall(tableId, newOperator, consentSig)` | Player actions |
| `previousDeck(hand, shuffleRounds, redealRounds?)`, `shuffleRoundEvents`, `redealRoundEvents` | Input deck of the shuffle round: the event deck whose DeckHash is the hand's `deckChain` (in `Redeal`, the previous `RedealRound` of the same `deckGen`) |
| `keySubmittedEvents`, `receivedEscrowShares`, `preparationDiscarded` | CLIENT §5d: the escrows of a hand (and of the open preparation) from its key events; the shares addressed to this seat, checked (`complete` once every one is read; wrong ones as `BadEscrow` for a complaint); whether a complaint discarded the next hand's preparation |
| `handKeyCheck`, `stayOnlineRequired` | Derived keys = on-chain `pk` and `bpk`; must the client stay online (CLIENT §4) |

A client loop: read a `Snapshot` (1 s), read hand events from `hand.startBlock`, derive the
hand key from `S`, compute `previousDeck`, call `plan`, and if an
action comes back run `buildCall` + `sendContractTx`; keep the action key pending until a snapshot
at or after the receipt block (`web/src/ui/hooks.ts` is a reference implementation).

### Wallet and session (`src/wallet/`, CLIENT §3.2)

| Step | Exports |
|---|---|
| Owner wallet | `eip1193Owner(provider, address)` (browser wallets), `localOwner(account)` (built-in wallet) → `OwnerWallet` |
| 1. Master secret | `masterSecretFrom(owner, chainId, core)` (signs twice, compares) |
| 2. Session key | `sessionKey(S, { chainId, core, owner }, k = 0n)` → `{ privateKey, address, k }` (`k` = device index) |
| 3. Grant | `defaultGrant({ owner, session, now, maxLock?, largestBuyIn?, tableId = 0n })` (one per device per day, any table, budget max(5 × largest buy-in, 10 000), 24 h), `signGrant(owner, chainId, core, grant)` → `{ grant, signature, grantId }` (grantId = the core's `grantId()`) |
| 4. Gas | `gasFundingProposal({ owner, session, sessionBalance, budget: { min, target } })` → gas-token transfer proposal for the owner wallet when the session holds less than `min` (budget from `sessionGasBudget`) |
| 6. Recovery | `recoverSession(owner, { chainId, core }, operators)`, `findSessionKey(S, scope, operators)` |
| 7. Rotation | `rotateSession(S, scope, tableId, k)` → next key + its `OperatorConsent` signature; the owner sends `buildSetOperatorCall(tableId, next.address, consent)` (empty signature when the new operator is the owner) |

Join in grant mode: `buildJoinCall(ctx, { …, grant: signedGrant })`, sent by the session key;
funds lock from and return to the owner.

### Lobby chat (`src/chat/`, CLIENT §4.3)

Own implementation of the Nostr pieces the chat needs, on `@noble/curves` (BIP-340 Schnorr) and `@noble/hashes`; no other dependency.

| Part | Exports |
|---|---|
| Events (NIP-01) | `serializeEvent`, `eventId`, `signEvent(secretKey, { created_at, kind, tags, content }, auxRand?)`, `verifyEvent` (shape, id, signature), `nostrPublicKey` |
| Relays | `RelayPool({ urls, filter, onEvent, onStatus?, socket?, backoffMs?, publishTimeoutMs? })`: one subscription per relay, events verified and de-duplicated across relays, `publish(e)` → `{ accepted, rejected }`, reconnects with backoff, `status()` |
| Chat format | `CHAT_KIND` (25787, ephemeral), `CHAT_MAX_CHARS` (140), `deriveChatKey(S, owner)` (salt `TrustPoker/v1/chat`, network-independent), `chatKeyTypedData(chainId, owner, pubkey)` and `verifyChatBinding`, `sanitizeChatText`, `chatFilter(channel, now)` (last 300 s), `makeChatEvent`, `readChatEvent(e, channel, BindingCache)` → `{ id, pubkey, createdAt, text, owner \| null }` |

### Table chat (`src/chat/table.ts`, CLIENT §4.4, PROTOCOL §4.1 `chat`)

The on-chain chat of the players seated at a table (`TableChat`, ABI `tableChatAbi`).

| Part | Exports |
|---|---|
| Limits | `TABLE_CHAT_MAX_CHARS` (128), `TABLE_CHAT_MAX_BYTES` (512), `tableChatChars(text)` (code points, as the contract counts), `tableChatFits(text)` |
| Reactions | `TABLE_CHAT_REACTIONS` (16 pictures by code; only the code is on chain) |
| Reading | `readTableChat(client, { address, tableId, fromBlock, toBlock })` → events oldest first (pages of the profile's log range), `mergeTableChat(lines, fresh, max)` |

## Tests

| Command | |
|---|---|
| `npm test` | All projects (e2e skipped without a deployment) |
| `npm run test:unit` | Unit tests with real proofs (milliseconds each): the BLS12-381 provers and verifiers, D0 and the ctx vector of the contracts, key golden vectors (v2 salts, checked with a Python stdlib HKDF), the master-key backup, share batches, shuffle rounds, hole re-encryption, blinds and openings, escrows, complaints and recovery shares, planner (designated contender, recovery, complaints, new deck, next-hand preparation), executor, quorum check, RPC failover, transactions, lobby views, network profiles (the profiles of `networks/`, and a synthetic profile built in the test for a chain whose gas token is the dollar token, with a fee floor, `src/test/networks.ts`), money, wallet, lobby and table chat |
| `npm run test:e2e` | `scripts/e2e.sh`: throwaway anvil (Prague, EIP-2537) + `Deploy.s.sol` + 22 scenarios with real proofs, several minutes: the heads-up checklist (TEST_UI §10 rows 1–9) and the lobby views (PROTOCOL §4.6), posting to enter (P13), a new deck after a community failure at strict tables (R1; R12 and R13 with a folded holder), a resilient table of three (V1, V2, V11: a failed seat recovered; E1: a complaint about a wrong escrow share), prepared hands (N1, N2), session keys (TEST_UI §10 rows 15a, 15b: grant join, a hand without owner signatures, `setOperator` rotation with consent, leave). `CONTRACTS_DIR` selects the Foundry project, `E2E_VERBOSE=1` logs every transaction, extra arguments go to vitest (e.g. `-t "row 7"`) |
| `bash scripts/live.sh [<network-id>]` | **A test network of `networks/` (default: the beta network of `networks/index.json`), real transactions**: `src/live/network.live.ts` plays a heads-up hand with owner signatures to showdown, a hand prepared during it (PROTOCOL §6.10) and a session-key hand (CLIENT §3.2) with a preflop fold, then leaves; owners deposit the chips they lack in the dollar token (permit when the token supports it); proofs computed in the process (`LocalProver`). Keys (`DEPLOYER`, `PLAYER1`, `PLAYER2`) come from `~/.config/trust-poker/<id>.env` (written by `scripts/new-testnet-keys.sh <id>`; `NETWORK_ENV_FILE` overrides), are never logged; an optional `RPC_URL` there is tried before the profile's endpoints. Writes a JSON report (`LIVE_LOG`). Env (`LIVE_RUN=1` and `LIVE_NETWORK` are set by the script): `LIVE_FUND_GAS`, `LIVE_FUND_MONEY`, `LIVE_MINT`, `LIVE_RPC_URLS`, `LIVE_DEPLOYMENT`, `LIVE_CLEANUP_TABLE`. Separate config `vitest.live.config.ts`, never part of `npm test`; a local rehearsal and the cleanup mode are described in the script header |
| `npm run abi` / `abi:check` | Regenerate / check `src/chain/abi/*.ts` from `contracts/out` (`CONTRACTS_DIR` overrides) |
| `npm run typecheck` | TypeScript 7 |

`scripts/contract-fixtures.ts` and `src/protocol/bls/fixtures.ts` write the proof fixtures of the
contract tests (`contracts/test/fixtures/sigma/`, see [`src/protocol/README.md`](src/protocol/README.md)).

## For `app/`

`app/src/port/port.ts` (`ClientPort`: `AppState` + `Commands`) is the seam the beta client
implements on top of this package (`app/src/live/`): `makeClients` + the lobby views and
`ChainSource` for the lobby and table snapshots, `WorkerProver` for proofs, `plan` / `planNext` /
`buildCall` / `sendContractTx` for the background automation (with `autoTimeout` / `autoEvict` and
the trigger rule), `buildJoinCall` / `buildFoldCall` for player actions, and the wallet module for
`connectBrowserWallet`, `fundSession`, `rotateSessionKey`, `revokeGrant`, invites
(`deriveInviteKey`, `signInvite`). `web/src/ui/hooks.ts` is a smaller working reference of the loop.

## Protocol notes

- Penalties go into the hand's penalty pool when charged and are shared at the end of the hand
  among the participants that were not penalized (PROTOCOL §10.4, event `PenaltiesShared`). When
  every participant was penalized, each gets its own penalty back (event `PenaltiesReturned`).
  A frozen amount a new deck made lost is burned (`IBank.burn`, §8.12, `FrozenSettled.burned`):
  no address receives it. A hand nobody can win is voided (`HandOutcome.Voided`). No address
  outside the table ever receives a chip.
- `Reveal`, `Runout` (both steps) and `Showdown` run in phases (`HandView.sharePhase`): A =
  releases, B = contenders' shares, in tiers (`HandView.tier`, `Tier`). At the showdown the opener
  (`openerSeat`) reveals or mucks first. With three or more contenders at a community reveal
  (§6.11) one contender is drawn from the block hash after `phaseBlock`: it delivers alone in the
  last tier, the others before it (at a table with dynamic penalties in tiers by cover, the lowest
  first); a contender's share in block `phaseBlock` reverts `DesignationPending` (the e2e driver
  mines a block on anvil), and `designate` fixes the draw without sending anything. Shares or muck
  outside the open tier revert `NotObligated`.
- At a resilient table every hand of three or more has a board key per seat besides the hand key
  (§6.1): cards are encrypted under `J = Σ (pk + bpk)`; `DealHole` also carries the hand-key parts
  of the five community cards, which then open with board-key shares (`shareKeyClass`). Only the
  board key carries an escrow (§6.13); the client checks every share addressed to its seat before
  its `DealHole` shares and complains about a wrong one. The first community failure of a resilient
  hand with one offender folds it, charges `P_mid` and makes it the recovered seat (§8.10, §8.11):
  every other participant, folded or not, sends its recovery shares for the unrevealed board in
  its phase (`ObligationKind.Recovery`), and the hand goes on with its deck; the recovered seat's
  own late shares end the recovery.
- Any other community failure (§8.6, §9) folds the offender, charges `P_mid` and moves the hand to
  `Redeal`: a new deck (`deckGen` + 1) held by every participant that has not failed, folded ones
  included (`HandPlayerView.holder`). The holders re-encrypt their hole cards under its key, every
  holder shuffles it in turn, and every holder takes part in excluding every candidate that equals
  a hole card or a board card; a folded holder then owes its release in phase A.
- A voluntary fold must carry the release shares (`buildFoldCall`); only a timeout fold stays
  unreleased and owes them in the next phase A.

## Sources for external facts

| Fact | Source |
|---|---|
| Dependency versions: exact pins in `package.json` (`@noble/curves` 2.5.0, `@noble/hashes` 2.5.0, `viem` 2.58.10; dev: `typescript` 7.0.2, `vite` 8.4.1, `vitest` 5.1.2, `@types/node` 26.6.11). Each pin was the `latest` dist-tag when checked: `@noble/curves` and `@noble/hashes` on 2026-12-16, the others on 2026-12-04 | npm registry (`npm view <pkg> dist-tags`) |
| Network facts used through profiles (chain ids, RPCs, fees, tokens, faucets) | `networks/<id>.json` (`verified`: date, notes and sources per profile) |
