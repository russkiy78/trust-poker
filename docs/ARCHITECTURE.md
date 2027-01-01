# Trust Poker — Contract Architecture v2.5

Implements `docs/PROTOCOL.md` v2.5. Interfaces: `contracts/src/interfaces/`. The test-money deployment (Plasma Testnet) is recorded in `contracts/deployments/plasma-testnet.json`; it runs this protocol version; deployment procedure and checks: `docs/DEPLOYMENT.md`. Where this document and the protocol disagree, the protocol wins and this document must be fixed.

"§N" alone is a section of this document; "protocol §N" is `docs/PROTOCOL.md`, "CLIENT §N" is `docs/CLIENT.md`.

---

## 1. Decisions

| # | Decision | Reason |
|---|---|---|
| A1 | **One singleton core contract** (`TrustPoker`) hosts all tables, keyed by `tableId` | No per-table deployment cost; one storage domain, so no cross-contract authorization (a privileged `authorizeSystem`-style hook between table contracts is a backdoor) |
| A2 | Core logic split into **external linked libraries** operating on `Table storage` | EIP-170 (24 KB) per contract. Library addresses are fixed at link time, so this is not delegatecall to a mutable address |
| A3 | All wiring through **constructor immutables**; no owner, no setters, no proxies | Protocol §3 |
| A4 | **Two stateless verifier contracts**: `SigmaVerifier` (Schnorr, batched Chaum–Pedersen, hole re-encryption, blinding and escrow complaint proofs) and `ShuffleVerifier` (Bayer–Groth). `ShuffleVerifier` derives its commitment key in its constructor with RFC 9380 hash-to-curve on the EVM, so no deployer input can weaken it. Core holds their addresses as immutables | No setup, no keys; library size limits; a verifier is code anyone can read |
| A5 | **Generated constant card table** (`CardTable.sol`, pure lookup among the 52 card points — a binary search over the low word of `x`, then an exact comparison of all four words — written by `script/gen-card-table.mjs`) instead of a lookup filled by a setter after deployment | No deployer power over card points; bytecode is reproducible; a test and CI (`gen-card-table.mjs --check`) recompute it |
| A6 | **Bank bound to exactly one core** (`IBank.core` immutable; core address predicted at deploy) | Players' free balances live in the bank; the core only moves funds between free and custody |
| A7 | **Only hole and community cards are stored** (`2n + 5` of 52 ciphertexts: 9 heads-up, 23 at nine seats) | Burn and unused cards are never decrypted |
| A8 | **Share accumulators in affine coordinates, added with `BLS12_G1ADD`** | 375 gas per addition; only validated points are added (protocol §2.7) |
| A9 | **Per-hand data reuses fixed storage slots** of the table | Rewriting non-zero slots (≈5k gas) is cheaper than fresh slots (≈22k); entries are re-initialized at the state where they start to matter |
| A10 | Design rule: **every transaction < 10M gas** at `maxSeats = 9` | Margin under the EIP-7825 per-transaction cap of 2^24 gas (`docs/references/eip-7825-tx-gas-cap.md`) |
| A11 | **Points in storage take 3 slots**: `hi = xHi << 128 \| yHi`, `xLo`, `yLo` | A `G1` point is 96 meaningful bytes; the ABI form has 128 |
| A12 | **Verifier calls forward all gas** (no gas caps) | An invalid point makes an EIP-2537 precompile burn the gas it was given; that only fails the submitter's own transaction (no other entry point reaches a precompile with someone else's data). A fixed cap would break the immutable core if the precompiles were repriced |

---

## 2. Contracts and deployment

```
TrustPoker (core, solady EIP712: name "TrustPoker", version "1")
 ├─ immutables: bank, cardTable, sigmaVerifier, shuffleVerifier
 └─ linked libraries: SeatsLib, HandLib, CryptoLib, PrepLib, ComplaintLib, RedealLib, SettlementLib, ViewLib
TokenBank (IBank)          core = predicted TrustPoker address, the network's dollar token
CardTable                  pure, generated (52 card points)
SigmaVerifier              stateless: verifyKey, verifyShares, verifyReencrypt, verifyBlinds,
                           verifyComplaint (protocol §2.2, §2.3, §2.5, §2.8, §2.9)
ShuffleVerifier            Bayer–Groth (protocol §2.4); constructor derives g_1..g_52, h (protocol §2.6)
                           and keeps them via SSTORE2
TableChat                  immutable core; events only: seated players' messages and reactions while the
                           table's `chat` is on (protocol §4.1, CLIENT §4.4); the core does not use it
NameRegistry               separate deployment (scripts/deploy-names.sh, script/DeployNames.s.sol, record
                           deployments/<id>-names.json): owner ↔ nickname, first come first served
                           (CLIENT §4.2); no owner or admin; the core does not use it
PlayChipsBank (IBank)      test only: free play chips (`claim()`); used by most contract tests, deployed by no script
TestDollar                 local only (`src/dev/`): a 6-decimal dollar token anyone may mint
```

Deploy order (`contracts/script/DeployBase.sol`, shared by `Deploy.s.sol` and `DeployNetwork.s.sol`):
1. Libraries: forge deploys and links them before the script's own transactions, through the deterministic CREATE2 deployer when the chain has it (anvil and Plasma Testnet do).
2. `SigmaVerifier`, `ShuffleVerifier`, `CardTable`.
3. `TokenBank(core = vm.computeCreateAddress(deployer, nonce + 1), token)`: `token` is the network profile's dollar token (§13); on local anvil `Deploy.s.sol` first deploys a `TestDollar` and uses it.
4. `TrustPoker(...)` — the constructor checks `bank.core() == address(this)`.
5. `TableChat(core)` — the script checks `tableChat.core() == core`.

The script is deterministic and fails if any predicted address does not match. `Deploy.s.sol` runs on chain id 31337 only and writes all addresses (the token included) and the start block to `contracts/deployments/local.json`. `DeployNetwork.s.sol` deploys to a network described by a profile in `networks/` (§13), through `scripts/deploy-network.sh <id>`, which checks the chain id against the profile, sends to a network with real money only when told so (`--real-money`), records `contracts/deployments/<id>.json` (committed; the keys of `local.json` plus libraries, transactions and the source commit), runs `script/CheckDeployment.s.sol` and then `scripts/verify-deployment.sh`, which rebuilds the recorded commit, compares creation and runtime code with the chain, publishes the sources (Sourcify, explorer) and writes the result into the record. Steps, costs and checks: `docs/DEPLOYMENT.md`.

The core's constructor rejects a bank whose `core()` is not the new core (`BankNotBound`) and a dependency without code (`InvalidDependency`).

---

## 3. Module split

| Library | Responsibility | Entry points delegated from core |
|---|---|---|
| `SeatsLib` | Table creation (host and host operator, mode, bot limits, name), parameter validation, seats and bot declarations, the seat key (`encPk` with its key proof in the `seat` domain, protocol §4.2), invites and session grants (EIP-712 digests, ERC-1271 via solady `SignatureCheckerLib`), operator changes, grant revocation, top-up, sit-out, posting to enter, leave, evict | `createTable`, `setInviteSigner`, `setTableRules`, `join`, `topUp`, `topUpBond`, `sitOut`, `sitIn`, `postToEnter`, `leaveTable`, `evict`, `setOperator`, `revokeGrant`; `grantDigest` for the core's `grantId` view |
| `HandLib` | `startHand` (a resilient hand: a resilient table and `n ≥ 3`, protocol §6.1), positions, roster, blinds, `muck`, `designate` (fixes a pending draw, protocol §6.11), `timeout` dispatch: penalties, frozen amounts (protocol §8.12), folds of community offenders, the recovered seat of a resilient hand's first failure (protocol §8.10), forced mucks with a strike | `startHand`, `muck`, `designate`, `timeout` |
| `CryptoLib` | The hand's calls that carry decryption shares, so that share acceptance, the reveal and `advance` are compiled once for all of them: share batches under the key of their card class (§5.4; a contender's share first fixes the designated contender, protocol §6.11); the recovered seat's late shares (protocol §8.11); `act` with the turn check (`StaleAction`), the action and the release shares of a fold; recovery shares for the recovered seat (protocol §8.11: `P = λ_j·P_ij` from the re-supplied escrow of its board key, the recovery accumulator, the recovered seat's share added when every helper's is in) | `submitShares`, `act`, `submitRecoveryShares` |
| `PrepLib` | Keys and shuffle rounds. The hand's own: keys (the hand key's Schnorr proof; in a resilient hand also the board key's, with the escrow's shape, `ct < r`, its commitments in the board key's MSM and `escrowHash`, protocol §6.1, §6.13), deck chain and shuffle rounds. Preparing the next hand (protocol §6.10): fingerprint (with the seat keys), prepared keys (proofs with `handId + 1`, board keys and escrows in a resilient preparation), prepared shuffle rounds against `J_next` and the preparation's chain, `adopt` called by `startHand` | `submitKey`, `submitShuffle`, `submitShuffleLast`, `submitNextKey`, `submitNextShuffle`, `submitNextShuffleLast`, `nextHand`; `adopt` from `HandLib.startHand` |
| `ComplaintLib` | Escrow complaints in the hand or the open preparation (protocol §6.13: the share decrypted with the proven `K` and checked against the commitments; the hand cancelled or the preparation discarded) | `complainEscrow` |
| `RedealLib` | The new deck after a community failure (protocol §9): `afterCommunityFailure` (with the offenders folded: `Settle` with one contender left, a void with none (`Voided`) or if the holders' key sum is `O`, or generation `deckGen + 1` among the holders, folded ones included; frozen amounts whose withheld cards it replaces are marked for burning), the holders' hole re-encryption step, shuffle rounds by every holder in roster order from `D0` under the holders' `J = Σ Q`, the exclusion passes (blinds, openings, the burn decision, installation of the clean candidates), the view | `submitReencrypt`, `submitRedeal`, `submitBlinds`, `submitOpenings`, `redealView`; `afterCommunityFailure` from `HandLib.timeout` |
| `SettlementLib` | Protocol §10: decoding the hole cards, `HandRank`, pot levels, odd chips, the split settlement (protocol §8.5), cancel and void with refunds (`ProtocolFault` or `Voided`), penalty sharing or return, frozen amounts returned or burned (protocol §8.12), end-of-hand processing with strikes, bank calls | `settle`; `cancel` from `HandLib` and `ComplaintLib`, `voidHand` from `CryptoLib` and `RedealLib` |
| `ViewLib` | Read-only views; the lobby views (records packed into `bytes` with `mstore`, protocol §4.6) | `tableView`, `handView`, `obligations`, `card`, `openTables`, `tableInfos` |
| `HandOps` (internal, compiled into the libraries that use it) | Masks, deck layout, owed sets (§7.1), the liability and covers (protocol §8.12), phases, tiers and the designated contender (protocol §6, §6.11), deadlines, protocol §7 betting rules (`applyAction`, betting closed, round complete, next to act), the transition loop `advance` (§7.2), penalties, seat vacating | — |
| `ShareOps` (internal) | Share batches (one `SigmaVerifier.verifyShares` call per batch, `P` and every `c1` from state; a batch holds hole cards only or community cards only), accumulator `acc` (`G1ADD`) with shares and hand-key parts, community reveal | — |
| `KeyOps` (internal) | Key checks (proofs, distinct keys of both kinds, `J ≠ O`, `Σ bpk ≠ O`), the full key `Q_i` (`fullKey`), `keySum` and `fullKeySum` over a set of holders, a shuffle round against the deck chain (`verifyRound`) | — |
| `Escrow` (internal) | Escrow hash (with the board key), recipient slots, the share commitment `P_ij` from `bpk_i` (one `G1MSM`), the pad, the evaluation of a complaint (`convict`) | — |
| `Lagrange` (internal) | `λ_j` over the helpers' sharing points (protocol §8.11), the inverse mod `r` with `MODEXP` | — |
| `G1` (internal) | Point load/store (3 slots), `G1ADD`, negation, identity, `DeckHash` | — |
| `Ctx` (internal) | Proof context (§5.2) | — |
| `Typed` (internal) | EIP-712 struct hashes of grants, invites and operator consents | — |
| `OpenTables` (internal) | The set of open tables (protocol §4.6) at an ERC-7201 slot of the core: `add` from `SeatsLib` (first seat taken), `remove` from `HandOps.vacateSeat` (last seat vacated), read by `ViewLib` | — |
| `HandRank` (internal, `src/lib/`) | Hand strength (§8) | — |
| `Transcript`, `HashToCurve` (internal, `src/verifiers/`) | Fiat–Shamir challenges (protocol §2.1); RFC 9380 hash-to-curve for the commitment key (protocol §2.6) | — |

The external libraries, which forge links into the core, are exactly the `<Name>Lib` contracts (`contracts/src/core/<Name>Lib.sol`); internal libraries are named otherwise. The deployment tooling relies on this: a deployment record lists the linked libraries, and `scripts/lib/networks.mjs` (`coreLibraries`) refuses a record whose set differs from the sources' (`docs/DEPLOYMENT.md` A6).

The core itself holds only the wrappers, the session-grant views (`grantSpent`, `grantRevoked`, `grantId`) and the small views `seatOf` and `tableRules`. The views a library answers (`tableView`, `handView`, `obligations`, `card`, `redealView`, `nextHand`, `openTables`, `tableInfos`) are forwarded: the core delegatecalls the library view with the table's storage slot and returns its return data unchanged (`_forward`, `_view`), since the library view's return types are the interface's; decoding and encoding the large view structs again in the core would cost about 5.5 KB of its code. Libraries call each other through internal functions where possible; cross-library external calls (`HandLib` → `PrepLib.adopt`, `SettlementLib.cancel`, `RedealLib.afterCommunityFailure`; `ComplaintLib` → `SettlementLib.cancel`; `CryptoLib`, `RedealLib` → `SettlementLib.voidHand`) are delegatecalls within the core's context. A state-changing library function called directly, not through the core, reverts (Solidity's library call protection; `test/regression/ReviewFindings.t.sol`). If a size limit is hit, code moves between libraries; every contract and library stays under 24,576 bytes.

`via_ir = false`: stack-too-deep is avoided with memory structs (`JoinArgs` for `join`, `Submission` for share batches, `Complaint` for a complaint, `Pot` for pot distribution, `Pass` for an exclusion submission) and scoping.

Runtime sizes (`forge build`, then `bash script/check-sizes.sh`; `forge build --sizes` skips linked contracts), measured 2026-12-16:

| Contract | Bytes | Margin to 24,576 |
|---|---|---|
| `RedealLib` | 21,108 | 3,468 |
| `CryptoLib` | 20,274 | 4,302 |
| `TrustPoker` | 18,928 | 5,648 |
| `HandLib` | 18,673 | 5,903 |
| `ViewLib` | 17,194 | 7,382 |
| `PrepLib` | 16,924 | 7,652 |
| `SeatsLib` | 15,200 | 9,376 |
| `SettlementLib` | 12,675 | 11,901 |
| `CardTable` | 9,978 | 14,598 |
| `SigmaVerifier` | 7,803 | 16,773 |
| `ComplaintLib` | 7,045 | 17,531 |
| `ShuffleVerifier` | 4,017 | 20,559 |
| `NameRegistry` | 3,938 | 20,638 |
| `TokenBank` | 2,936 | 21,640 |
| `TestDollar` | 2,279 | 22,297 |
| `TableChat` | 1,532 | 23,044 |
| `PlayChipsBank` | 1,498 | 23,078 |

A state-changing wrapper costs the core about 80 to 400 bytes (`join` and `createTable` about 1.3 KB, for their argument structs), so new entry points still belong in a library. Internal helpers are compiled into every library that calls them (`HandOps.advance` alone is about 5.4 KB), which is why the entry points are grouped by the helpers they share: everything that accepts decryption shares in `CryptoLib`, every key and shuffle round in `PrepLib`.

---

## 4. Storage model

Implemented in `contracts/src/core/Types.sol` (slot numbers from `forge inspect TrustPoker storageLayout`):

```solidity
// TrustPoker
mapping(uint256 tableId => Table) _tables;   // ids from 1 (nextTableId)
Sessions _sessions;                          // grants[grantId] = GrantState(owner, expiry, maxLock, spent);
                                             // revoked[owner][grantId]
// ERC-7201 slot "trustpoker.openTables": OpenTableSet { uint256[] ids; mapping(tableId => index + 1) position }

struct Table {                               // 1,471 slots
    TableParams params;                      // creation values; setTableRules updates maxMediumBots,
                                             // maxStrongBots and chat of a private table
    address host; uint64 createdBlock;       // one slot: the creator (grant owner, else the caller)
    address hostOperator;                    // the caller of createTable; shares the host's rights
    address inviteSigner;
    uint64 handId; bool hasHistory; uint8 lastBBSeat; uint8 lastSBSeat; uint8 seated;
    Seat[9] seats;
    mapping(address => uint8) seatOf;        // seat + 1 for the owner and the operator of every seat
    mapping(address => uint8) strikesOf;     // strikes of a vacated owner, at most strikeLimit − 1
    Hand hand;                               // the current (or last) hand, 1,168 slots, reused (A9)
    Prep prep;                               // preparation of the next hand, 226 slots
}

struct Seat {                                // 7 slots
    address owner; SeatStatus status; bool established, leaveRequested, sitOutNext, postToEnter;
    uint8 strikes; uint16 handsSinceStrike; uint32 sitOutSince;   // slot 0, packed
    address operator; BotKind botKind;                             // slot 1
    uint128 stack; uint128 bond;                                   // slot 2
    bytes32 grantId;                                               // 0 without a session grant
    PointS encPk;                                                  // the seat key (protocol §4.2, §6.13)
}

struct Hand {
    // slot 0: state, street, n, buttonSeat, sbSeat, bbSeat, toAct, shuffleRound, sbPosted, settleKind,
    //         deadline, startBlock, runoutHands, tier, deckGen, resilient, recovered, designate
    // slot 1: designated, phaseBlock, opener, posters, and the roster bitmasks keyMask, obligedMask,
    //         pendingMask, actedMask, foldedMask, allInMask, releasedMask, offenderMask, toActMask, holders
    // slot 2: recObligedMask, recPendingMask, struckMask, frozenMask, burnMask
    uint8[9] roster; uint8[9] rosterPos; uint8[5] board;
    uint128 currentBet, raiseIncrement; uint128 penaltyPool;      // penaltyPool in a slot of its own
    uint128[9] contribution, streetAmount, level;
    Paid[9] paid;                            // penalty paid per seat, bond and stack (protocol §10.4)
    uint128[9] frozenBond, frozenStack; uint32[9] withheld;       // frozen amounts (protocol §8.12)
    PointS[9] pk; PointS[9] bpk; PointS J; bytes32 deckChain;     // hand keys, board keys, J = Σ Q
    bytes32[9] escrowHash;                   // keccak256(abi.encode(bpk, A, ct)) per participant (protocol §6.13)
    CardSlot[26] cards;                      // deck indices 0 .. 2n+7; only hole and community slots written
    Redeal redeal;                           // the new deck (protocol §9), 719 slots
}

struct CardSlot {                            // 13 slots
    PointS c1; PointS c2; PointS acc; uint64 tag; uint16 mask; uint8 cardId; uint16 recMask;
    uint16 partMask;                         // hand-key parts in acc (resilient DealHole, protocol §6.4)
    PointS rec;                              // recovery accumulator (protocol §8.11)
}
```

- `seatOf[address] = seat + 1` holds both the owner and the operator of every seat: one map enforces "one seat per address and table in either role" (protocol §4.5).
- `Seat`: `postToEnter` is read by `startHand` together with `established` in slot 0; `sitOutSince` is a `uint32` timestamp (seconds, good until 2106).
- `Table.strikesOf[owner]`: written by `HandOps.vacateSeat` only when the value changes and read by `join` (protocol §8.9).
- Grants (`Sessions`): terms recorded on first use (needed for operator top-ups); `spent` never decreases.
- Open tables (protocol §4.6): `OpenTableSet` lives at the ERC-7201 slot `trustpoker.openTables` of the core (`core/OpenTables.sol`), not in `Table`: a seat is vacated deep inside settlement, timeouts, `leaveTable` and `evict`, and every library runs in the core's storage context, so the set is reached from `HandOps.vacateSeat` without a parameter on every path. A table enters when `join` raises `Table.seated` from 0 to 1 (two fresh slots, the array entry and the position: about 66k gas on that `join` only) and leaves when `vacateSeat` lowers it to 0 (the last entry moves into its place; both slots are cleared, with the refund). `Table.createdBlock` shares the `host` slot, so `createTable` writes no extra slot. `openTables` reads one id and about `4 + maxSeats` slots per table (≈ 30k gas at 9 seats, so a page of 200 stays near 6M gas in an `eth_call`).
- `Hand`: `obligedMask` (seats with an own obligation when the current state or phase was opened) and `pendingMask` (not yet fulfilled); `tier` (the open phase or tier of a phased share state, §7.1); `opener` (the last raiser of the river; in `Showdown` the opener, protocol §6.8); `struckMask` (seats with a strike in this hand without a penalty, from a forced muck: no strike decay); `offenderMask` (seats penalized in this hand: no strike decay, no share of the penalty pool); `penaltyPool` (protocol §10.4: `HandOps.penalize` adds every penalty taken; `SettlementLib._sharePenalties` empties it at the end of the hand, so it is 0 in `Idle` and needs no reset in `startHand`; a hand with a penalty pays one fresh-slot write and gets the clearing refund); `paid[i]` (`Paid`: what the seat's penalties in this hand took from its bond and from its stack, one slot per seat, valid for the bits of `offenderMask`: `penalize` overwrites a stale record and adds to one of the same hand; read only to return a pool nobody can receive); `toActMask` (in `Bet`: active players who still have to act this round — set to all active players on entering a street and after every raise, cleared for the actor; round complete ⇔ empty, which equals protocol §7.4 without reading every player's street amount); `rosterPos[seat]` (roster index + 1) for O(1) lookup; `sbPosted` (false when no participant sits at the positional `sbSeat`: no small blind; `sbSeat` is kept for the position history); `posters` (roster bits of the players who posted to enter; each dead small blind is exactly `smallBlind`, so the hand's dead money is `count(posters) · smallBlind` and needs no slot of its own: settlement adds it to the lowest pot level, a cancel or void returns it, the view adds it to `pot`); `settleKind` (`Normal` or `Split` = equal hands, protocol §8.5).
- `CardSlot`: `c1`, `c2`, `acc` as stored points (A11) and a `tag` (handId): the meta fields (`mask`, `partMask`, `recMask`, `cardId`) of a slot whose tag is not the current hand read as zero, so `submitShuffleLast` writes only the six ciphertext slots per card; the first share or part of a hand initializes `acc`.
- Frozen amounts (protocol §8.12): `frozenMask` (roster bits with a frozen amount), `frozenBond[i]`/`frozenStack[i]` (what was taken from each), `withheld[i]` (deck indices of the cards the seat failed at), `burnMask` (set by a new deck that replaces one of them). Cleared by `startHand`; the end of the hand (`SettlementLib._settleFrozen`) returns or burns each amount and clears `frozenMask`.
- The new deck (protocol §9): `Hand.holders` (roster bits; every participant for the first deck, for a new one the previous holders without the hand's offenders, folded or not), `deckGen`, and `Hand.redeal` (`Redeal`): `step`, `round`, the pass `[passStart, passEnd)`, `cleanMask`, `blindMask[21]` / `openMask[21]` (holders that covered candidate `k` in the current pass), `candC1[21]` / `candC2[21]` (candidates, `K = 5 + 2m ≤ 21`), `reenc[9]` (each holder's two re-encrypted hole cards, by roster index, written by `submitReencrypt`) and `pairs[80]` (`PetPair`: the running sums `S1` and `Z` of one (candidate, target) pair; a pass has at most 5 candidates × 16 targets). Fixed arrays sized for nine seats and reused by every generation of every hand (A9): a pass resets only its candidates' masks, the first blind of a candidate overwrites its pairs, so stale sums are never read, and `submitReencrypt` and the last `submitRedeal` overwrite the re-encryptions and candidates they store. A new deck also clears `releasedMask`: a folded holder owes its release of the new deck's cards. The clean candidates are copied into the empty board positions' `CardSlot`s with the current `tag` and `mask = 0`. Designation (protocol §6.11): `designate` (the current phases have a designated contender) in slot 0, `designated` (its roster index once drawn, `NONE` before) and `phaseBlock` (the block that entered the state) in slot 1.
- Resilient hands (protocol §6.1, §6.13, §8.11): `Seat.encPk` is proven at `join`; `Hand.resilient` is set by `startHand` (`adopt` requires the preparation's flag to equal it); `bpk[i]` (the board key) and `escrowHash[i]` by `submitKey` (the escrow itself is only in the `KeySubmitted` event, re-supplied by helpers and complainers); `recovered` is the recovered seat's roster index (`NONE` otherwise), `recObligedMask`/`recPendingMask` the helpers' recovery bits of the current phase, like `obligedMask`/`pendingMask`. A card's helper parts are summed in `CardSlot.rec` (bits in `recMask`); when every helper's part is in, `rec` is added to `acc` as the recovered seat's share and its bit is set in `mask`, so the reveal rule is unchanged (§5.5).
- `deckChain` (the `DeckHash` of the last accepted deck, protocol §6.2) is set to `D0` by `startHand`, and `createTable` writes the generator `G` into `J` as a placeholder (`J` is meaningful from `Shuffle` on): both keep fresh-slot writes off the last key of a table's first hand.
- `Table.prep` (`Prep`, protocol §6.10): the preparation of hand `handId`, valid only while `handId = Table.handId + 1`; `startHand` sets it to 0 whether it adopts or not, and `adopt` ignores a preparation opened more than `PrepLib.MAX_AGE_BLOCKS` = 10,000 blocks earlier. `submitNextKey` names the fingerprint its key was made for and reverts `StaleAction` on another. Header slot `handId`, `startBlock` (`prepBlock`), `players` (seat bitmask), `keyMask`, `n`, `round`, `ready`, `resilient`; `fingerprint` (keccak chain of `(seat, owner, encPk)`, recomputed by every submission); `escrowHash[9]` of the prepared board keys; `roster`, `pk[9]`, `bpk[9]`, `J`, `deckChain` in the preparation's roster order, which is the hand's (protocol §5 lists the roster in ascending seats); `deck[52]` = stored points `c1`, `c2` of the stored cards of the final deck (card `idx` at `2·idx`, `2·idx+1`), indexed like `Hand.cards`. A separate area, not a second `Hand`: the current hand's storage is never written by a preparation call (protocol §13 inv. 15). Adoption copies both kinds of keys, escrow hashes, `J`, the deck chain and, with a final deck, the `2n + 5` stored cards (six slots each; their slots' `tag` still names an earlier hand, so their meta reads as zero, as after `submitShuffleLast`). The preparation's slots are never cleared: later preparations rewrite them non-zero to non-zero.

Re-initialization points (A9): `startHand` resets the hand header, masks and betting variables (`_resetHand`) and writes `contribution`, `streetAmount` and `level` for the `n` participants (`_postBlinds`); `submitShuffleLast` (or an adopted preparation) writes `c1`, `c2` of the `2n + 5` stored slots, whose meta resets through the `tag`. Nothing is read before it is initialized for the current hand; tests cover a hand following a hand with more players (stale entries beyond `n`).

---

## 5. On-chain cryptography

### 5.1 Constants

- `r` (order of `G1`), `p` (base field, as two words), `G` (EIP-2537 encoding) — `contracts/src/core/G1.sol`.
- `D0` — protocol constant (protocol §1), `core/Types.sol`; tests recompute it from `deck_0` (Solidity and `client/core`).
- Transcript tags: `keccak256("TrustPoker/v2/key" | "TrustPoker/v3/shares" | "TrustPoker/v3/reencrypt" | "TrustPoker/v3/blind" | "TrustPoker/v2/complaint" | "TrustPoker/v3/shuffle")` (protocol §2) and the escrow pad's `"TrustPoker/v2/escrow-pad"` (protocol §6.13); commitment-key DST `TRUSTPOKER-V1-BG-CK-BLS12381G1_XMD:SHA-256_SSWU_RO_` (protocol §2.6).
- EIP-2537 precompiles: `BLS12_G1ADD` 0x0b and `BLS12_G1MSM` 0x0c on every proof-carrying call; `BLS12_MAP_FP_TO_G1` 0x10 and SHA-256 (0x02) only in the constructor of `ShuffleVerifier` (hash-to-curve); `MODEXP` (0x05) there and for the Lagrange coefficient of every recovery submission (`Lagrange.inverse`). `CheckDeployment` checks them as forge executes them on a fork of the network (§12).

### 5.2 Proof context

```
ctx = keccak256(abi.encode(DOMAIN, block.chainid, address(this), tableId, handId, seat, owner))   // bytes32, not reduced
DOMAIN ∈ { keccak256("TrustPoker.v2.seat"), keccak256("TrustPoker.v2.hand"), keccak256("TrustPoker.v2.escrow"), keccak256("TrustPoker.v2.shuffle") }
```
`address(this)` is the core (library code runs in its context); `owner` is the seat owner. The seat key's proof uses the `seat` domain with `handId = 0` (protocol §4.2); a hand key uses `hand`, and the board key of a resilient hand uses `escrow` (its escrow pad is bound to the same context). Prepared keys and rounds use `handId + 1`. A new deck's rounds (protocol §9.2) use the `shuffle` domain of the hand; the deck's key `J` and the chain from `D0` keep them apart from the first deck's rounds.

### 5.3 Verifier interfaces

| Function | Statement (protocol) | Calldata |
|---|---|---|
| `SigmaVerifier.verifyKey(ctx, P, proof, extra)` | §2.2; `extra` = the escrow's commitments (with the board key), validated in the same `G1MSM` with scalar 0 | `bytes32`, `Point`, `KeyProof {Point R; uint256 z}`, `Point[]` |
| `SigmaVerifier.verifyShares(P, c1[], d[], proof)` | §2.3; at most 127 items | `Point`, `Point[]`, `Point[]`, `DleqProof {Point T0; Point T1; uint256 z}` |
| `SigmaVerifier.verifyReencrypt(pk, J, c1[2], R[2], H1[2], H2[2], proof)` | §2.5 | `Point × 2`, `Point[2] × 4`, `ReencProof {Point T0; Point[2] T1; Point[2] T2; uint256 z; uint256[2] zr}` |
| `SigmaVerifier.verifyBlinds(D1[], D2[], B1[], B2[], proof)` | §2.8; at most 127 items | `Point[] × 4`, `BlindProof {Point[] U1; Point[] U2; uint256[] z}` |
| `SigmaVerifier.verifyComplaint(E, B, K, proof)` | §2.9: `K = w·B` for the `w` with `E = w·G` (`E` the complainer's seat key, `B` the dealer's board key) | `Point × 3`, `DleqProof` |
| `ShuffleVerifier.verify(ctx, J, X, Y, proof)` | §2.4 | `bytes32`, `Point`, `Point[104] × 2`, `bytes` (6,080) |
| `ShuffleVerifier.commitmentKey()` | §2.6 | — (returns `Point[53]`: `g_1..g_52, h`) |

All verification functions return `bool`; an invalid point makes the call revert (the precompile error burns the gas forwarded, A12) and the core treats a revert like `false` (`try`/`catch`; every caller then reverts with `InvalidProof`). Every function validates every point it receives in its own `G1MSM` (protocol §2.7). A precompile call counts only if it succeeds and returns the 128 bytes of a point: the verifiers revert otherwise, and `G1.add` and `G1.msm` in the core revert `G1AddFailed`. An address without the precompile answers a call with success and no data, so on such a network every proof is rejected (`test/regression/Review3Findings.t.sol`).

### 5.4 Share batches

- A batch is one share proof for `m = cards.length` cards, `1 ≤ m ≤ 26` (no fixed sizes, no padding). A submission may carry several batches; together they must cover the owed set exactly.
- A batch holds hole cards only or community cards only (`BadCardSet` otherwise), since the two classes may be under different keys.
- `P` and every `c1` come from contract state, never from calldata (protocol §2.3). `P` is the seat's full key `Q_i` (`pk_i + bpk_i` in a resilient hand, `pk_i` in a strict one) for hole cards and for every card of a new deck; on a resilient hand's first deck the community cards take `P = pk_i` in `DealHole` (the hand-key parts, protocol §6.4) and `P = bpk_i` after it (board-key shares, protocol §6.6). The openings of the exclusion (§5.6) are share proofs with `P = Q_i` over the pairs' stored sums `S1`; a recovery batch (§5.7) has `P = λ_j·P_ij`, computed on chain from the stored board key and the escrow whose hash is stored.
- Each `d` is validated by the share proof's `G1MSM` before it is added to an accumulator.

### 5.5 Accumulators and reveal

- `acc += d` with `BLS12_G1ADD` (affine, A8). The first share or part of the hand initializes the accumulator. A share sets the seat's bit in `mask`; a hand-key part of a resilient `DealHole` sets it in `partMask`.
- A community card is revealed (`ShareOps.revealCommunity`) when its `mask` equals the holders of the current deck (all `n` for the first deck) and, on a resilient hand's first deck, its `partMask` holds all `n` too; hole cards are decoded in `settle` when their `mask` has all `n` bits. `M = c2 + (−acc)` with `−(x, y) = (x, p − y)` (`O` stays `O`), `cardId = cardTable.idOf(M)`. `cardId = 0` or a repeat of a card already on the board (or, in `settle`, among the board and the decoded hole cards) → protocol fault, the hand is voided (protocol §8.8).

### 5.6 New deck (protocol §9)

- **Re-encryption** (step 1). Every holder, folded or not, calls `submitReencrypt` once, in any order; the call checks the holder's re-encryption of its two hole cards (protocol §2.5): the statement's `c1` and `R = c2 − acc` are read from the first deck's hole slots `i` and `i + n`, whose `acc` holds every other participant's `DealHole` share; the key `Q_i` and `J` come from state. The last one opens round 0.
- **Rounds** (step 2). Every holder shuffles, folded or not (round `r` by the `r`-th holder in roster order, protocol §9.2). `submitRedeal` checks the round like `submitShuffle` (`KeyOps.verifyRound`: the input's `DeckHash` against `deckChain`, which `afterCommunityFailure` resets to `D0`; the shuffle proof under the holders' `J = Σ Q`). The last round stores the candidates: cards `0 .. K−1` of its output, `K = 5 + 2m`, `m` the holders.
- **Targets** of the exclusion (protocol §9.3): each holder's two re-encryptions (roster order), then `(O, M_b)` for every card on the board, `M_b` recomputed from its slot (`c2 − acc`). `targets = 2m + (5 − needed)`, at most 16 + 4.
- **Blinds.** `Δ = Y_k − T_t` for every candidate and target is computed on chain (two `G1ADD` with a negation per pair); the caller sends `B = a·Δ` with one blinding proof (protocol §2.8). The sums `S1 = Σ B1`, `Z = Σ B2` are kept per pair; the first blind of a candidate in a pass overwrites them.
- **Openings.** The open step starts when every holder has blinded the pass. The caller sends `e = q·S1` per pair with one share proof (`P = Q_i`, the `c1` being the pairs' `S1`); `Z −= e`. The holder that opens a candidate last decides it: burned if some pair has `Z = O` (the candidate equals that target's card), clean otherwise. When the pass is done, the clean candidates are installed if there are enough, otherwise the next pass opens with the following candidates. The view (`redealView`) shows `O` for pairs nobody blinded yet in the pass.
- **Sizes.** At nine seats (eight holders) a pass has at most 5 candidates × 16 targets = 80 pairs. One `submitBlinds` with 32 pairs costs 6.50M gas, the whole pass of openings (80 pairs) 3.54M (§10): clients send blinds in parts of at most 32 pairs and openings for the whole pass at once (CLIENT §5c).

### 5.7 Key escrow and recovery (protocol §6.13, §8.11)

- **Keys and escrow at `submitKey`** (and `submitNextKey` in a resilient preparation). The call carries `HandKeys {pk, pkProof, bpk, bpkProof, escrow}`. A strict hand takes `bpk = O` and an empty escrow. In a resilient hand the board key `bpk_i` escrows: `A` must have `n − 2` points and `ct` `n − 1` scalars below `r`; the commitments go into the board key proof's `G1MSM` as `extra` points with scalar 0, so each is validated (protocol §2.7) at no extra call. `pk_i ≠ bpk_i`, and both differ from every key of either kind already submitted. Only `escrowHash[i] = keccak256(abi.encode(bpk_i, A, ct))` is stored; the escrow is in the `KeySubmitted` event with both keys. After the last key `J = Σ Q_i`, with `J ≠ O` and, in a resilient hand, `Σ bpk_i ≠ O` (protocol §13 inv. 8).
- **Complaint** (`ComplaintLib.complainEscrow`). The re-supplied escrow must match the stored hash (of the hand or of the preparation). The complaint proof is checked with `E` = the complainer's `encPk`, `B` = the dealer's board key `bpk_i`, `K` from calldata; then `Escrow.convict` computes the pad from the dealer's `escrow`-domain context, the complainer's sharing point, `bpk_i`, `K` and `keccak256(abi.encode(A))`, decrypts `s' = ct − pad mod r` and compares `s'·G` with `P_ij = bpk_i + Σ x_j^m·A_m` (one `G1MSM` for `P_ij`, one for the comparison). A correct share reverts `InvalidComplaint`. A conviction in the hand penalizes the dealer as at a timeout of the state (`P_pre` in `KeyGen`/`Shuffle`, `P_deal` in `DealHole`) and cancels through `SettlementLib.cancel`; in a preparation it discards the preparation without a penalty. The window (protocol §6.13) is checked from `pendingMask` in `DealHole`: the complainer's own bit and at least one other participant's must still be set.
- **Recovery** (`CryptoLib.submitRecoveryShares`). When the first failure of a resilient hand (`offenderMask = 0`, so on the first deck) in `Reveal` or `Runout` step 1 has a single offender and leaves at least two contenders, `HandLib._shareTimeout` penalizes and folds it as usual and then, instead of `afterCommunityFailure`, calls `HandOps.startRecovery`: `Hand.recovered` = its roster index, the designation (protocol §6.11) stays if it did not fail and three or more contenders are left, is drawn again from this block if it failed, and lapses with two; the state's obligations open again from phase A with the helpers' recovery bits and a new deadline. The recovery cards (`HandOps.recoveryCards`) are the unrevealed community cards whose `mask` lacks the recovered seat: the whole rest of the board, recovered at once. A helper re-supplies the recovered seat's escrow (checked against `escrowHash`); the core computes `λ_j` (`Lagrange.coefficient`) and `P = λ_j·P_ij` from the recovered seat's board key (`Escrow.shareCommitment`, one `G1MSM`), verifies the batches with `verifyShares` against `P` and the cards' stored `c1`, and adds each part to the card's `rec` (§4). With every helper's part in, `rec` joins `acc` as the recovered seat's share (`ShareOps`), which may reveal the card. A non-folded helper's submission in block `phaseBlock` reverts `DesignationPending`, like a contender's shares. A helper that misses its phase or tier is an offender like any other: recovery is then no longer available, the collected parts are dropped and `afterCommunityFailure` decides among the rest.
- **Late shares** (protocol §8.11). While a recovery runs, the recovered seat may call `submitShares` with its own board-key shares (`P = bpk_d`) of exactly the recovery cards, in any phase or tier (`CryptoLib._lateShares`). They enter `acc` as its shares; the recovery parts collected so far are dropped (`recMask = 0`) and every recovery obligation is cleared, so the recovery ends; the cards whose shares are complete open, and the open phase or tier keeps its deadline unless nothing is owed in it any more.

---

## 6. Bank

- `IBank.lock(player, amount)` / `release(player, amount)` / `burn(amount)`: core only. `burn` removes lost frozen amounts from custody and credits nobody (protocol §10.4); `totalBurned()` is the cumulative sum. The bank has no treasury or other receiver: its only credits are a deposit to its depositor and a release to a seat owner.
- `PlayChipsBank`: free balances in play chips; `claim()` credits a fixed amount (1,000,000) to the caller, callable any time. `withdraw` just debits. `burn` debits custody like `TokenBank`. Used by the contract tests only; no deployment script deploys it.
- `TokenBank` (protocol §3.1): free balances in chips of 0.01 of the network's dollar token, an ERC-20 fixed in the constructor (`token`), with `UNIT = 10^(decimals − 2)` read from it there (6 decimals → `UNIT = 10^4`; decimals outside 2..36 are refused). `deposit(amount)` pulls `amount · UNIT` approved tokens with solady's `SafeTransferLib` (tokens that return no bool work too); `depositWithPermit` first calls the token's EIP-2612 `permit` in a `try` (a front-run permit leaves the allowance in place, so the pull still works). The deposit is credited only if the bank's balance grew by exactly the amount (`UnexpectedTransfer` otherwise: fee-on-transfer tokens). `withdraw(to, amount)` debits, then transfers; a refused transfer (an issuer's blocklist) reverts everything. A storage-based reentrancy guard covers `deposit`, `depositWithPermit` and `withdraw`, so a token with transfer hooks cannot re-enter between a transfer and its accounting; it uses ordinary storage (no `TSTORE`), so the bank runs on any EVM chain. No `receive`/`fallback`: native currency is rejected.
  An ERC-20 rather than the native coin: dollar tokens (USDC, USDT0) are ERC-20 contracts, and the beta network pays gas in another coin (XPL on Plasma). A chain whose gas coin is the dollar itself and exposes it through an ERC-20 interface that shares the native balance is served by the same bank through that interface (the profile's `money.sharesNativeBalance`, §13); the bank's accounting then uses that interface only (multiples of `UNIT`).
- Core accounting: `join` locks `buyIn + bond` from the seat owner; `topUp`/`topUpBond` lock more; `leaveTable`/`evict` release `stack + bond` to the owner; penalties stay in custody: `HandOps.penalize` moves the amount from the offender's bond (or stack) into `Hand.penaltyPool`, and the end of the hand (`SettlementLib._sharePenalties`, called by `settle`, `cancel` and the void before `HandEnded`) adds it in equal shares to the stacks of the participants outside `offenderMask`, odd chips clockwise after the button, emitting `PenaltiesShared(amount, seats)`; with no such participant (`SettlementLib._returnPenalties`) each offender gets its `paid` record back into its bond and stack, emitting `PenaltiesReturned(amount, seats)`. Frozen amounts (protocol §8.12) are held apart from the pool and go back to the seat's bond and stack at the end of the hand, or are burned if a new deck replaced one of their withheld cards (`SettlementLib._settleFrozen`, `FrozenSettled`): one `IBank.burn` per call after every state change (protocol §10.4). No chip ever goes to an address outside the table: a pot nobody can win is voided, a pool nobody can receive is returned. Operators never receive funds. `release` and `burn` must never revert for amounts in custody; `burn` only debits custody, so it cannot fail on a transfer.
- `TokenBank.totalChips` counts all chips in existence (free balances plus custody); it changes only in the deposits, `withdraw` and `burn`. The token balance is `UNIT · (totalChips + totalBurned)` plus whatever was sent by a plain `transfer` instead of a deposit: such tokens are credited to nobody and no function moves them. A player's chips are never read from the token balance.
- End of hand (`SettlementLib._endOfHand`, protocol §10.5): every state change (`Idle` included) happens first; the penalty shares are already in the stacks, so a vacated recipient's release includes its share; vacated seats are emptied with `HandOps.vacateSeat` and their releases and the burn follow last (checks-effects-interactions; `test/regression/Review2Findings.t.sol` probes the hand state from inside the bank calls).
- Conservation (protocol §13 inv. 1) is checked in tests as `Σ stack + Σ bond + pot + penaltyPool + Σ frozen == bank.totalLocked()` (`pot` = contributions and dead blinds) and `free + totalLocked + totalBurned == claimed` (`free`: the players' balances; nobody else has one); for `TokenBank` also `totalChips == free + totalLocked` and `token.balanceOf(bank) == UNIT · (free + totalLocked + totalBurned)` (`test/bank/TokenBank.t.sol` reruns the seat, failure and settlement scenario suites on a `TokenBank` core with a `TestDollar`).

---

## 7. Obligation engine

Notation for roster index `i` in the current hand: `F` folded, `A` all-in, `act = ¬F ∧ ¬A`, `R` released, `H` holder of the current deck (every participant for the first deck; for a new deck the participants that have not failed in the hand, folded or not, protocol §9.1). `lacks(c, i)` = bit `i` not in `cards[c].mask`; `recLacks(c, j)` = bit `j` not in `cards[c].recMask`. `U` = unrevealed community cards. `d` = the recovered seat (`Hand.recovered`, protocol §8.10). A seat penalized in the hand (`offenderMask`) owes nothing after `DealHole`, whatever the rows below say: its shares are recovered, or it holds no new deck. `street(s)` = deck indices of street `s`. `hole(i)` = `{i, i+n}`.

### 7.1 Owed cards per state

| State | Seat `i` |
|---|---|
| `DealHole` | `{c ∈ hole(k), k ≠ i}`; in a resilient hand also every community card (its hand-key part, protocol §6.4) |
| `Reveal[s]` | `H ∧ ¬F`: `{c ∈ street(s) : lacks(c,i)}` (all-in players too); `H ∧ F ∧ ¬R`: `{c ∈ U : lacks(c,i)}`; else `∅` |
| `Runout` step 1 (board) | `H ∧ ¬(F ∧ R)`: `{c ∈ U : lacks(c,i)}`; else `∅` |
| Recovery (`Reveal`, `Runout` step 1; `d ≠ NONE`, first deck) | Besides the row above, every participant `j ≠ d`, folded or not: `{c ∈ U : lacks(c,d) ∧ recLacks(c,j)}` (`HandOps.recoveryCards`, `recLacking`); a separate obligation (`ObligationKind.Recovery`, bit in `recPendingMask`) |
| `Runout` step 2 (hands) | `¬F`: `{c ∈ hole(i) : lacks(c,i)}`; else `∅` |
| `Showdown` | `¬F`: `{c ∈ hole(i) : lacks(c,i)}` (or `muck`) |
| `Redeal` | Re-encryption step: every holder that has not re-encrypted. Shuffle step: the shuffler of the current round. Blind and open steps: every holder, for the candidates of the pass it has not covered yet (`blindMask` / `openMask`) |

- Phases and tiers (protocol §6, §6.8, §6.11): in `Reveal`, `Runout` and `Showdown` the owed sets above are opened per phase or tier (`Hand.tier`, `HandOps.tierOf`). Phase A (`TIER_A = 0`) is the folded holders, before every contender. Phase B runs in tiers over the contenders (the non-folded seats, `HandOps.contenders`). In `Showdown`: the opener (`TIER_OPENER = 1`; `Hand.opener`, the last raiser of the river, else the first contender after the button), then every other contender (`TIER_ALL = 5`). In a community state without a designated contender every contender is in `TIER_ALL`. With one (protocol §6.11: `Reveal` and `Runout` step 1 with three or more contenders) the designated contender is alone in `TIER_LAST = 6`; the others are in `TIER_ALL`, or at a table with dynamic penalties in `TIER_COVER + c` by their cover `c`, the lowest first: how many quarters of the liability `L = max(P_mid, ⌈α·pot/100⌉)` (`HandOps.liability`, protocol §8.12) their bond and stack pay, at most 4 (`HandOps.cover`; cover 4 is `TIER_ALL`). Before the draw the candidates stay in their tier; the draw takes the designated one out of it. `HandOps._openPhase` sets `obligedMask`/`pendingMask` to the tier's seats with a non-empty owed set, and `recObligedMask`/`recPendingMask` to its helpers that still owe recovery shares; `_openFrom` opens the first non-empty tier from a given one on, skipping the tiers no seat can belong to; `advance()` opens the next tier when both masks are clear and leaves the state when none is left. Every owed set after the deal is lacking-based, so opening a tier again never re-obliges a seat that already delivered.
- Designation (protocol §6.11): `enterShareState` sets `designate` (a community state with three or more contenders), `designated = NONE` and `phaseBlock = block.number`. `HandOps.resolveDesignation` draws `keccak256(abi.encode(blockhash(phaseBlock), tableId, handId, deckGen, state, street)) mod c` among the `c` candidates in roster order (every contender, or at a table with dynamic penalties the contenders with the highest cover, `HandOps.candidates`), records it, emits `Designated` and, unless the last tier is open, takes its bits out of the open tier's masks. It runs on `designate(tableId)`, which anyone may call and which does nothing else, on a contender's `submitShares` or `submitRecoveryShares` (all three revert `DesignationPending` in block `phaseBlock` itself), and on `timeout()`, whose deadline lies after that block; a folded holder's release does not draw. After 256 blocks `blockhash` reads 0 and the draw is still a fixed function of public data. `handView` and `obligations` show the seat the next such call will fix as soon as `block.number > phaseBlock` (`designationFixed` tells whether it is fixed), with its obligation only in the last tier.
- Share-state timeouts (`HandLib._shareTimeout`): a pending draw is fixed first (the designated seat then owes only in the last tier; a tier left empty by it opens the next one). Every seat with an open obligation of the current tier (`pendingMask | recPendingMask`) failed. In `Reveal`, `Runout` step 1 and `Redeal` each offender pays `P_mid` and folds, all-in or not; a folded holder pays the same and stays folded (protocol §8.6). At a table with dynamic penalties a contender failing at a community card with three or more contenders (the failing ones counted) also has `L − P_mid` frozen (protocol §8.12, `HandLib._freeze`): taken from its bond, then its stack, as far as they hold, kept in `frozenBond`/`frozenStack` with its withheld cards (`withheld`: the street's in `Reveal`, every unrevealed one in `Runout` step 1), announced by `Frozen`. The single offender of a resilient hand's first failure, with at least two contenders left, becomes the recovered seat (§5.7, protocol §8.10); otherwise `RedealLib.afterCommunityFailure` decides: one contender left → `Settle`; none → void (`HandOutcome.Voided`: contributions and dead blinds returned, penalties stand, protocol §8.6); the holders' key sum is `O` → void (protocol §9.1); otherwise a new deck among them, which marks for burning (`burnMask`) every frozen amount with a withheld card still unrevealed. In `Runout` step 2 and `Showdown` the offenders muck by force without a penalty, each with a strike (protocol §8.5, §8.9: `struckMask` keeps the hand from counting as clean for them), and sit out next; if nobody else is left they stay in with equal hands (`Split` settlement), if one is left it wins.
- `Redeal` (protocol §9): the re-encryption step obliges every holder at once (deadline `reveal`); the shuffle step obliges one holder per round, every holder in roster order (`pendingMask` = its bit, deadline `shuffleRound`); each exclusion step obliges every holder (deadline `reveal`). A holder may cover the pass's candidates over several transactions; its bit clears once it has covered all of them. The open step opens when the last holder has blinded; the last opening of a pass opens the next pass or installs the clean candidates and resumes the hand in `Reveal` of the current street, or in `Runout` if betting is closed.
- `Runout` runs in two steps (protocol §6.7): `Hand.runoutHands` is false in step 1; when step 1 has no open obligation the board is complete, `advance()` sets the flag and enters step 2 with a new deadline (a `Runout` entered with the board already complete passes through step 1 at once). A step-1 failure is a community failure, a step-2 failure a hole failure (protocol §8.4) — the timeout classification needs no special case. `handView().runoutStep` reports 1 or 2.
- A seat's own shares must cover its full owed set in one call (`submitShares` may carry several batches); partial submissions are rejected (`BadCardSet`). Hence a seat's obligation in a share state is a single bit of `pendingMask`, set on entering the state or phase for every seat with a non-empty owed set and cleared by its call; `advance()` leaves the open tier when `pendingMask | recPendingMask = 0`. A timeout classifies exactly the seats of those two masks.
- `released` is set when a folded holder delivers all of `U`. All-in players owe the street's shares like active players.
- `Showdown`: a reveal is `submitShares` with the shares for `hole(i)`; `muck(tableId, handId)` (a contender with an open obligation, not the last one) sets folded and clears the seat's pending bit.
- `Bet`: `act(tableId, handId, street, currentBet, action, raiseTo, release)` goes to `CryptoLib.act`, which rejects a mismatch with `StaleAction` right after the state check, before the caller and the turn are looked at (protocol §7.2).
- A voluntary fold passes its release to the share acceptance of `CryptoLib` with exactly `U` (empty on the river), so it is always released; `HandOps.applyAction` alone is used only by the `Bet` timeout (an unreleased fold).

### 7.2 Transition check

After every fulfilling call and after every `timeout`, run `advance()`:

```
loop:
  if state ∈ {Reveal, Runout, Showdown, DealHole} and pendingMask | recPendingMask ≠ 0: stop
  switch state:
    KeyGen    → when keyMask full: J, state = Shuffle, round 0 (in submitKey; deckChain = D0 since startHand)
    Shuffle   → handled in submit functions
    DealHole  → state = Bet[Preflop]; run betting entry checks (protocol §6.5)
    a tier of Reveal / Runout / Showdown done → open the next non-empty tier (new deadline)
    Reveal[s] (no tier left) → state = Bet[s]; first player to act; entry checks
    Runout step 1 (no tier left) → step 2 (enterShareState)
    Runout step 2, Showdown (no tier left) → state = Settle
    Redeal    → handled in RedealLib (rounds, passes; the installation enters Reveal or Runout)
  arm deadline for the new state or phase; emit StateChanged
```

The betting entry check can lead straight to `Settle`, `Runout`, `Showdown` or `Reveal` — the loop repeats until a state or tier with a non-empty obligation set (or `Settle`) is reached. A state is entered with its first non-empty tier, and one iteration opens the next non-empty tier, so only a completed tier costs an extra iteration. The loop guard is 8 iterations (the longest chain, `Reveal` tier → `Bet` → `Runout` step 1 → step 2, needs 4).

### 7.3 Timeout dispatch

| State | Handler |
|---|---|
| `KeyGen`, `Shuffle`, `DealHole` | Offenders = seats with unfulfilled obligations → penalties (`P_pre`, or `P_deal` in `DealHole`) into the pool → cancel (protocol §8.1, §8.2), which shares the pool. A proven escrow complaint (§5.7) cancels the same way with the dealer as the offender |
| `Bet` | Auto check/fold for `toAct` (protocol §7.6), the seat sits out next; `advance()` |
| `Reveal`, `Runout`, `Showdown` | Draw a pending designation; offenders = `pendingMask | recPendingMask` (none: the next tier opens). Community states: `P_mid`, fold, at a table with dynamic penalties a frozen amount (protocol §8.12); the single offender of a resilient hand's first failure with two or more contenders left is recovered (`HandOps.startRecovery`, protocol §8.10), otherwise `RedealLib.afterCommunityFailure` (`Settle`, void or `Redeal`); hole states: forced mucks with strikes, or the split settlement when nobody else is left, then `advance()`. The penalties stay in the pool and frozen amounts apart until the end of the hand |
| `Redeal` | As a community state, without frozen amounts: every holder that has not re-encrypted, the shuffler of the round, or every holder that has not covered the pass, pays `P_mid` and folds (a folded holder stays folded); then `afterCommunityFailure` among the rest |
| `Settle` | Not applicable (`settle()` instead) |

`timeout()` reverts with `DeadlineNotReached` before the deadline and `WrongState` in `Idle`/`Settle`.

### 7.4 Deadlines

Armed only by `HandOps.arm` (protocol §13 inv. 3), which is called on: `startHand` (`KeyGen`, or the state an adopted preparation enters, `PrepLib.adopt`); each shuffle round (`PrepLib`); entering a share state or its next tier (`HandOps.enterShareState`, `advance()`); each new player to act in `Bet` (`advance()`); the start of a recovery (`HandOps.startRecovery`); and each step and round of a new deck (`RedealLib`). `enterSettle` and the end of the hand clear the deadline. No seat-management or preparation call touches it, nor `designate`; the recovered seat's late shares arm it only when they leave the open tier with nothing owed.

---

## 8. Settlement algorithm (protocol §10)

```
live = non-folded seats (Split settlement, protocol §8.5: all treated as equal hands)
levels = sorted distinct contributions of live seats
prev = 0
for L in levels:
   amount = Σ_k min(contribution_k, L) − min(contribution_k, prev)   over all roster entries
   lowest level: + the posters' dead small blinds
   top level: + chips of folded seats above max(levels)
   eligible = live seats with contribution ≥ L
   winners = best hands among eligible (Split, or a single live seat: all eligible)
   split amount equally; remainder chips one each to winners clockwise after buttonSeat
   prev = L
no live seat → void: every contribution and dead blind returned (protocol §8.6; a community failure
    that leaves nobody voids before `Settle`, so `settle` meets this only as a fail-safe)
then the penalty pool → equal shares to the participants not penalized, odd chips clockwise
    after buttonSeat; nobody → each offender gets its own back (protocol §10.4; `PenaltiesReturned`)
then every frozen amount → back to bond and stack as taken, or burned if a new deck
    replaced one of its withheld cards (protocol §8.12; `FrozenSettled`)
```

With two or more live seats and a normal settlement, `settle` first decodes every live seat's hole cards (§5.5); a point that is not a card or a repeated card voids the hand.

Hand strength: `HandRank` (`src/lib/HandRank.sol`, protocol §10.3). One `uint32` score per hand: category in bits 26..29, then a 13-bit rank mask of the defining cards and a 13-bit mask of the deciding side cards. Within a category both masks have a fixed number of bits, so integer order of scores is hand order. Tests: unit cases, fuzzing against a brute-force best-of-21 reference, and 10,000 situations ranked by pokersolver (`script/handrank-oracle/`, test only).

---

## 9. Testing architecture

| Layer | Location | Verifiers | Crypto |
|---|---|---|---|
| Library and setup unit tests | `contracts/test/lib/` (`Core.t.sol`: `CardTable`, `G1`, `Ctx`; `HandRank.t.sol`; `CoreSetup.t.sol`: constructor wiring, table parameters, join validation, `PlayChipsBank`) | Real where used | Real (`G1`, `CardTable`, `D0`) |
| Verifier tests | `contracts/test/verifiers/` | Real `SigmaVerifier`, `ShuffleVerifier` | Proofs from the Solidity test provers (`SigmaProver`, `ShuffleProver`) and from `client/core` fixtures (`test/fixtures/sigma/`, written by `client/core` `scripts/contract-fixtures.ts` and `src/protocol/bls/fixtures.ts`); cheating provers, bit flips, non-canonical, off-curve and non-subgroup points; the commitment key against RFC 9380 and against the client |
| Scenario tests (protocol §15) | `contracts/test/scenarios/` (escrow complaints and board keys E1–E12 in `EscrowComplaints.t.sol`, recovery and late shares V1–V9 and V11–V16 in `Recovery.t.sol`, dynamic penalties M1–M12 and M14–M19 in `DynamicPenalties.t.sol`, V10 and M13 in `test/gas/MultiWayGas.t.sol`) | Real `SigmaVerifier` and `ShuffleVerifier` with proofs from `SigmaProver` and `ShuffleProver`; the harness fixes the deal through a chosen permutation in the last round. `AcceptAllShuffle` with `DeckRigger` only for decks with plaintexts no real shuffle can produce (a point that is not a card, D17) | Real points: hand and board keys, escrows (Feldman commitments, padded shares), shares and hand-key parts, recovery shares `λ_j·s_dj·c1`, complaint keys, hole re-encryptions, blinds and openings computed with `TestG1` (precompiles) |
| Bank tests | `contracts/test/bank/` | As scenarios | `TokenBank` against hostile tokens (blocklist, fee on transfer, transfer hooks, odd decimals); the seat, failure and settlement suites rerun on a `TokenBank` core |
| Chat and names | `contracts/test/chat/`, `contracts/test/names/` | As scenarios / — | `TableChat` against the core's seats; `NameRegistry` |
| Regression tests | `contracts/test/regression/` (`DesignAttacks.t.sol`: the attacks of protocol §13 inv. 11 and the subgroup check of inv. 14; `ReviewFindings.t.sol`, `Review2Findings.t.sol`, `Review3Findings.t.sol`: findings of reviews) | As scenarios; a few deploy a bare core with accepting verifiers | Real points |
| Gas per entry point | `contracts/test/gas/` (profile `gas`, isolated transactions) | Real | `snapshots/HeadsUpGas.json`, `snapshots/MultiWayGas.json`; every multi-way transaction is asserted < 10M gas |
| Invariant tests | `contracts/test/invariants/` (`InvariantsTest` on a resilient table, `InvariantsStrictTest` on a strict one, `InvariantsDynamicTest` on a resilient table with dynamic penalties of 100 %) | `AcceptAllSigma`, `AcceptAllShuffle` (proofs are not checked: the fuzzer's decks may carry any plaintext) | Real curve arithmetic with small scalars (hand keys < 2^40, deck randomness < 2^12); correct escrows, so recovery shares are real |
| End-to-end hands | `client/core` `npm run test:e2e` (`scripts/e2e.sh`): throwaway anvil (Prague), `Deploy.s.sol`, the client library's own provers and planner (heads-up checklist, a new deck, a recovered seat at a resilient table and its late shares: `resilient.e2e.test.ts`); `bots` `scripts/local-e2e.sh` (bots at a resilient table); run by hand, not in CI | Real | Real |

Test harness (`contracts/test/utils/`):
- `TestG1` — `G1` helpers on the EIP-2537 precompiles (`mul`, `mulG`, `add`, `neg`, scalars mod `r`).
- `SigmaProver` — TEST ONLY Solidity prover for key, share, re-encryption, blinding and complaint proofs (same transcripts as `client/core`), so scenarios run the real `SigmaVerifier`. `ShuffleProver` — the same for shuffle rounds.
- `AcceptAllShuffle`, `AcceptAllSigma` (`AcceptAllVerifier.sol`) — accepting stand-ins for the decks a real shuffle cannot produce, the invariant fuzzer and bare-core tests.
- `DeckRigger` — with the accepting shuffle verifier, builds a final deck encrypting chosen plaintexts under `J` with known randomness.
- `LobbyRecords` — decodes the records of `openTables`.
- `TableHarness` — deploys the core (real verifiers by default), seats simulated players (`Player`: owner, operator, seat key, deterministic hand and board keys; escrows, shares and hand-key parts, late shares, recovery shares, complaints, hole re-encryptions, blinds and openings), runs `startHand`, fulfils obligations on request (shuffle rounds with a chosen permutation in the last round, a new deck's re-encryption step and rounds with a chosen order of its first cards, `_setRedealTop`; the exclusion passes), warps time and moves to the next block before a deadline passes or a contender's share (protocol §6.11). `_checkInvariants()` (called at the end of every scenario) asserts protocol §13 inv. 1, 18 and 23 (custody with frozen amounts, also bank balances vs. claims; the pool and frozen amounts in `Idle`), 2 (drives the current state to `Idle` with `timeout`/`settle` only, on a snapshot), 3 (outsider calls do not move the deadline), 8 (keys of both kinds distinct, `J = Σ Q` of the holders `≠ O`) and 19 (the set of open tables); while logs are drained it checks 4 (every `OffenderPenalized` ≥ `P_pre` unless the seat is left without chips), 5 (every `PotAwarded` winner is a live roster seat), 6 (every `CardRevealed` card has the mask of its deck's holders), 10 (a new deck's community card is on the board once and is no holder's hole card) and 18 (penalty recipients); inv. 20 on the recovery obligations; inv. 9 is checked after every last key and by F7; inv. 7 by S10; inv. 11 and 14 by `DesignAttacks.t.sol` and F10; inv. 15 by N1–N12; inv. 16 by L1–L7 and M2–M4; inv. 17 by D3–D5 and R1–R16; inv. 20 also by V1–V16; inv. 21 and 22 by E1–E9; inv. 23 also on every `Frozen` event when logs are drained (the amount against `L − P_mid`, the seat's failure) and by the M scenarios; inv. 24 by E10–E12; inv. 25 by T7–T8.

Rules:
- Test names carry the scenario ID: `test_D3_foldedUnreleasedMissesRelease()`.
- Every scenario in protocol §15 has exactly one test with its ID; `contracts/script/check-scenarios.sh [maxStage]` lists missing and duplicated IDs (greps the matrix against test names; the last column of a protocol §15 row is read as its stage, and an optional `maxStage` limits failures for missing IDs to rows up to that stage). A row whose last column is `—` is a removed scenario: no test may carry its ID. `contracts/script/check-scenarios.test.sh` tests the script on fixtures.
- Tests outside protocol §15 never start with a scenario-shaped ID (`test_<letter><digits>_`): regression tests carry their review's namespace (`test_review2_M1_...`) or `test_attack_...`.
- Invariant handler actions (`test/invariants/Handler.sol`, one 9-seat table, 12 owners with session keys): `join` (direct or through a session grant; every other newcomer turns on `postToEnter`), `leaveSeat`, `topUp` / `topUpBond` by owner or operator, `sitOut` / `sitIn`, `postToEnter` (after every `startHand` the handler checks protocol §5 rule 5a for each poster), `evict`, `setOperator`, `revokeGrant`, `warp`, `startHand`, `progress` (1–24 honest steps: keys, shuffle rounds, share batches of random sizes, random legal betting actions, reveal or muck, settle; 1 in 32 final decks carries a non-card point; a new deck's re-encryptions, rounds with a random permutation, blinds and openings for random parts of a pass; a contender's share in block `phaseBlock`, which must revert `DesignationPending`; `designate`; recovery shares from the helpers and late shares from the recovered seat), `prepare` (preparation calls, escrows in a resilient preparation; the current hand's state, deadline, turn, chain and obligations must not change: inv. 15), `timeoutNow` (skip obligations, partly fulfilled first), `failOne` (one seat misses the current obligation; in a community state that recovers its seat on the resilient table's first failure and starts a new deck otherwise), `badShares` (invalid submissions that must revert). Invariants (`Invariants.t.sol`) on the state after every call: protocol §13 inv. 1, 18 and 23, 2, 8 and 9 (also: a new deck's chain starts at `D0` under `Σ Q` of its holders, and after a new deck every participant holds it unless it was penalized in the hand), 12, 13, 16 (`invariant_designation`: a designation exactly in a community state with three or more contenders, of a non-folded contender, owing nothing before the last tier and alone in it), 19 (`invariant_openTables`); as handler ghost counters: 3, 4, 5, 6, 7, 9, 10, 12, 13, 15, 16, 18, 20, 23; the three suites (resilient, strict and dynamic table) run the same handler; every call the handler expects to succeed must succeed (`fail_on_revert = true`).
- Foundry profiles (`contracts/foundry.toml`): `default` (fuzz 256 runs; invariant 64 runs × depth 64; `test/gas/` excluded), `ci` (fuzz 2,048 runs; invariant 256 runs × depth 128), `gas` (only `test/gas/`, every call an isolated transaction). Gas snapshots are committed: `.gas-snapshot` (`forge snapshot`, `make snapshot`) and the per-entry-point `snapshots/HeadsUpGas.json` and `snapshots/MultiWayGas.json` written by `FOUNDRY_PROFILE=gas forge test`; changes are reviewed in the diff, no gas threshold is enforced automatically.
- CI (`.github/workflows/ci.yml`) runs only when started by hand (`workflow_dispatch`). Contracts job: `forge build --sizes`, `forge fmt --check`, `FOUNDRY_PROFILE=ci forge test`, `node script/gen-card-table.mjs --check`, `check-scenarios.test.sh`, `check-scenarios.sh 6`, `check-sizes.sh`, `FOUNDRY_PROFILE=gas forge test`. Client jobs: `client/core` typecheck and unit tests (real Σ proofs and shuffle rounds); `web`, `app` and `bots` typecheck, tests and builds.

---

## 10. Gas budget

From the committed snapshots (`FOUNDRY_PROFILE=gas forge test`, every call an isolated transaction, intrinsic gas and calldata included; `snapshots/HeadsUpGas.json`, `snapshots/MultiWayGas.json`, written 2026-12-16). Every proof is real: Σ proofs from `test/utils/SigmaProver.sol`, shuffle proofs from `test/utils/ShuffleProver.sol`, verified by the deployed `SigmaVerifier` / `ShuffleVerifier`. Steady state = a later hand at the table (storage slots reused); first hand at a fresh table in brackets where it differs. Tables of three or more seats are resilient unless a table says otherwise; heads-up hands never have a board key or an escrow.

Verifier cost alone (`test/verifiers/Verifiers.t.sol`, external call, measured 2026-12-16): key proof 39k (without escrow points); complaint proof 78k; share proof 85k / 137k / 314k / 2.11M for 2 / 5 / 16 / 127 items; re-encryption proof 156k; blinding proof 73k / 768k / 4.42M for 1 / 16 / 80 pairs; shuffle proof 1.97M (one 271-point `G1MSM`, 6,080-byte proof). Deploying `ShuffleVerifier` costs 3.90M (it hashes the 53 commitment-key generators to the curve in its constructor).

| Target (every transaction) | Measured |
|---|---|
| < 10M gas at 9 seats (hard limit, A10) | largest: `submitBlinds` with 32 pairs at n = 9 (strict table), **6.50M**; without a new deck the first-hand `submitNextShuffleLast` at n = 9, 5.68M |
| `submitShuffle` ≤ 3.0M | 2.59–2.73M (prepared and new-deck rounds included) |
| `submitShuffleLast` ≤ 6.0M | 2.81M heads-up … 5.62M (first hand, n = 9) |
| `act` ≤ 0.15M | ≤ 0.18M without dynamic penalties (n = 9 check into a reveal: 177k), ≤ 0.34M with them (the tiers by cover): above the target |
| `settle`, n = 9 ≤ 1.5M | 0.75M |
| `timeout` ≤ 1.0M | ≤ 0.57M |
| `submitRecoveryShares` ≤ 1.0M | ≤ 0.82M (n = 9) |
| A new deck's transactions ≤ 7.0M | ≤ 6.50M (n = 9) |

Heads-up:

| Call | Gas |
|---|---|
| `createTable` | 329k |
| `join` (first seat of a table: it enters the set of open tables; seat key proof) | 371k |
| `startHand` | 158k (287k) |
| `submitKey` (key proof) | 120k (171k) |
| `submitKey`, last (computes `J`) | 156k (207k) |
| `submitShuffle` | 2.59M (2.59M) |
| `submitShuffleLast` | 2.81M (3.74M) |
| `submitShares` DealHole (2 cards) | 223–237k (359–374k) |
| `submitShares` flop (3 cards; last one reveals 3) | 281–381k (380–487k) |
| `submitShares` turn / river (1 card) | 177–228k (226–246k) |
| `submitShares` showdown (2 cards) | 234–247k |
| `act` (check / call / raise) | 74–131k (75–132k) |
| `act` fold preflop with release (5 cards) | 563k |
| `settle` (showdown, 2 hands / one player left) | 239k / 111k |
| `timeout` (KeyGen cancel / Bet / Reveal community failure: the last player left wins) | 130k / 86k / 119k |
| `leaveTable` / `sitIn` / `topUpBond` | 93k / 41k / 60k |

n = 3, 6, 9 (maximum over the transactions of a kind; hand: everyone limps, checks down, all reveal):

| Call | n = 3 | n = 6 | n = 9 |
|---|---|---|---|
| `startHand` | 207k (351k) | 212k (382k) | 248k (419k) |
| `submitKey` (board key with escrow) | 196k (316k) | 251k (371k) | 306k (426k) |
| `submitKey`, last (computes `J`) | 253k (373k) | 341k (461k) | 428k (548k) |
| `submitShuffle` | 2.65M | 2.65M | 2.65M |
| `submitShuffleLast` | 2.88M (4.01M) | 3.07M (4.81M) | 3.26M (5.62M) |
| `submitShares` DealHole (hole cards and the five hand-key parts) | 665k, 4 cards (1.26M) | 975k, 10 cards (1.97M) | 1.28M, 16 cards (2.68M) |
| `submitShares` flop / turn, river / showdown | 404k / 236k / 263k | 419k / 246k / 290k | 444k / 259k / 322k |
| `act` (call / check) | 110k / 116k (110k / 133k) | 146k / 144k | 147k / 177k |
| `settle`, all reveal | 311k | 529k | 747k |
| `timeout` KeyGen, everyone misses (the penalties are returned) | 236k | 378k | 521k |
| `timeout` Reveal, phase A misses (`n − 1` offenders fold, one player left) | 133k | 200k | 267k |
| `settle`, one player left | 135k | 175k | 215k |
| Whole hand (transactions) | 15.3M (35) | 32.3M (68) | 51.5M (101) |
| ... first hand at a fresh table | 17.7M | 36.0M | 56.6M |
| Strict table: `submitKey` / last | 123k / 164k | 130k / 188k | 137k / 211k |
| Strict table: `submitShares` DealHole | 343k | 652k | 955k |
| Strict table: whole hand | 14.1M | 29.6M | 47.0M |

A resilient hand costs about 4.5M more than a strict one at n = 9 (51.5M against 47.0M): the board key's proof, its escrow in calldata and the escrow's `n − 2` extra points in that proof's `G1MSM` (`submitKey` 306k against 137k), and the hand-key parts of the five community cards with their own share proof in every `DealHole` transaction (1.28M against 0.95M).

Prepared hands (protocol §6.10; the preparation's transactions are counted in the hand that sends them):

| Call | n = 3 | n = 9 |
|---|---|---|
| `submitNextKey` (board key with escrow) | 233k (427k) | 396k (564k) |
| `submitNextKey`, last (computes `J_next`) | 277k (448k) | 510k (681k) |
| `submitNextShuffle` | 2.67M | 2.73M |
| `submitNextShuffleLast` (stores the deck in `Prep`) | 2.89M (4.02M) | 3.32M (5.68M) |
| `startHand` adopting a final deck | 0.90M | 1.84M |
| Whole hand incl. the next hand's preparation | 16.2M | 54.5M |

A recovered seat (protocol §8.11; `test/gas/MultiWayGas.t.sol` `test_gas_recovery_n3`, `test_V10_recoveryGas_n9`): the designated contender misses its flop shares after the others delivered theirs; it pays `P_mid` and folds, and each of the `n − 1` others supplies its part of the five community cards in one transaction:

| Call | n = 3 | n = 9 |
|---|---|---|
| `timeout` Reveal, one offender (a recovery starts) | 216k | 326k |
| `submitRecoveryShares` (5 cards) | 690k | 779k |
| `submitRecoveryShares`, last (opens the flop) | 597k | 713k |
| Whole hand with the recovery (transactions) | 15.5M (31) | 55.2M (103) |

A table with dynamic penalties (α = 100 %, n = 9; `test_M13_dynamicPenaltyGas_n9`): the designated contender, drawn among the candidates, misses its flop shares, has `L − P_mid` frozen and is recovered; the frozen amount returns at settlement. The tiers by cover cost the transitions into a reveal (`act` check 341k against 177k); the timeout that freezes and starts the recovery costs 561k, `submitRecoveryShares` up to 824k, `settle` 750k; the whole hand 56.3M (103 transactions) against 55.2M for the same recovery without dynamic penalties.

An escrow complaint at n = 3 that convicts the dealer and cancels the hand costs at most 319k (`forge test --gas-report` over `test/scenarios/EscrowComplaints.t.sol`).

A new deck (protocol §9; strict table, `test/gas/MultiWayGas.t.sol` `test_gas_redeal_n*`): one player misses its flop shares, the other `n − 1` make a new deck (every holder shuffles); blinds sent two candidates per transaction (32 pairs at n = 9), openings five (the whole pass):

| Call | n = 3 | n = 6 | n = 9 |
|---|---|---|---|
| `timeout` Reveal, one offender (the new deck starts) | 188k | 215k | 243k |
| `submitReencrypt` (two hole cards) | 0.55M | 0.55M | 0.55M |
| `submitReencrypt`, last (the shuffle opens) | 0.56M | 0.56M | 0.56M |
| `submitRedeal` (a round) | 2.60M | 2.66M | 2.66M |
| `submitRedeal`, last (stores the candidates) | 3.87M | 4.67M | 5.47M |
| `submitBlinds` (≤ 2 candidates) | 1.77M | 4.12M | **6.50M** |
| `submitOpenings` (≤ 5 candidates) | 1.31M | 2.29M | 3.54M |
| Whole hand with the new deck (transactions) | 30.5M (43) | 100.6M (107) | 201.7M (167) |

A shuffle round is dominated by the Bayer–Groth check (one 271-point `G1MSM`, 1.97M of the 2.6–2.7M). A recovery adds 3.7M to a hand at n = 9 (55.2M against 51.5M); a new deck quadruples a hand (201.7M against a strict hand's 47.0M). The largest transaction is a new deck's `submitBlinds` (6.50M at 32 pairs), below the 10M design limit and the EIP-7825 cap of 2^24. The exclusion's cost grows with the pairs (candidates × targets): a client that sent a whole flop pass of blinds at once (80 pairs at n = 9) would exceed 10M, so the client splits blinds into parts of at most 32 pairs (CLIENT §5c).

---

## 11. Toolchain

Pinned versions. Each was the latest stable release when last checked online (date and source per row; rule: CLAUDE.md "Versions"). Install: `make tools` (`scripts/install-tools.sh`: Foundry and Node into `.tools/bin`, checked against pinned SHA-256 hashes for linux-x86_64), `make rust` (`scripts/install-rust.sh`: Rust, the Windows target, cargo-xwin), `git submodule update --init --recursive`, `npm ci` per package.

| Component | Version | Pinned in | Checked | Source |
|---|---|---|---|---|
| Foundry (forge, cast, anvil) | 1.10.1 | `scripts/install-tools.sh` | 2026-12-16 | GitHub releases API, `foundry-rs/foundry` (not a pre-release) |
| solc | 0.8.39, the latest release that solady v0.1.27 (`pragma solidity ^0.8.4`) compiles with; `evm_version = prague` (EIP-2537), optimizer 200 runs, `via_ir = false` | `contracts/foundry.toml` | 2026-12-16 | `binaries.soliditylang.org/linux-amd64/list.json` |
| Node.js | 26.15.0 LTS | `scripts/install-tools.sh` (hash from nodejs.org `SHASUMS256.txt`) | 2026-12-16 | nodejs.org `dist/index.json` |
| forge-std | v1.18.0 | git submodule `contracts/lib/forge-std` | 2026-12-16 | GitHub releases API, `foundry-rs/forge-std` |
| solady | v0.1.27 | git submodule `contracts/lib/solady` | 2026-12-16 | GitHub releases API, `Vectorized/solady` |
| `@noble/curves`, `@noble/hashes` | 2.5.0 | `client/core` | 2026-12-16 | npm registry (`npm view <pkg> dist-tags.latest`) |
| viem | 2.58.13 | `client/core`, `app`, `web`, `bots` (one copy) | 2026-12-16 | npm registry |
| vite | 8.4.4 | `client/core`, `app`, `web`, `bots` | 2026-12-16 | npm registry |
| vitest | 5.1.2 | `client/core`, `app`, `bots` | 2026-12-16 | npm registry |
| typescript | 7.0.2 | every package | 2026-12-16 | npm registry |
| `@types/node` | 26.6.12 | every package | 2026-12-16 | npm registry |
| react, react-dom | 19.3.1 | `app`, `web` | 2026-12-16 | npm registry |
| `playwright-core` (browser e2e only) | 1.66.0 | `app`, `web` | 2026-12-16 | npm registry |
| `@tauri-apps/api` 2.13.0, `@tauri-apps/cli` 2.13.1 | as listed | `app`, `desktop` | 2026-12-16 | npm registry |
| `@vitejs/plugin-react` 6.3.1, `@types/react` 19.3.4, `@types/react-dom` 19.3.0, `@fontsource-variable/inter` 5.3.2 | as listed | `app`, `web` (the font: `app` only) | 2026-12-16 | npm registry (`app/README.md` "Versions") |
| Rust | 1.100.1 | `scripts/install-rust.sh` | 2026-12-16 | static.rust-lang.org `channel-rust-stable.toml` |
| cargo-xwin (Windows cross-compilation) | 0.25.0 (`cargo install --locked --version`) | `scripts/install-rust.sh` | 2026-12-16 | crates.io API `https://crates.io/api/v1/crates/cargo-xwin` (`max_stable_version`); its use: v2.tauri.app/distribute/windows-installer/ |
| Tauri crates | `tauri` 2.13.1, `tauri-build` 2.8.1, `tauri-plugin-opener` 2.7.3 (scoped `open_url` only); native dialog via `rfd` 0.18.0, the library `tauri-plugin-dialog` uses | `desktop/src-tauri/Cargo.toml` | 2026-12-16 | crates.io API; v2.tauri.app/plugin/opener/ |
| Other crates | serde 1.0.230, serde_json 1.0.157, thiserror 2.0.21, tempfile 3.27.0 (tests) | `desktop/src-tauri/Cargo.toml` | 2026-12-16 | crates.io API |
| Release CI | runners `ubuntu-24.04`, `windows-2025` (`macos-26` entries commented out) | `.github/workflows/release.yml` | 2026-12-01 | github.com/actions/runner-images (README) |
| GitHub Actions | pinned by commit: checkout v7.0.1 (CI, release, Pages), setup-node v7.2.0, upload-artifact v7.0.2 (release), configure-pages v6.0.0, upload-pages-artifact v5.0.0, deploy-pages v5.0.1 (Pages) | `.github/workflows/ci.yml`, `release.yml`; `scripts/publish/pages.yml` | 2026-12-16 | GitHub releases API (`repos/actions/<name>/releases/latest`), tag commits from the git refs API |
| CI | `ubuntu-latest`, run by hand (`workflow_dispatch`) | `.github/workflows/ci.yml` | — | — |

Details and hashes of the desktop build: `desktop/README.md`.

---

## 12. Chain requirements

What the contracts and the clients need from a network. `script/CheckDeployment.s.sol` checks the precompiles, the commitment key, the card table and the wiring of every deployment (`docs/DEPLOYMENT.md`). It runs in forge's EVM on a fork of the chain, so the precompiles it calls are forge's. Of the network's own, the commitment key that the `ShuffleVerifier` constructor computed on chain shows `G1ADD`, `MAP_FP_TO_G1`, SHA-256 and `MODEXP`; the network's `G1MSM` is not called by the script.

- **EVM level.** Compiled for `prague` (EIP-2537). The local rehearsal of a deployment runs the hardfork its profile names (`tooling.hardfork`, §13).
- **EIP-2537 precompiles** at their specified addresses and with their specified checks: `BLS12_G1ADD` (0x0b) and `BLS12_G1MSM` (0x0c, whose subgroup check every calldata point relies on, protocol §2.7) on every proof-carrying call; `BLS12_MAP_FP_TO_G1` (0x10), SHA-256 (0x02) and `MODEXP` (0x05) in the `ShuffleVerifier` constructor; `MODEXP` also for the Lagrange coefficient of every recovery submission (§5.1). Verifier calls forward all gas (A12): a repricing changes costs, and the core keeps working as long as each transaction fits the network's limits.
- **Gas per transaction.** The largest play transaction is 6.50M (§10); the largest deployment transaction is `RedealLib`, 4.62M on Plasma Testnet (the core: 4.19M) (`contracts/deployments/plasma-testnet.json`). Both are below the EIP-7825 cap of 2^24.
- **Contract size.** EIP-170: every contract and library ≤ 24,576 bytes (§3).
- **Block data.** `block.timestamp` for deadlines (protocol §4.4; validators can shift it by seconds); `blockhash` of the last 256 blocks for the designated contender (protocol §6.11; older hashes read 0).
- **No transient storage needed**: `TokenBank`'s reentrancy guard uses ordinary storage.
- **The deterministic CREATE2 deployer** (`0x4e59b44847b379578588920ca78fbf26c0b4956c`), through which forge deploys the linked libraries (`contracts/script/net/record-deployment.mjs` checks it).
- **A dollar ERC-20** with 2 to 36 decimals (6 for USDC and USDT0), optionally with EIP-2612 permit; the bank's constructor refuses other tokens (§6).
- **For the clients**: `eth_getLogs` over some thousand blocks; Multicall3 strongly recommended (without it the client reads view by view, several requests per table poll instead of one, and public RPCs rate-limit early); RPC endpoints of at least two independent operators for the quorum check (`docs/THREAT_MODEL.md` §4.5, residual risk 13).

---

## 13. Network profiles

The service is not tied to a chain. Everything chain-specific lives in one JSON file per network, `networks/<id>.json`, and every tool reads it from there; `networks/index.json` names the networks the published app runs on: `beta`, a test network and the default, and `real`, one with real money (`{"beta": "plasma-testnet", "real": "plasma"}`; `docs/CLIENT.md` §1.1). The app gets the second as soon as its deployment is recorded. Moving either to another chain: add a profile, deploy (`scripts/deploy-network.sh <id> --yes`), change that line, publish. Profiles in the repository: `plasma-testnet` (test money), `plasma` (real money) and `anvil` (local development).

| Field | Meaning | Used by |
|---|---|---|
| `id`, `name`, `chainId`, `testnet` | Identity. `testnet: false` is a network with real money: scripts that send transactions there need an explicit `--real-money` (`LIVE_REAL_MONEY=1` for the live run), the bots refuse it, the app marks it | deploy scripts, client, bots |
| `rpcUrls`, `explorerUrl` | Public endpoints (primary first), explorer | client RPC list and links, wallet "add network", deploy dry run |
| `rpcListUrl` | The network's official list of RPC endpoints (a docs page) or `null` | Settings → Network (web) |
| `nativeCurrency` | The gas token (name, symbol, decimals) | wallet "add network", fee and gas amounts shown to people |
| `money.token`, `symbol`, `decimals` | The dollar token the bank is bound to (`null` on anvil: the deployed `TestDollar`) | `TokenBank` constructor, client balances and deposits |
| `money.permit` | EIP-2612 domain `{name, version}` or `null`; the client uses permit only if `DOMAIN_SEPARATOR()` matches it, else `approve` + `deposit` | `client/core` `bank.ts` |
| `money.sharesNativeBalance` | The dollar token is the gas coin's own balance, seen through an ERC-20 interface (a chain whose gas coin is the dollar): one balance in the UI, deposits keep a fee reserve; `false` on every profile in the repository | client; `CheckDeployment` funds its simulated smoke players with `vm.deal` |
| `fees.minMaxFeePerGasWei`, `fees.priorityFeeWei` | Fee policy: `maxFeePerGas = max(floor, 2 × baseFee) + tip`; the floor is for a chain that drops transactions below a minimum fee (Plasma has none and a 0.01 gwei tip) | `client/core` `tx.ts`, bots, deploy scripts |
| `gasBudget.sessionTarget`, `sessionMin`, `ownerReserve` | Gas-token amounts: what a session key is topped up to and when, what an owner keeps; raised at runtime if the largest gas limit the client sends (10M × maxFeePerGas) needs more | client, bots |
| `rpc.logsBlockRange`, `rpc.retryCodes`, `rpc.requestsPerSecond` | `eth_getLogs` page size; JSON-RPC error codes of the network's endpoints that mean "retry" (none on Plasma); the sustained request rate one client process keeps to, below what the endpoints were measured to take (optional; Plasma 10 of a measured 15) | `client/core` `source.ts`, `clients.ts`; bots' token bucket (`bots/src/rpc.ts`, default of `--rps`) |
| `multicall3` | Multicall3 address (code checked on chain) or `null`: views read together go in one `eth_call`, which keeps the client under public RPC rate limits | `client/core` `chainOf`, app `rpc.ts` |
| `gasUsdFeeds[]` | `{url, path}` of public price APIs (GET, JSON, the dollar price at the dot-separated `path`), tried in order once per load; `[]` where the gas token is the dollar or has no price | app `live/price.ts`: fees shown in dollars (display only) |
| `faucets[]` | `{asset: "gas" | "money", name, url}`: where to get each token — faucets on a test network, a bridge or a list of markets on one with real money | wizard, Wallet panel, bots' messages, release notes |
| `tooling.hardfork` | EVM hardfork of the local rehearsal (`anvil --hardfork`) | `scripts/deploy-network.sh` |
| `verified` | Date, notes and sources of every fact (CLAUDE.md: external facts are verified online) | people |

How the parts use it:
- **Scripts** (`scripts/lib/networks.mjs`): validate profiles (`node scripts/lib/networks.mjs check`), export them to shell (`env <id>`), build `config.json` (`makeConfig`, `config <id>`) — `publish-beta.sh`, the desktop build (`desktop/scripts/beta-config.mjs`) and the app's local config (`app/scripts/write-config.mjs`) all go through it, so they cannot drift apart.
- **Contracts**: the profile's token goes into `TokenBank`; `DeployNetwork.s.sol` refuses another chain id, and a network with real money unless `NETWORK_REAL_MONEY=true` (set by `deploy-network.sh --real-money`); `CheckDeployment.s.sol` checks `bank.token()` against the profile.
- **Client** (`client/core/src/chain/network.ts`): `config.json` (version 3) carries the profile as its `network` block with the deployment's token, and the network with real money the same way in its `real` block; `parseNetwork` validates it and `registerNetwork` makes it the policy for its chain id: fees (`policyFees`), the viem chain definition (with its Multicall3), RPC retries, the log page, gas budgets (`sessionGasBudget`, `ownerGasReserve`). The app shows money (the dollar token, in dollars) and gas (the gas token, in its own unit — or dollars where it is the dollar) separately, and prices each action from its measured gas times the current gas price (`app/src/model/costs.ts`).
- **Bots** read the profile and the deployment record of `--network <id>` (default: the beta network; test networks only, except the read-only `activity` report, which covers both networks of `networks/index.json` by default); their identities are `<id>:PLAYERn` entries of a local env file outside the repository (`bots/src/config.ts`).
- **Desktop**: its link allow-list must cover every profile's explorer and faucets (`desktop/adapter/index.test.ts` checks it).
- **Shared settings** (`networks/shared/`, not a profile): `chat.json` holds the lobby chat's public Nostr relays and its channels, one for test and one for real money (`docs/CLIENT.md` §4.3); `readChat` validates it and `betaConfig` puts it into `config.json` (not for a local chain, so a dev build never writes into the players' channel).

Requirements on the chain: §12.
