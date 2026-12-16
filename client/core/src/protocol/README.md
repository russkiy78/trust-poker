# Client protocol library (`client/core/src/protocol/`)

Framework-free TypeScript implementation of the client side of `docs/PROTOCOL.md`: the
BLS12-381 G1 group, decks and the deck chain, key derivation, proof contexts, the Σ-protocols and
the Bayer–Groth shuffle argument, shares, the key escrow of resilient hands (escrows, complaints,
recovery shares), and a new deck after a community failure (hole re-encryption, the exclusion's
blinds and openings). No React, no network access. Unit-tested with
vitest in Node (`npm test`, real proofs); the same code runs in the browser (the heavy parts in
the prover worker, `src/prover`).

| Module | Contents | Spec |
|---|---|---|
| `bls/group.ts` | G1 on `@noble/curves` 2.5.0 (`bls12_381`): `mul`/`mulG` (constant-time ladder for secret scalars), Pippenger `msm` (public scalars), EIP-2537 128-byte encoding, the ABI form `{ xHi, xLo, yHi, yLo }` with the §2.7 checks, RFC 9380 `hashToG1` | §1, §2.6, §2.7 |
| `bls/transcript.ts` | Fiat–Shamir transcript: tags, `absorb`, `Ch(st, k)` (512 bits mod r) | §2.1 |
| `bls/sigma.ts` | Schnorr key proof, batched Chaum–Pedersen share proof (≤ 127 points, no λ), escrow complaint proof and the escrow pad, hole re-encryption proof, blinding proof, PET opening — provers and reference verifiers | §2.2, §2.3, §2.5, §2.8, §2.9, §6.13, §9.3 |
| `bls/bgshuffle.ts` | Bayer–Groth shuffle (m = 1, n = 52): commitment key, deck-independent part, prover, reference verifier, DeckHash | §2.4, §2.6 |
| `bls/fixtures.ts` | deterministic test vectors of the share, re-encryption and blinding proofs for the Solidity verifiers (`contracts/test/fixtures/sigma/v3/`) | §2.3, §2.5, §2.8 |
| `constants.ts` | `R`, `G`, `O`, `D0`, deck sizes, `MAX_BATCH` | §1 |
| `crypto.ts` | `Crypto` (group operations for injection), `toChainPoint` / `fromChainPoint`, `pointKey` | §1, §2.7 |
| `random.ts` | CSPRNG (`crypto.getRandomValues`), uniform `below`, scalars in `[1, r−1]`, Fisher-Yates | §11 |
| `deck.ts` | `deck_0`, `DeckHash`, `Point[104]` encoding | §1, §6.2 |
| `cards.ts` | card id ↔ point ↔ text (`A♠`, `10♦`), deck layout (hole, flop, turn and river indices), card masks | §1, §6.3 |
| `keys.ts` | master secret (EIP-712 `MasterKey`), seat / hand / prepared / session keys (HKDF-SHA256), fingerprint (with the seat keys), the client-only invite key | §4.2, §6.10, §11 |
| `masterBackup.ts` | the random `S` for a signer whose signatures differ (`masterSecretOrRandom`) and its backup file: PBKDF2-SHA256 + AES-256-GCM, bound to chain, core and owner | §11 |
| `ctx.ts` | proof context `ctx` (bytes32) | §1, ARCH §5.2 |
| `keyproof.ts` | key proofs in the chain's struct form | §2.2 |
| `shares.ts` | decryption shares, own-card recovery, share batches (≤ 26 cards) | §2.3, §6.4 |
| `escrow.ts` | the key escrow: sharing points and recipient slots, Lagrange coefficients, `buildKeyEscrow` (Feldman commitments, padded shares to the recipients' seat keys), `escrowHash`, `parseEscrow`, `openEscrowShare` (the recipient check), `complaintEvidence`, `recoverySecret` / `recoveryStatement` (`λ_j·s` and `P = λ_j·P_ij` for recovery shares) | §6.13, §8.11 |
| `redeal.ts` | a new deck in the chain's struct form: `reencryptHoleCards` / `checkReencryption` (the holder's two hole cards under `J'`), `exclusionTargets`, `exclusionDifferences`, `pairIndex` (candidate-major), `blindPairs` / `checkBlinds`, `openPairs` / `checkOpenings`, `MAX_EXCLUSION_PAIRS` (127) | §2.5, §2.8, §9 |
| `shuffle.ts` | a round in transferable form: `prepareShuffle` (secret, one round only), `proveShuffle`, `checkShuffle`, `deckHashOfChain` | §2.4, §6.2 |

## Primitives and cross-checks

Every encoding is byte for byte the contracts' (`contracts/src/verifiers`, `contracts/src/core`):
the client's proofs are accepted by the deployed verifiers (`contracts/test/fixtures/sigma/`,
written by `scripts/contract-fixtures.ts` and `bls/fixtures.ts`, checked by
`contracts/test/verifiers/Verifiers.t.sol` and on every deployment by `CheckDeployment`), and the e2e suite plays full hands against the
real contracts. `deck.test.ts` checks `D0` against `docs/PROTOCOL.md` §1; `keys.test.ts` checks the
contract's ctx vector (`Core.t.sol` `CtxTest`). Points from the chain are decoded with the §2.7
checks (canonical coordinates, on the curve, in G1) before any secret touches them.

## Key derivation (normative, PROTOCOL.md §11)

All keys belong to the seat **owner** (§4.5), never to the session/operator address.

### Master secret `S`

```
sig = EIP-712 signature by the owner wallet over
        MasterKey(string purpose)   purpose = "Trust Poker master key v1. Sign this only in the Trust Poker app: the signature unlocks your cards and your session keys."
      domain { name: "TrustPoker", version: "1", chainId, verifyingContract: core }  (no salt)
S   = keccak256(sig)
```

* `sig` is hashed as the 65 raw bytes `r ‖ s ‖ v` with `v ∈ {27, 28}`. `normalizeSignature`
  first maps `v ∈ {0, 1}` to `{27, 28}` and expands a 64-byte EIP-2098 compact signature
  (`r ‖ yParity·2²⁵⁵ + s`); anything else is rejected.
* The client signs twice and compares (`deriveMasterSecret`); a mismatch throws
  `NonDeterministicSignerError`. `masterSecretOrRandom` implements the §11 fallback: a random `S`
  that the caller must store and back up (`masterBackup.ts`: PBKDF2-SHA256 + AES-256-GCM, bound to
  chain, core and owner by the additional data).
* The test UI signs with the embedded anvil dev key of the tab's identity
  (`docs/TEST_UI.md` §3). In mock mode (no deployment) `core = 0x0…0`.
* `S` depends on `chainId` and `core`: a redeployment yields new keys.

### Derived keys

```
info    = abi.encode(uint256 chainId, address core, uint256 tableId, uint64 handId,
                     uint8 seat, address owner, uint32 counter)          # 7 × 32 = 224 bytes
okm     = HKDF-SHA256(IKM = S, salt = UTF-8(salt), info, L = 64)          # RFC 5869
key     = OS2IP(okm) mod order                                            # big-endian
          if key == 0: counter += 1 and repeat (counter starts at 0, only for this retry)
```

| Key | salt | tableId | handId slot | seat | order |
|---|---|---|---|---|---|
| Seat key `sk_enc` (§4.2) | `TrustPoker/v2/seat` | table | `0` | seat index | `r` |
| Hand key `sk` | `TrustPoker/v2/hand` | table | hand id | seat index | `r` |
| Prepared hand key (§6.10) | `TrustPoker/v2/prepared/` ‖ `F` (0x-hex, lower case) | table | the prepared hand | seat index | `r` |
| Session key number `k` (secp256k1) | `TrustPoker/v1/session` | `0` | `k` | `0` | secp256k1 `n` |

`seat` is the seat index 0..8, not the roster index. A replacement session key (for
`setOperator`) uses the next key number: `deriveSessionKey(S, p, k + 1n)`.

Golden vectors (`keys.test.ts`, anvil account 0 `0xf39F…2266`, chain 31337,
core `0x5FbDB2315678afecb367f032d93F642f64180aa3`, table 1, hand 1, seat 0), checked
independently with `cast wallet sign --data`, `cast keccak`, `cast abi-encode` and a
Python stdlib HMAC-SHA256 HKDF:

| Value | |
|---|---|
| EIP-712 digest | `0xcca92aa219c91b2eae3794e0d5113276004a84678ecafc8f2a897373a76c70ba` |
| `S` | `0x4244236a4c818e12f4653dc70ff6a9e91d9323feafbd996e4066562cce8ae37b` |
| hand key (v2 salt, mod r) | `17273873934568206493233370151792006344531061919038369988716573834787415304516` |
| seat key (v2 salt, mod r) | `26433184383913910866599978377585016375863360108566932205651115287478541867736` |
| session key k = 0 | `0x5936ac47bee2f7172f50c1598c36d98e1a2207802d43eeabd9d0ee3d396d5adb` (address `0x47B388e95c8859D608a4aB796Eb0cFcA686f8b02`) |
| session key k = 1 | `0xf0b8905007db91437e9deef613abf001a7aae9e0fc66476aac2c5627bac9f1c1` |

## Proof context

```
ctx = keccak256(abi.encode(bytes32 DOMAIN, uint256 chainId, address core, uint256 tableId,
                           uint64 handId, uint8 seat, address owner))          # bytes32
DOMAIN = keccak256("TrustPoker.v2.seat" | "TrustPoker.v2.hand" | "TrustPoker.v2.escrow" | "TrustPoker.v2.shuffle")
```

The seat domain covers the seat key's proof at `join` (`handId = 0`); the hand domain the key
proofs of hand and prepared keys of strict hands; the escrow domain those of resilient hands and
their escrow pads; the shuffle domain names the shuffling seat and its owner (the rounds of a new
deck too). Every field is one 32-byte word, so
the integer widths do not matter; this matches `contracts/src/core/Ctx.sol` (`keys.test.ts`
checks the contract's vector). Note the different separators: HKDF salts use `/`
(`TrustPoker/v2/hand`), ctx domains use `.` (`TrustPoker.v2.hand`).

## Encodings

* **Point**: the 128-byte EIP-2537 form (x ‖ y, 64-byte big-endian coordinates, identity = all
  zero), as the ABI struct `Point { xHi, xLo, yHi, yLo }`.
* **On-chain deck** (`Point[104]`, events and calldata): card i as `c1` at `2i`, `c2` at `2i + 1`;
  `DeckHash = keccak256(abi.encode(Point[104]))`, the 13,312 bytes of the 104 encodings.
* **Key proof** `{ R: Point, z }`; **key escrow** `{ A: Point[n − 2], ct: uint256[n − 1] }` (`ct` in
  recipient slot order: the roster indices other than the dealer's), empty in a strict hand;
  **complaint proof** `{ T0, T1, z }` with `K`; **share batch** `{ cards: uint8[], d: Point[], proof: { T0, T1, z } }`;
  **shuffle proof** 8 points and 158 scalars, 6,080 bytes.
* **Hole re-encryption** (`submitReencrypt`, PROTOCOL §9.2 step 1): `holeH1`, `holeH2` (`Point[2]` each, deck
  indices i and i + n) and `ReencProof { T0, T1[2], T2[2], z, zr[2] }`; **blinds** (`submitBlinds`): `b1`, `b2`
  (`Point[]`, candidate-major) and `BlindProof { U1[], U2[], z[] }`; **openings**
  (`submitOpenings`): `e` (`Point[]`) and a share proof `{ T0, T1, z }` for `P = pk`.
* Transcript tags: `TrustPoker/v2/key`, `TrustPoker/v3/shares`, `TrustPoker/v2/shuffle`,
  `TrustPoker/v3/reencrypt`, `TrustPoker/v3/blind`, `TrustPoker/v2/complaint`; the escrow pad's
  `TrustPoker/v2/escrow-pad`.

## Secrets

Permutations, re-encryption randomness, proof nonces, escrow polynomials and the exclusion's
blinding factors come from `crypto.getRandomValues` and are never stored (§11); a prepared shuffle round serves one round
only. Seat and hand keys are re-derived from `S` on demand; a reload restores hole cards from the chain
(`card()` + `sk`) and received escrow shares from the `KeySubmitted` events (+ `sk_enc`).
