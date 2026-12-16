# Trust Poker — Protocol Specification v2.5

Status: version 2.5, implemented by the contracts in `contracts/src/`. Changes between versions: §16.
Scope: contracts and proofs. Clients are covered only where interoperability depends on them (proof formats, key derivation, escrow encryption).
Problem: mental poker, a fair deal without a trusted dealer (Shamir, Rivest, Adleman, *Mental Poker*, 1981; `docs/references/`).
Threat model: `docs/THREAT_MODEL.md`.

"Must" / "must not" are binding.

---

## 1. Notation and primitives

| Symbol | Meaning |
|---|---|
| Group | `G1` of BLS12-381, the prime-order group of the EIP-2537 precompiles |
| `p` | BLS12-381 base field modulus (381 bits) |
| `r` | Order of `G1`, `0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001` (255 bits) |
| `G` | The standard generator of `G1` (EIP-2537 test vectors, RFC 9380 §8.8) |
| `O` | Identity (point at infinity) |
| `n` | Players in the hand, `2 ≤ n ≤ maxSeats` |
| `roster` | Seats in the hand in ascending seat order; `roster[i]`, `i = 0..n-1` |
| `x_i` | Sharing point of `roster[i]` in a key escrow (§6.13): `x_i = i + 1` |
| `sk_i`, `pk_i` | Hand key: `pk_i = sk_i·G`, `0 < sk_i < r` |
| `bk_i`, `bpk_i` | Board key of a resilient hand (§6.1): `bpk_i = bk_i·G`, `0 < bk_i < r`. It is escrowed (§6.13) and, after `DealHole`, alone locks the community cards of the hand's first deck (§6.4); it opens no hole card |
| `q_i`, `Q_i` | Full key: `q_i = sk_i + bk_i`, `Q_i = pk_i + bpk_i` in a resilient hand; `q_i = sk_i`, `Q_i = pk_i` in a strict hand |
| `sk_enc`, `encPk` | Seat key of a seat (§4.2): `encPk = sk_enc·G`; it receives escrow shares (§6.13) |
| `J` | Joint key of a deck: `J = Σ Q_i` over the deck's **holders** — every participant for the hand's first deck, the participants that have not failed in the hand for a new deck (§9.1) |
| `handId` | Table hand counter; incremented on every `startHand`, including cancelled hands |

**Points.** Encoded as in EIP-2537: `x ‖ y`, each coordinate a 64-byte big-endian integer below `p` (its top 16 bytes are zero); `O` is 128 zero bytes. In the ABI a point is `Point { uint256 xHi; uint256 xLo; uint256 yHi; uint256 yLo }` (`x = xHi·2^256 + xLo`), whose ABI encoding is exactly these 128 bytes. A point is **valid** if its encoding is canonical, it lies on the curve and it lies in `G1`; `O` is valid unless a rule excludes it (§2.7). Scalars are 32-byte big-endian integers; every scalar of a proof must be `< r`.

**Cards.** Card `k ∈ 1..52` is the point `M_k = k·G`. Index `k-1`: suit `(k-1) / 13` (clubs, diamonds, hearts, spades), rank `(k-1) % 13 + 2`.

**Encryption.** ElGamal: `(c1, c2) = (ρ·G, M + ρ·J)`.

**Decryption share** of player `i` for ciphertext `(c1, c2)`: `d_i = q_i·c1`. Plaintext: `M = c2 − Σ_i d_i`. In a resilient hand the share of a community card of the first deck is delivered in two parts, `sk_i·c1` in `DealHole` and `bk_i·c1` at the card's street (§6.4, §6.6).

**Deck.** A deck is 52 ciphertexts, encoded as `Point[104]`: card `i` (`i = 0..51`) has `c1` at position `2i` and `c2` at `2i+1`. `DeckHash(deck) = keccak256(abi.encode(deck))`, the hash of its 13,312 bytes.

**Initial deck.** `deck_0[k-1] = (O, M_k)`. Protocol constant:

`D0 = DeckHash(deck_0) = 0xc5880d132b9ae2bcd415380c6da43ba4140b60085ea57c6e6506273975e3a4c4`

Tests in `contracts/test/` and `client/core` reproduce it.

**Table identity.** All tables live in one core contract and are identified by `tableId`; a table reference is the pair (core address, `tableId`).

**EIP-712 domain** of every typed signature (invites, grants, operator consents, master key): `name = "TrustPoker"`, `version = "1"`, `chainId`, `verifyingContract` = core address; no salt.

**Proof context:** `ctx = keccak256(abi.encode(DOMAIN, chainId, core address, tableId, handId, seat index, seat owner address))`, 32 bytes. `DOMAIN` separates proof purposes (`seat`, `hand`, `escrow`, `shuffle`); exact encoding in `docs/ARCHITECTURE.md` §5.2.

---

## 2. Proofs

Every proof is a non-interactive Σ-protocol in `G1` (Fiat–Shamir). There is no trusted setup and no proving key (§12). A proof is valid only as specified here; any deviation (a scalar `≥ r`, a challenge equal to 0, an invalid point) makes it invalid.

### 2.1 Transcript and batch check

`tag(s) = keccak256(s)` for an ASCII string `s`. A transcript starts with `st = keccak256(tag ‖ statement)` (the statement's encoding is given with each proof: points 128 bytes, scalars and `ctx` 32 bytes, `uint8` one byte), absorbs a prover message `msg` as `st = keccak256(st ‖ msg)`, and draws challenge number `k` (`0 ≤ k < 128`) as

`Ch(st, k) = (keccak256(st ‖ uint8(2k)) ‖ keccak256(st ‖ uint8(2k+1))) mod r`,

the 64 bytes read as one big-endian integer (statistically uniform in `Z_r`). The whole statement — every public input and the context — is hashed before the first prover message ("strong" Fiat–Shamir, Bernhard–Pereira–Warinschi, ASIACRYPT 2012). Every challenge must be non-zero; a prover that draws 0 starts over with fresh randomness.

**Batch check.** A proof with several group equations `E_1 = O, …, E_q = O` is accepted iff `Σ_k β^(k−1)·E_k = O`, where `β` is the last challenge, drawn after the whole proof is absorbed. The verifier computes this as one multi-scalar multiplication (EIP-2537 `G1MSM`) over every point of the statement and of the proof; if any equation fails, the sum vanishes with probability at most `q/r`. The same call validates every point (§2.7), which this argument needs: it holds only in a group of prime order.

### 2.2 Knowledge of a key (Schnorr)

Statement `(ctx, P)`; witness `w` with `P = w·G`. Proof `(R, z)`.
- `st = keccak256(tag("TrustPoker/v2/key") ‖ ctx ‖ P)`; absorb `R`; `c = Ch(st, 0)`.
- Prover: `t` uniform in `[1, r)`, `R = t·G`, `z = t + c·w mod r`.
- Verifier: `z < r`, `c ≠ 0`, `z·G − R − c·P = O`.

Used for seat keys (`seat` domain, `handId = 0`, §4.2), hand keys (`hand` domain, §6.1, §6.10) and board keys (`escrow` domain; the escrow's commitments are validated in the same multi-scalar multiplication, §6.13).

### 2.3 Decryption shares (batched Chaum–Pedersen)

Statement: a point `P` and `1 ≤ m ≤ 127` pairs `(c1_k, d_k)` (challenge numbers stop at 127, §2.1); witness `w` with `w·G = P` and `d_k = w·c1_k` for every `k`. Decryption shares: `P = Q_i`, `w = q_i`, `c1_k` the first component of a card; for a first-deck community card of a resilient hand `P = pk_i`, `w = sk_i` for the part delivered in `DealHole` (§6.4) and `P = bpk_i`, `w = bk_i` for the share of its street (§6.6). Recovery shares (§8.11): `P = λ_j·P_ij`, `w = λ_j·s_ij`. The same proof opens blinded differences (§9.3, `c1_k = S1` of a pair). Proof `(T0, T1, z)`.
- `st = keccak256(tag("TrustPoker/v3/shares") ‖ P ‖ c1_1 ‖ d_1 ‖ … ‖ c1_m ‖ d_m)`; weights `ρ_k = Ch(st, k)` (`k = 1..m`); `C = Σ ρ_k·c1_k`, `D = Σ ρ_k·d_k`.
- Prover: `t` uniform in `[1, r)`, `T0 = t·G`, `T1 = t·C`; absorb `T0 ‖ T1`; `c = Ch(st, 0)`; `z = t + c·w mod r`. Then absorb `z`; `β = Ch(st, 0)`.
- Verifier: `z < r`; `c, β, ρ_k ≠ 0`; `(z·G − T0 − c·P) + β·(Σ_k (z·ρ_k)·c1_k − T1 − Σ_k (c·ρ_k)·d_k) = O`.

The random combination makes one equation cover every card: if some `d_k ≠ w·c1_k`, then `D ≠ w·C` except with probability `1/r` over the weights. Shares carry no `ctx`: `P` and every `c1` come from the contract's state (§2.7; for recovery shares the contract computes `P` from the stored key and the escrow whose hash it stored), so a valid proof is about exactly the obliged seat's key and cards.

### 2.4 Shuffle (Bayer–Groth)

Statement `(ctx, J, X, Y)`: the input deck `X` and the output deck `Y`. Witness: a permutation `π` of `1..52` and scalars `ρ_1..ρ_52` with `Y_l = X_π(l) + (ρ_l·G, ρ_l·J)` for every `l` (card positions numbered from 1 here). The argument is Bayer–Groth (EUROCRYPT 2012; S. Bayer, PhD thesis, UCL 2013, §5.3.3 and §8.2–8.3, `docs/references/`) with the partition `N = m·n = 1·52`. Commitments: `com(a_1..a_k; t) = t·h + Σ_l a_l·g_l` (`k ≤ 52`) with the key of §2.6. `E(M; τ) = (τ·G, M + τ·J)`. All scalars mod `r`; vectors have entries `l = 1..52`.

Prover:
1. `a_l = π(l)`, `c_A = com(a; r_A)`. `st = keccak256(tag("TrustPoker/v3/shuffle") ‖ ctx ‖ J ‖ DeckHash(X) ‖ DeckHash(Y))`; absorb `c_A`; `x = Ch(st, 0)`.
2. `b_l = x^π(l)`, `c_B = com(b; r_B)`; absorb `c_B`; `y = Ch(st, 0)`, `z = Ch(st, 1)`.
3. Product argument. `f_l = y·a_l + b_l − z`, committed by `c_F = y·c_A + c_B − z·Σ_l g_l` with randomness `t_F = y·r_A + r_B`; `T = Π_{i=1..52} (y·i + x^i − z)` (= `Π_l f_l`). Single value product argument (thesis §5.3.3): `u_1 = f_1`, `u_l = u_(l−1)·f_l`; uniform `d` (vector), `r_d`, `δ_2..δ_51`, `s_1`, `s_x`; `δ_1 = d_1`, `δ_52 = 0`; `c_d = com(d; r_d)`, `c_δ = com(−δ_1·d_2, …, −δ_51·d_52; s_1)`, `c_Δ = com(δ_2 − f_2·δ_1 − u_1·d_2, …, δ_52 − f_52·δ_51 − u_51·d_52; s_x)`.
   Multi-exponentiation argument (thesis §8.3, `m = 1`) for `Σ_i x^i·X_i = E(O; ρ*) + Σ_l b_l·Y_l`, `ρ* = −Σ_l ρ_l·b_l`: uniform `a⁰` (vector), `r_0`, `τ_0`; `c_A0 = com(a⁰; r_0)`, `E_0 = E(O; τ_0) + Σ_l a⁰_l·Y_l`. The thesis's blinding value `b_0` and its commitment are left out: with `m = 1` the response opens them in full (`b = b_0`), so `b_0 = 0` loses nothing, and `τ_0` and `a⁰` alone hide `E_0`.
   Absorb `c_d ‖ c_δ ‖ c_Δ ‖ c_A0 ‖ E_0.c1 ‖ E_0.c2`; `e = Ch(st, 0)`.
4. Responses: `ã = e·f + d`, `b̃ = e·u + δ`, `r̃ = e·t_F + r_d`, `s̃ = e·s_x + s_1`; `â = a⁰ + e·b`, `r̂ = r_0 + e·r_B`, `τ̂ = τ_0 + e·ρ*`. The proof carries `b̃_2..b̃_51` only (the verifier knows `b̃_1 = ã_1` and `b̃_52 = e·T`). Then absorb the 158 scalars of the proof in the order of its encoding (below), 32 bytes each; `β = Ch(st, 0)`.

Proof encoding (6,080 bytes): points `c_A, c_B, c_d, c_δ, c_Δ, c_A0, E_0.c1, E_0.c2`, then scalars `ã_1..ã_52, b̃_2..b̃_51, r̃, s̃, â_1..â_52, r̂, τ̂`.

Verifier: every scalar `< r`, every challenge non-zero, and with `v_l = e·b̃_(l+1) − b̃_l·ã_(l+1)` (`l = 1..51`) the five equations, batched with `β` (§2.1):
1. `e·c_F + c_d − com(ã; r̃) = O`
2. `e·c_Δ + c_δ − com(v_1..v_51; s̃) = O`
3. `c_A0 + e·c_B − com(â; r̂) = O`
4. `E_0.c1 + e·Σ_i x^i·X_i.c1 − τ̂·G − Σ_l â_l·Y_l.c1 = O`
5. `E_0.c2 + e·Σ_i x^i·X_i.c2 − τ̂·J − Σ_l â_l·Y_l.c2 = O`

One `G1MSM` over `g_1..g_52, h, G, J`, the 8 proof points and the 208 deck points (271 points).

**Privacy.** `π`, every `ρ_l` and every random value of the argument must be drawn fresh and uniformly in every round, also when a round is retried; the argument is honest-verifier zero-knowledge, and one honest shuffler keeps the deck order secret (`docs/THREAT_MODEL.md`). Nothing of a round can be computed before its input deck except the deck-independent values (`π`, `ρ`, the masks `(ρ_l·G, ρ_l·J)`, `c_A`, `c_d`, `c_δ`, `c_A0`); a client may compute those ahead of the turn (CLIENT).

### 2.5 Hole re-encryption

A player re-encrypts its two hole cards under a new deck's key `J'` (§9.2) and proves that the new ciphertexts hold the same cards, without revealing them.

Statement: the seat's full key `Q` (§1), the new deck's key `J'`, and for its hole cards `k = 1, 2` the points `c1_k` and `R_k = c2_k − acc_k` (the card's ciphertext and the sum of the other participants' shares from `DealHole`, §6.4; all from the contract's state) and the new ciphertext `(H1_k, H2_k)`. Witness `q`, `ρ_1`, `ρ_2` with `Q = q·G`, `H1_k = ρ_k·G` and `H2_k = R_k − q·c1_k + ρ_k·J'`: so `(H1_k, H2_k) = (ρ_k·G, M_k + ρ_k·J')` encrypts the card `M_k = R_k − q·c1_k`. Proof `(T0, T1_1, T2_1, T1_2, T2_2, z, z_1, z_2)`.
- `st = keccak256(tag("TrustPoker/v3/reencrypt") ‖ Q ‖ J' ‖ c1_1 ‖ R_1 ‖ H1_1 ‖ H2_1 ‖ c1_2 ‖ R_2 ‖ H1_2 ‖ H2_2)`.
- Prover: `t`, `t_1`, `t_2` uniform in `[1, r)`; `T0 = t·G`, `T1_k = t_k·G`, `T2_k = t_k·J' − t·c1_k`; absorb `T0 ‖ T1_1 ‖ T2_1 ‖ T1_2 ‖ T2_2`; `c = Ch(st, 0)`; `z = t + c·q`, `z_k = t_k + c·ρ_k` (mod `r`); absorb `z ‖ z_1 ‖ z_2`; `β = Ch(st, 0)`.
- Verifier: every scalar `< r`, `c, β ≠ 0`, and the five equations batched with `β` (§2.1):
  1. `z·G − T0 − c·Q = O`
  2. `z_1·G − T1_1 − c·H1_1 = O`
  3. `z_1·J' − z·c1_1 − T2_1 − c·H2_1 + c·R_1 = O`
  4. `z_2·G − T1_2 − c·H1_2 = O`
  5. `z_2·J' − z·c1_2 − T2_2 − c·H2_2 + c·R_2 = O`

No `ctx`: every point but the new ciphertexts comes from the contract's state, the transcript binds the new ciphertexts, and only the seat's operator can submit for the seat. `ρ_1`, `ρ_2` must be uniform in `[1, r)` and fresh.

### 2.6 Commitment key (transparent)

`g_i = hash_to_curve("g" ‖ uint16be(i))` for `i = 1..52` and `h = hash_to_curve("h")` (ASCII messages), with RFC 9380 hash-to-curve, suite `BLS12381G1_XMD:SHA-256_SSWU_RO_`, DST `TRUSTPOKER-V1-BG-CK-BLS12381G1_XMD:SHA-256_SSWU_RO_`. Anyone can recompute them; nobody knows a discrete-log relation among them (hash-to-curve modelled as a random oracle). The shuffle verifier derives them in its constructor with the same algorithm and keeps them as immutable data; tests recompute them with the RFC's algorithm (client library) and on the EVM (SHA-256 and `MODEXP` precompiles for `expand_message_xmd` and the reduction, `BLS12_MAP_FP_TO_G1` for SSWU, the isogeny and cofactor clearing, `BLS12_G1ADD`), and check the library against the RFC 9380 test vectors.

### 2.7 What the contract accepts

- Every point the contract takes from calldata is valid (§1) before it is stored or added: it enters a `G1MSM` call, which rejects a non-canonical encoding, a point off the curve and a point outside `G1` — also with scalar 0. `BLS12_G1ADD` performs no subgroup check and is applied only to points already validated.
- A call to `G1MSM` or `G1ADD` counts only if it succeeds and returns the 128 bytes of a point. Any other answer fails the check: a proof is rejected, an addition reverts. So where a precompile is missing no proof verifies.
- Points the contract takes from its own state were valid when stored; sums of valid points are valid.
- `pk`, `bpk`, `encPk` and `J` must not be `O` (§6.1, §4.2).
- Every scalar of a proof, and every `ct` of an escrow (§6.13), is `< r`.

### 2.8 Blinded differences

Used to test, without decrypting, whether two ciphertexts of a new deck hold the same card (§9.3). For each pair of ciphertexts the contract computes their difference `Δ = (Δ1, Δ2)` (from its state); every holder multiplies it by a secret scalar and proves it. This is the distributed plaintext equality test of Jakobsson and Juels (*Mix and Match*, ASIACRYPT 2000; `docs/references/`): the blinded difference opens to `O` exactly when the two plaintexts are equal.

Statement: `1 ≤ q ≤ 127` differences `(Δ1_j, Δ2_j)` and the submitted `(B1_j, B2_j)`; witness scalars `a_j` with `B1_j = a_j·Δ1_j` and `B2_j = a_j·Δ2_j`. Proof `(U1_1, U2_1, …, U1_q, U2_q, z_1, …, z_q)`.
- `st = keccak256(tag("TrustPoker/v3/blind") ‖ Δ1_1 ‖ Δ2_1 ‖ B1_1 ‖ B2_1 ‖ … ‖ Δ1_q ‖ Δ2_q ‖ B1_q ‖ B2_q)`.
- Prover: `u_j` uniform in `[1, r)`; `U1_j = u_j·Δ1_j`, `U2_j = u_j·Δ2_j`; absorb `U1_1 ‖ U2_1 ‖ … ‖ U1_q ‖ U2_q`; `c = Ch(st, 0)`; `z_j = u_j + c·a_j mod r`; absorb `z_1 ‖ … ‖ z_q`; `β = Ch(st, 0)`.
- Verifier: every `z_j < r`, `c, β ≠ 0`, and the `2q` equations `z_j·Δ1_j − U1_j − c·B1_j = O` (number `2j − 1`) and `z_j·Δ2_j − U2_j − c·B2_j = O` (number `2j`), batched with `β` (§2.1). One `G1MSM` over `6q` points.

`a_j` must be uniform in `[1, r)` and fresh for every pair and every pass: a scalar shared by two pairs would let anyone compare their hidden differences.

### 2.9 Escrow complaint (Chaum–Pedersen)

Statement `(E, B, K)`; witness `w` with `E = w·G` and `K = w·B` (`E` is the complaining recipient's seat key, `B` the dealer's board key `bpk_i` from the contract's state, §6.13). Proof `(T0, T1, z)`.
- `st = keccak256(tag("TrustPoker/v2/complaint") ‖ E ‖ B ‖ K)`; prover: `t` uniform in `[1, r)`, `T0 = t·G`, `T1 = t·B`; absorb `T0 ‖ T1`; `c = Ch(st, 0)`; `z = t + c·w mod r`; absorb `z`; `β = Ch(st, 0)`.
- Verifier: `z < r`, `c, β ≠ 0`, `(z·G − T0 − c·E) + β·(z·B − T1 − c·K) = O`.

---

## 3. Contracts

| Contract | Purpose |
|---|---|
| `TrustPoker` (core) | Hosts all tables by `tableId`: creation, seats, hand state machine, obligations, settlement. Logic split into linked libraries; all dependencies are constructor immutables |
| Verifiers | `SigmaVerifier` (key, share, re-encryption, blinding and complaint proofs, §2.2, §2.3, §2.5, §2.8, §2.9) and `ShuffleVerifier` (§2.4; derives the commitment key of §2.6 in its constructor). Stateless, immutable, no setup |
| `CardTable` | Pure `M_k → k` lookup: a search among the 52 card points with an exact comparison of the encoded point, generated code; no setter |
| `IBank` | Custody bound to one core: `lock(player, amount)`, `release(player, amount)`, `burn(amount)` (core only), `withdraw` (player). `burn` removes chips from custody for good and credits no address: frozen amounts a new deck made lost (§8.12, §10.4). `release` and `burn` must never revert for amounts in custody: the core calls them inside settlement and timeouts |
| `PlayChipsBank` | `IBank` for free play: chips with no value, free `claim()` |
| `TokenBank` | `IBank` holding the network's ERC-20 dollar token (§3.1); the token is a constructor immutable |

The core has exactly one bank, a constructor immutable shared by all its tables. Amounts in the core are chips; only the bank defines what a chip is worth.

Forbidden: proxies, `delegatecall` to mutable addresses, `selfdestruct`, admin roles, functions authorizing external addresses to change chips, and any receiver of chips other than the players: no treasury, no fee, no rake. A chip in custody leaves it only to the owner of the seat that holds it (`release`) or by a burn (§10.4).

### 3.1 `TokenBank`

The network's dollar token (USDC, USDT0 or a stablecoin like them, named by the network profile, `docs/ARCHITECTURE.md` §13) is an ERC-20 fixed at deployment: a constructor immutable of the bank, next to the core.

- One chip is 0.01 of the token: `UNIT = 10^(decimals − 2)` token units, from the token's `decimals()` at deployment (USDC and USDT0 have 6 decimals, so `UNIT = 10^4`). A token with fewer than 2 or more than 36 decimals, or an address without code, is rejected at deployment.
- `deposit(amount)` pulls `amount · UNIT` tokens the caller approved and credits `amount` chips to the caller's free balance. `amount = 0` is rejected; without enough allowance or balance the call reverts.
- `depositWithPermit(amount, deadline, v, r, s)` does the same after an EIP-2612 `permit` of exactly `amount · UNIT` tokens from the caller to the bank. A failing `permit` is ignored (someone may have submitted the same signature first): the pull then needs an allowance as for `deposit`.
- A deposit is credited only if the bank's token balance grew by exactly `amount · UNIT`; a token that delivers less (a fee on transfer) is rejected.
- `withdraw(to, amount)` debits `amount` chips from the caller's free balance and transfers `amount · UNIT` tokens to `to`, an address the caller chooses (`to ≠ 0`). If the transfer fails (for example a recipient the token's issuer blocks), the whole call reverts and nothing changes; the player may try another address.
- `lock` and `release` move chips between free balances and custody, and `burn` removes chips from custody; none of them transfers tokens, so they cannot fail on a transfer.
- `burn` (§10.4) debits custody and `totalChips` and credits nobody; the tokens of burned chips stay in the bank for good, backing no chip. `totalBurned` counts them for anyone to check.
- No other function moves tokens. The bank accepts no native currency.
- `deposit`, `depositWithPermit` and `withdraw` cannot be re-entered while one of them runs (a token with transfer hooks).
- Backing: the bank's token balance is at least `UNIT · (Σ free + custody)` at all times — exactly `UNIT · (Σ free + custody + totalBurned)` plus any tokens sent to it without a deposit — unless the token's issuer takes tokens from it (outside the protocol, `docs/THREAT_MODEL.md`).
- Tokens sent to the bank by a plain `transfer` instead of a deposit are credited to nobody: no chip is created for them, no function moves them, and they stay in the bank for good.
- No chip in the bank is ever left without an owner who can withdraw it. A chip leaves the bank only by its owner's `withdraw` or by a burn, and no address but a player is ever credited.

---

## 4. Table

### 4.1 Parameters (set at creation, immutable)

| Parameter | Constraint / default |
|---|---|
| `maxSeats` | 2..9 |
| `smallBlind`, `bigBlind` (`BB`) | `0 < SB ≤ BB` |
| `minBuyIn`, `maxBuyIn` | `BB ≤ min ≤ max` |
| `bond` | Default `10·BB`. At a table with dynamic penalties at least `⌈maxBuyIn / 4⌉`, and the default is the larger of the two (§8.12) |
| `mode` | `Resilient` (the default) or `Strict`: whether a hand of three or more players escrows its keys, so that one failed seat's shares can be recovered (§6.13, §8.10). A hand of two players is always strict |
| `host` | The creator, recorded for every table: the owner of the grant `createTable` was sent with, else its caller (§4.3) |
| `inviteSigner` | Zero for a public table |
| Timeouts | See §4.4 |
| Penalties | Defaults `P_pre = 1·BB`, `P_deal = 2·BB`, `P_mid = 5·BB`; `BB ≤ P_pre ≤ P_deal ≤ P_mid ≤ bond` |
| `dynamicPenalty` | Off (0, the default), or 50, 75 or 100: the percentage `α` of the pot a contender answers for when it fails at a community card (§6.11, §8.12). Only at a `Resilient` table |
| `strikeLimit`, `strikeDecayHands` | Defaults 3; 20 |
| `maxSitOutTime` | Default 15 minutes |
| `name` | At most 20 UTF-8 characters and at most 80 bytes; may be empty. No other rule. Shown by clients; the game never reads it |
| `maxMediumBots`, `maxStrongBots` | Declared bots of each kind allowed at the table (§4.2, `join`); `maxMediumBots + maxStrongBots ≤ maxSeats − 1`. Zero means none (no default) |
| `chat` | Whether the table chat contract accepts messages (`docs/CLIENT.md` §4.4); the game never reads it |

A zero `bond`, timeout, penalty, `strikeLimit`, `strikeDecayHands` or `maxSitOutTime` at creation selects the default, and so does the zero `mode` (`Resilient`); the table stores the resolved values. Other values must satisfy: timeouts within the ranges of §4.4; `BB ≤ P_pre ≤ P_deal ≤ P_mid ≤ bond` (checked after defaults are resolved), so every offender loses at least `P_pre` (§13 inv. 4) and a full bond covers any one penalty (a seat starts a hand only with a full bond and is penalized at most once per hand); `maxBuyIn ≤ 2^96 − 1` and `bond ≤ 2^96 − 1`; `dynamicPenalty` is 0, 50, 75 or 100, and not 0 only with `mode = Resilient` (after the default is resolved); with a `dynamicPenalty` that is not 0, `bond ≥ ⌈maxBuyIn / 4⌉` (a zero `bond` resolves to the larger of `10·BB` and that). A zero `dynamicPenalty` turns dynamic penalties off; it has no other default.

A character of `name` is a byte that is not a UTF-8 continuation byte (`b & 0xC0 ≠ 0x80`); the byte limit bounds text that is not valid UTF-8. The core does not check the encoding.

**Creation:** `createTable(params, grant, grantSig)`. Direct mode (`grant.session = 0` and `grantSig` empty): `host` is the caller. Grant mode: the caller must be `grant.session`, `grant.owner ≠ 0`, `grant.tableId` is 0 or the new table's id, `block.timestamp ≤ expiry`, the grant is not revoked and `grantSig` is the owner's valid signature (§4.5); `host = grant.owner`. Nothing is locked and the grant's budget is not charged. In both modes `hostOperator` is the caller. The table records the number of the block it was created in (`createdBlock`).

A public table never changes after creation. On a private table the host may change `inviteSigner`, `maxMediumBots`, `maxStrongBots` and `chat` (§4.3); every other value is fixed.

### 4.2 Seats

Seat states: `Empty`, `Ready`, `SittingOut`.

Seat fields: `owner` and `operator` addresses (§4.5), `stack`, `bond`, `encPk` (seat key, §6.13), `botKind`, `established`, `strikes`, `handsSinceStrike`, `sitOutSince`, flags `leaveRequested`, `sitOutNext`, `postToEnter`.

A seat is **in a hand** from `startHand` until the hand returns to `Idle`, if it is in `roster`.

| Operation | Rules |
|---|---|
| `join(seat, buyIn, botKind, encPk, keyProof, inviteSig, grant, grantSig)` | Allowed in any hand state. Seat is empty; owner and operator (§4.5) hold no other seat at the table; `minBuyIn ≤ buyIn ≤ maxBuyIn`; bot limit (below); `encPk ≠ O` and `keyProof` (§2.2) is valid for `encPk` with a `seat`-domain `ctx` (`handId = 0`, the seat and its owner), on every table; for a private table the signature is valid (§4.3); grant rules (§4.5). `bank.lock(owner, buyIn + bond)`. Seat becomes `Ready`, `established = false`, with the declared `botKind` |
| `topUp(amount)` | Owner or operator. Only while the seat is not in a hand; `stack + amount ≤ maxBuyIn`; grant budget (§4.5) |
| `topUpBond()` | Owner or operator. Only while the seat is not in a hand. Restores `bond` to the table parameter |
| `sitOut()` | Owner or operator. Not in a hand: immediate. In a hand: sets `sitOutNext` |
| `sitIn()` | Owner or operator. Seat is `SittingOut`; requires `stack > 0` and full `bond`. Seat becomes `Ready`, `established = false`. The eviction clock is not reset |
| `postToEnter(on)` | Owner or operator. Sets or clears the seat's `postToEnter` flag: the seat posts both blinds to be dealt in without waiting for the big blind (§5, posting to enter). Turning it on requires `strikes = 0`. Allowed in any hand state; it matters only while the seat is not established. Cleared when the seat is dealt into a hand (posting or not) and when it moves to `SittingOut` |
| `leaveTable()` | Owner or operator. Not in a hand: immediate, `bank.release(owner, stack + bond)`, seat `Empty`. In a hand: sets `leaveRequested`, executed at hand end. Obligations of the current hand remain |
| `evict(seat)` | Anyone, if the seat has been `SittingOut` longer than `maxSitOutTime`. Acts as `leaveTable`; funds go to the owner |

**Bot declaration.** `botKind` is `None`, `Medium` or `Strong`: the joining program says whether it is a bot and of which kind. A `join` declaring `Medium` (`Strong`) is rejected when the occupied seats of the table that declared that kind already number `maxMediumBots` (`maxStrongBots`) — with a zero limit, always. `None` is never limited. The seat keeps its `botKind` until it is vacated; the core uses it for nothing else. A bot that declares `None` cannot be told apart from a person: the limits bind only programs that declare themselves.

A seat is **ready** if it is `Ready`, `stack > 0`, and `bond` is full.

`sitOut()` on a seat that already sits out changes nothing (the eviction clock keeps running). `topUpBond()` with a full bond changes nothing.

**Eviction clock** (`sitOutSince`): starts when the seat moves to `SittingOut` and is cleared only when the seat is dealt into a hand (it is in the roster at `startHand`). `sitIn` followed by `sitOut` therefore never restarts it; otherwise a seat could be held forever without playing.

All hand obligations (§6) and betting actions are fulfilled by the seat's **operator** only.

### 4.3 Private tables

- A table is private if `inviteSigner ≠ 0`.
- `join` requires an EIP-712 signature by `inviteSigner` over `Invite(uint256 tableId, address player)` in the core contract's EIP-712 domain, where `player` is the seat **owner**.
- The host's rights belong to `host` and `hostOperator` (§4.1, creation) alike, and exist only on a private table:
  - `setInviteSigner(newSigner)`, `newSigner ≠ 0`. This revokes all earlier invites.
  - `setTableRules(maxMediumBots, maxStrongBots, chat)`, with the constraints of §4.1. The limits bind later `join` calls only: seated bots stay. `chat` takes effect for the next message.
- On a public table `host` and `hostOperator` have no rights at all; the host is only shown. Neither has any other right on any table.
- Privacy restricts entry only. All actions and community cards are public.

### 4.4 Timeouts

| Obligation set | Default | Allowed range |
|---|---|---|
| `KeyGen` | 60 s | 30–300 |
| `Shuffle` (per round), `Redeal` shuffle (per round, §9.2) | 120 s | 60–600 |
| `DealHole` | 60 s | 30–300 |
| `Bet` (per action) | 45 s | 15–300 |
| `Reveal`, `Runout` and `Showdown` (each step), recovery shares (§8.11); the re-encryption step of a new deck (§9.2) and each step of its exclusion (§9.3) | 60 s | 30–300 |

Time is `block.timestamp`. There is no time bank.

### 4.5 Sessions

Purpose: a client signs all game transactions with a **session key** it holds itself; the player's wallet signs only deposits, grants, and withdrawals.

**Roles of a seat.**
- **Owner:** source of locked funds, destination of every release, identity used in `ctx` (§1) and key derivation (§11).
- **Operator:** `msg.sender` of all game calls for the seat.
- Without a grant, owner = operator = caller of `join`.

**Grant.** EIP-712 struct in the core contract's domain, signed by the owner (ECDSA, or ERC-1271 for contract wallets):

`SessionGrant(address owner, address session, uint256 tableId, uint128 maxLock, uint64 expiry, uint256 salt)`

- `tableId = 0` means any table. `grantId` = EIP-712 hash of the struct.
- `join` with a grant: `msg.sender = session`; `block.timestamp ≤ expiry`; `tableId` matches or is 0; the grant is not revoked; `spent[grantId] + buyIn + bond ≤ maxLock`. Then `spent[grantId]` increases, owner = `grant.owner`, operator = `session`, and the seat records `grantId`.
- `topUp` / `topUpBond` by the operator of a grant seat: same expiry, revocation and budget checks against the seat's `grantId`. By the owner: no budget check.
- `spent` never decreases: `maxLock` caps the total ever locked through the grant.
- Expiry and revocation limit only new locks; they never unseat a player or interrupt a hand.

**Owner-only calls.**
- `setOperator(tableId, newOperator, consentSig)`: replaces the seat's operator at once, also mid-hand; pending obligations pass to the new operator. For a lost or compromised session key. `newOperator` must not be tied to another seat at the table, and unless it is the owner it must consent: `consentSig` is its EIP-712 signature (ECDSA, or ERC-1271 for contract wallets) over `OperatorConsent(uint256 tableId, address owner, address operator)` in the core contract's domain. Without consent an owner could bind any address and so lock it out of the table.
- `revokeGrant(grantId)`: blocks further locks through the grant.

**Uniqueness.** An address is tied to at most one seat per table, as its owner, its operator, or both. Hence an owner holds at most one seat per table and an address operates at most one seat per table; seat-management calls by "owner or operator" always identify one seat.

**Locks by an operator** (`topUp`, `topUpBond`) need the seat's grant. An operator set by `setOperator` on a seat joined without a grant cannot lock funds; only the owner can top up such a seat.

**Funds.** Every release (`leaveTable`, `evict`, forced removal) goes to the owner's free balance in the bank. An operator can never move funds out of custody.

**Gas.** The session address pays gas for its own transactions; clients fund it from the owner's wallet (outside the protocol).

### 4.6 Lobby views

A table is **open** while at least one of its seats is not `Empty`. The core keeps the set of open tables: a table enters it when a `join` takes its first seat, and leaves it in the transaction that vacates its last seat (`leaveTable`, `evict`, a leave executed at the end of a hand, removal at the strike limit). A seat that takes part in a hand is never vacated during it, so a table that is not open is `Idle`. No rule of the game reads the set, and keeping it never makes an operation fail.

A client lists the tables in use from the set instead of scanning logs: what it reads depends on the open tables only, not on the age of the deployment or on the number of tables ever created. Both views below are read-only.

**`openTables(start, count)`** returns `(blockNumber, total, entries)`: the current block number, the number of open tables, and the entries of the set's positions `start` to `min(start + count, total) − 1` (none if `start ≥ total`). The order of the set is unspecified and changes when a table leaves it; a client that needs several pages reads them all at the block the first one returned. `entries` is the concatenation of one record per table, integers big-endian:

| Bytes | Field |
|---|---|
| 8 | `tableId` (ids are assigned one by one from 1, so they stay below `2^64`) |
| 8 | `handId`: the number of hands started at the table |
| 1 | the hand `state` (§6; `Idle` = 0) |
| 1 | `street` (§7; meaningful while a hand runs) |
| 1 | `maxMediumBots` |
| 1 | `maxStrongBots` |
| 1 | flags: bit 0 `chat`, bit 1 private (`inviteSigner ≠ 0`, §4.3) |
| 2 | occupied seats: bit `i` is set if seat `i` is not `Empty` |
| 2 | seats sitting out: bit `i` is set if seat `i` is `SittingOut` |
| 20 · k | the owners of the `k` occupied seats, in increasing seat order |

**`tableInfos(ids)`** returns, per table id, a summary: `createdBlock`, `maxSeats`, `mode`, `dynamicPenalty`, whether the table is private, the `action` timeout, `smallBlind`, `bigBlind`, `minBuyIn`, `maxBuyIn`, `bond`, `host`, `hostOperator`, the current `maxMediumBots`, `maxStrongBots` and `chat`, and `name`. Apart from the bot limits and `chat` of a private table (§4.3), none of these ever changes. An id of no table is rejected (`TableNotFound`).

---

## 5. Positions and hand roster

Stored: `hasHistory`, `lastBBSeat`, `lastSBSeat` (seat indices; the seats may be empty by now). "Clockwise" means ascending seat index, wrapping around.

**`startHand()`** is callable by anyone in `Idle` when at least two seats are ready.

**First hand (`hasHistory = false`).** All ready seats participate and get `established = true`. Let the participants in ascending seat order be `s0, s1, s2, …`:
- `n = 2`: `buttonSeat = sbSeat = s0`, `bbSeat = s1`.
- `n ≥ 3`: `buttonSeat = s0`, `sbSeat = s1`, `bbSeat = s2`.

**Later hands.**
1. `bbSeat` = first ready seat clockwise after `lastBBSeat`.
2. Participants: all ready seats with `established = true`, plus `bbSeat`. The `bbSeat` player gets `established = true`.
3. If fewer than two participants: all ready seats participate and get `established = true`.
4. `n = 2`: the participant other than `bbSeat` is `sbSeat` and `buttonSeat`.
5. `n ≥ 3`: `sbSeat = lastBBSeat`, `buttonSeat = lastSBSeat`. If no participant sits at `sbSeat`, no small blind is posted. `buttonSeat` may hold no participant.
   **Fresh start:** if rule 3 applied, or rule 5 would put `sbSeat` or `buttonSeat` on `bbSeat`, positions are assigned as in a first hand anchored at `bbSeat`: `sbSeat` = first participant counter-clockwise from `bbSeat`, `buttonSeat` = first participant counter-clockwise from `sbSeat`; a small blind is posted.
5a. **Posting to enter.** After rules 1–5, every ready seat that is not yet a participant becomes one — a **poster** — if it has `postToEnter` set, `established = false`, `strikes = 0` and `stack ≥ BB + SB`, and it is neither `sbSeat` nor `buttonSeat`. Posters move no position: `buttonSeat`, `sbSeat`, `bbSeat`, whether a small blind is posted, and the position history stay as rules 1–5 set them, also when posters turn a heads-up layout (rule 4) into a hand of three or more. A poster gets `established = true`; like every participant dealt in, `postToEnter = false`.
   - A poster pays what every player pays per orbit, `BB + SB` (step 7). With a live big blind alone, sitting out before one's big blind and posting back in would save the small blind every orbit; a newcomer cannot be told from a returning player (a new address is free), so every poster pays both.
   - Not on `sbSeat` or `buttonSeat`: those seats belong to the last hands' blinds, and a poster there would take the small blind or the button. It is dealt in once the positions have moved on, or when the big blind reaches it.
   - Not with strikes: after a penalty a seat waits for the big blind (`docs/THREAT_MODEL.md`, serial griefing).
   - A seat the big blind reaches (rule 1) is the big blind and posts nothing else; under rule 3 and in a first hand every ready seat plays and nobody posts.

**Then, for every hand:**
6. `handId += 1`.
7. Blinds move from stack to contribution. A stack smaller than the blind posts all of it and is all-in. A poster (rule 5a) posts a **live** big blind — its contribution and street amount, exactly like the big blind's, so with no raise it has the option to check (§7.2) — and a **dead** small blind: chips that go into the pot (§10.2) but are not its contribution and do not count toward its calls. A poster left with `stack = 0` is all-in.
8. State `KeyGen`; deadline armed.

**Position history** (`hasHistory = true`, `lastBBSeat = bbSeat`, `lastSBSeat = sbSeat`) is updated only when a hand ends through `Settle`. Cancellation (§8.1, §8.2) and a void (§8.6, §8.8) leave it unchanged.

**Order of action** is defined by seat index only:
- Preflop: first participant clockwise after `bbSeat` who can act.
- Postflop: first participant clockwise after `buttonSeat` who can act.

With `n = 2` this yields the standard heads-up order (button/SB first preflop, BB first postflop).

Deviations from live poker: the first button is not drawn; a player who posts to enter (rule 5a) always posts the big blind live and the small blind dead, as a returning player who missed both blinds does in live poker, because a newcomer and a returning player cannot be told apart; a poster on the small-blind or button seat waits instead.

A hand with posters that is cancelled (§8.1, §8.2) or voided (§8.6, §8.8) returns their dead small blinds with the other blinds; the posters stay established like every participant of the hand (a poster did not cause the failure, and an offender sits out anyway).

---

## 6. Hand: states and obligations

General rules:
- Each state has a set of **obligations** `(seat, type)` and one deadline, armed on entering the state, on entering phase B and each of its tiers (below), on entering a step of `Runout` (§6.7), of `Showdown` (§6.8) or of `Redeal` (§9), or when a failure starts a recovery (§8.11).
- The transaction that fulfils the last obligation moves the hand to the next phase or state immediately.
- `timeout()` is callable by anyone after the deadline (`block.timestamp > deadline`). Its effect depends only on the state (§8).
- An obligation can still be fulfilled after its deadline, until a `timeout()` call has been executed.
- Only the player of the seat can fulfil its obligation.

Player status within a hand: **folded**; **all-in** (non-folded, stack 0); **active** (non-folded, not all-in). Flag `released` (folded seats only, §6.5, §6.6).

**Holders.** The community cards are cards of the hand's current deck. Its **holders** are the seats whose keys make up its joint key: every participant for the first deck; for a new deck the participants that have not failed in the hand, folded or not (§9.1). Only holders owe shares for community cards, and a community card is revealed when its accumulator includes every holder: its own share, or for the recovered seat of a resilient hand the share the others recovered, unless it delivered its own late (§8.11). An offender owes no shares after its failure. Hole cards always belong to the first deck.

**Phases.** In `Reveal`, `Runout` (both steps) and `Showdown` the obligations run in two phases, each with its own deadline:
- **Contenders:** the non-folded seats.
- **Phase A** holds the obligations of the folded holders: their releases (§6.5) and, while a recovery runs, their recovery shares (§8.11). **Phase B** holds the contenders' obligations: their shares and, while a recovery runs, their recovery shares.
- Hole cards (`Runout` step 2, `Showdown`): only contenders owe. In `Showdown` the opener's comes first (§6.8).
- Community cards (`Reveal`, `Runout` step 1) with **two contenders:** both submit in phase B, in any order.
- Community cards with **three or more contenders:** phase B runs in **tiers**, one after another, each with its own deadline (§6.11). One contender is **designated** at random and submits alone in the last tier. The others submit before it: in one tier, or at a table with dynamic penalties (§4.1) in one tier per cover, the lowest cover first.
- Recovery shares (§8.11) belong to the phase and tier of the seat that owes them, by the same rule.
- Phase B opens when phase A is complete, and a tier when the tier before it is complete; a phase or tier in which nobody owes anything is skipped. A share or `muck` outside the current phase or tier is not accepted.

Whoever submits the last share of a card can decode it before anyone else and could fail on purpose when the card is bad for a partner. So could any seat that still owes a share once every seat outside its ring has delivered: partners tell each other their shares. A failure folds the failing seat and gives the remaining players a new deck (§9). A folded seat therefore always delivers before the contenders, when no card can be decoded yet. With two contenders the last one is a contender, whose failure only hands the pot to the other. With three or more, the last one is a contender drawn after the betting, so no seat knows in advance that it will decide; in a strict hand the designated seat can still decide, and so can a partner that waits in the tier before it (`docs/THREAT_MODEL.md`). In a resilient hand a first failure decides nothing: the others recover its shares and the same card opens (§8.11); a different card needs a second failure in the hand, which then gives a new deck. At a table with dynamic penalties every contender that fails answers for the pot when that happens (§8.12), and the tiers by cover keep a seat that could answer for little from waiting behind one that answers for more.

```
Idle → KeyGen → Shuffle[0..n-1] → DealHole → Bet[Preflop]
Bet[s] → (one non-folded player left) → Settle
Bet[s] → (betting closed) → Runout → Settle
Bet[s] → Reveal[s+1] → Bet[s+1]          (s = Preflop, Flop, Turn)
Bet[River] → Showdown → Settle
Reveal[s] / Runout step 1 → (community failure, resilient hand, recovery available) → recovery obligations in the same state
Reveal[s] / Runout step 1 → (community failure, two or more players left, no recovery) → Redeal → Reveal[s] or Runout
Redeal → (failure) → Redeal (next deck), or Settle
Settle → Idle
```

### 6.1 `KeyGen`

Obligation of every participant: `submitKey`.

- **Strict hand** (a strict table, or a hand of two players): `pk_i` and a key proof (§2.2) with a `hand`-domain `ctx`; no board key, and the escrow must be empty.
- **Resilient hand** (a resilient table, `n ≥ 3`): `pk_i` with a `hand`-domain key proof, the board key `bpk_i` with an `escrow`-domain key proof, and the escrow of `bk_i` (§6.13); the escrow's commitments are validated in the same check.

- The contract rejects: a key equal to `O`; a hand or board key equal to a key of either kind already submitted in this hand, or to the seat's own other key; a last submission that makes `J = O` or, in a resilient hand, `Σ bpk_i = O`.
- After the last submission: `J = Σ Q_i` is computed, the deck chain is set to `D0`, state `Shuffle[0]`.

The two keys keep the escrow away from the hole cards. Every card is encrypted under the full keys; the hand-key part of the community cards is delivered while every participant is still there (§6.4); only the board key, which then alone locks the community cards, is escrowed. The argument that no escrow opens a hole card, and what it requires of contract and client: `docs/BOARD_KEY.md`.

### 6.2 `Shuffle[r]`

Obligation: `roster[r]` submits the round.

- The hand keeps one deck hash, the **chain**: `D0` for round 0, then the hash of the last accepted output deck.
- A round carries the input deck `X`, the output deck `Y` and a shuffle proof (§2.4) for the statement `(ctx, J, X, Y)` with the shuffler's `shuffle`-domain `ctx` and `J` from the hand's state. The contract requires `DeckHash(X)` = the chain and a valid proof; otherwise the call is rejected and nothing is stored. Every point of `X` and `Y` is validated in the proof's check (§2.7). There is no other transaction, obligation or deadline for a round: a round is one transaction of `roster[r]` under the `Shuffle` timeout.
- `r < n-1`: `submitShuffle(X, Y, proof)`. The chain becomes `DeckHash(Y)`; `Y` is emitted in `ShuffleRound`.
- `r = n-1`: `submitShuffleLast(X, Y, proof)`. The hole and community cards of `Y` (`deck_N`, §6.3) are written to storage; burn cards are never decrypted and are not stored.
- After the last round: state `DealHole`.

Data availability needs no rule of its own: the contract verifies the very deck it is given, the next shuffler re-supplies the same bytes (they are in the previous round's calldata and event) and the chain ties them together. A shuffler cannot make the next round impossible.

### 6.3 Deck layout

| `deck_N` indices | Use |
|---|---|
| `0 .. 2n-1` | Hole cards; owner of card `idx` is `roster[idx mod n]` |
| `2n` | Burn |
| `2n+1 .. 2n+3` | Flop |
| `2n+4` | Burn |
| `2n+5` | Turn |
| `2n+6` | Burn |
| `2n+7` | River |
| rest | Unused |

Burn and unused cards are never decrypted. For every used card the contract keeps an accumulator `acc[idx]` (sum of accepted shares) and a bitmask of the participants whose share is included; for a community card of a resilient hand's first deck it tracks the hand-key parts of `DealHole` (§6.4) and the board-key shares apart. After a redeal (§9.3) the community indices of the board positions still empty hold cards of the new deck, with empty accumulators.

### 6.4 `DealHole`

Obligation of every participant, including players all-in from blinds: one `submitShares` transaction with shares for all `2(n-1)` hole cards of other players and a share proof (§2.3, `P = Q_i`).

- **Resilient hand:** the same transaction carries the **hand-key parts** `sk_i·c1` of the five community cards (§6.3) with a second share proof (`P = pk_i`); a transaction without exactly these is rejected. Once every participant's part is in, only the board keys lock the community cards (`c2 − Σ sk_i·c1 = M + Σ bk_i·c1`). So the escrow of a board key is enough to open them without its seat (§8.11), and no escrow opens a hole card: a hole card stays locked by its owner's `sk_i`, which is never shared. Burn and unused cards get no part. A hand-key part is accepted nowhere else.
- A share for one's own hole card is not accepted here.
- In a resilient hand a participant's escrow complaints (§6.13) are accepted before its own `DealHole` transaction and only while another participant's `DealHole` transaction is still missing.
- After the last transaction: `Bet[Preflop]` is entered through the checks of §6.5.
- The owner computes the card locally: `M = c2 − acc[idx] − q_i·c1`.

### 6.5 `Bet[s]`

Obligation: the current player's action. Rules: §7.

**After every action, and on entering `Bet[Preflop]`,** the contract evaluates in this order:
1. One non-folded player left → `Settle` (no cards revealed).
2. **Betting closed** (§7.5) → `Runout`.
3. Round complete (§7.4), `s = River` → `Showdown`.
4. Round complete, `s < River` → `Reveal[s+1]`.
5. Otherwise the next player to act gets the obligation and the deadline is re-armed.

A voluntary `fold` by a holder (§6) must carry release shares for exactly every unrevealed community card (none after the river; otherwise rejected); the player gets `released = true` immediately. A fold by a seat that holds no share of the current deck carries none. Only a timeout fold (§7.6) leaves a holder unreleased; it owes the release in the next phase A. A new deck makes every folded holder unreleased for its cards (§9.1).

### 6.6 `Reveal[s]`

| Who | Obligation | Phase |
|---|---|---|
| Non-folded player (active or all-in) | Shares for street `s`: flop 3, turn 1, river 1 | B; with three or more contenders in its tier (§6.11) |
| Folded holder with `released = false` | **Release:** shares for all community cards not yet revealed. Then `released = true` | A |
| Folded with `released = true`, or not a holder of the current deck, or an offender | None | |
| Every participant but the recovered seat, while a recovery runs (resilient hand) | Recovery shares (§8.11) | Its phase and tier, as above |

- A share beyond the obligation is not accepted.
- A share of a first-deck community card of a resilient hand is its board-key share `bk_i·c1` (`P = bpk_i`); the hand-key part came in `DealHole` (§6.4). In a strict hand, and for the cards of a new deck (§9), it is `q_i·c1` (`P = Q_i`).
- While its recovery runs, the recovered seat may deliver its own shares late (§8.11); it owes nothing.
- A card is revealed when `acc` includes every holder of the current deck (§6): the contract computes `M = c2 − acc`, looks it up in `CardTable`, and writes it to the board.
- If the point is not found or the card is already on the board → protocol fault (§8.8).
- After all cards of the street are revealed: state `Bet[s]`.

### 6.7 `Runout`

Betting is closed. Two steps, each with its own deadline (`reveal` timeout):

| Step | Who | Obligation | Phase |
|---|---|---|---|
| 1. Board | Every non-folded player | Shares for all unrevealed community cards | B; with three or more contenders in its tier (§6.11) |
| 1. Board | Folded holder with `released = false` | Release | A |
| 1. Board | Every participant but the recovered seat, while a recovery runs (resilient hand) | Recovery shares (§8.11) | Its phase and tier, as above |
| 2. Hands | Every non-folded player | Shares for their own two hole cards | B |

Step 2 starts when the board is complete. The split keeps hole cards hidden until the whole board is public, so nobody decides on a board share while knowing the others' hands. A failure in step 1 is a community failure, in step 2 a hole failure (§8.4). `muck` is not available in `Runout`. After step 2: `Settle`.

### 6.8 `Showdown`

All community cards are revealed. Every non-folded player must reveal (`submitShares` with the shares for its own two cards, `P = Q_i`) or `muck` (give up the pot; the player counts as folded). Two steps, each with its own deadline (`reveal` timeout):

| Step | Who | Obligation |
|---|---|---|
| 1 | The **opener** | Reveal or muck |
| 2 | Every other non-folded player | Reveal or muck |

- **Opener:** the last player that raised in `Bet[River]` (`raiseTo`, §7.2; the first bet of the street is one). With no raise on the river: the first non-folded player clockwise after `buttonSeat`.
- Step 2 opens when the opener has revealed or mucked, or was mucked by force at the deadline (§8.5), if two or more players are still not folded. In step 2 the reveals have no order.
- `muck` names the hand (`handId`); a muck for another hand is rejected (§7.2).
- `muck` is not available to the last remaining non-folded player.
- If a `muck` leaves one non-folded player → `Settle` at once; that player wins without revealing.
- After all obligations: `Settle`.

The opener shows first, as the last aggressor does at a live table; the others may then muck a beaten hand unseen. Without an order every seat would gain by waiting for the others' cards, and a client that reveals at once would show its hand to one that waits.

### 6.9 `Settle`

`settle()` is callable by anyone. Settlement: §10. Then end-of-hand processing (§10.5) and state `Idle`.

### 6.10 Preparing the next hand

While hand `h` is played, its participants may do the key generation and the shuffle of hand `h+1` ahead of time. The preparation is optional work: it has no obligation, no deadline and no penalty, nothing waits for it, and `startHand` of hand `h+1` adopts whatever of it is usable (below) and starts the rest the normal way.

**Participants and fingerprint.** A preparation is for hand `h+1 = handId + 1` and the participant set `P` = the roster of hand `h` (seats in ascending order, so its roster indices are those §5 gives the same set). It is opened by the first `submitNextKey` of that hand and records the fingerprint `F` of `(seat, owner, encPk)` of every seat of `P` — `F_0 = 0`, `F_{k+1} = keccak256(abi.encode(F_k, uint8 seat, address owner, Point encPk))` over `P` in order, `F` the last — and the block number (`prepBlock`). Every later submission recomputes `F` from the current seats: if it changed (a seat of `P` was vacated or taken by another owner or seat key), a `submitNextKey` opens the preparation again from nothing and a shuffle submission is rejected. So every accepted part of a preparation was checked against the same participants, and keys and escrows never mix seat keys of different occupants.

**When.** `submitNextKey`, `submitNextShuffle` and `submitNextShuffleLast` are accepted while hand `h` is in `Bet`, `Reveal`, `Runout`, `Showdown`, `Redeal`, `Settle`, or in `Idle` before the next `startHand` (only if hand `h` exists), and only by the operator of a seat of `P`. Not during `KeyGen`, `Shuffle` and `DealHole` of hand `h`: those are what the preparation stands in for, and the participants of `h+1` are not yet known well enough.

**Keys.** `submitNextKey(handId, F', pk, bpk, escrow, proofs)`: as §6.1 for hand `h+1` with roster `P`, with the participant's prepared hand key and, in a resilient preparation, prepared board key for `F` (§11), never the keys of the hand's own `KeyGen`. `F'` is the fingerprint the key was made for; it must equal the current `F`, else the call is rejected (a key made for the former occupants of a seat is never accepted into a preparation opened again for the new ones). `ctx` with `handId = h+1`; a hand key with a `hand`-domain proof, no board key and an empty escrow, or in a **resilient preparation** (a resilient table and `|P| ≥ 3`) also a board key with an `escrow`-domain proof and its escrow (§6.13) to the recipients of `P` with the seat keys of the fingerprint; the rejections of §6.1 apply within the preparation. After the last submission `J_next = Σ Q`.

**Shuffle.** After the last key, `submitNextShuffle` / `submitNextShuffleLast` as §6.2 with `P[r]` as the shuffler of round `r`, the preparation's chain (starting at `D0`), `J_next`, a `shuffle`-domain `ctx` with `handId = h+1`, and the output deck in the same `ShuffleRound` event with `handId = h+1`. The last round stores the final deck for hand `h+1` (only its used cards, §6.3); it does not touch the cards of hand `h`.

**Escrow complaints.** While the preparation is open, a recipient may complain about a prepared escrow addressed to it (§6.13). A valid complaint discards the preparation (as an opening for a new fingerprint does: a later `submitNextKey` opens it again from nothing); nobody is penalized — a preparation never moves chips (§13 inv. 15). A seat may escrow the same prepared board key again, with a fresh polynomial: `n − 2` recipients then hold `2(n − 2)` evaluations of two polynomials with the same constant term, `2n − 3` unknowns, so the threshold is kept, and the pads differ (§6.13).

**Events.** Prepared keys emit `KeySubmitted` and, after the last one, `JointKeyReady` with `handId = h+1`; prepared rounds `0 … n−2` emit `ShuffleRound` with `handId = h+1`; the last prepared round emits nothing (its deck is in the transaction's calldata and, once adopted, in `card()`); `DeckFinal(h+1)` is emitted by the `startHand` that adopts a final deck.

**Adoption.** `startHand` of hand `h+1` computes the roster as §5. If a preparation exists for this `handId`, holds at least one key, was opened at most 10,000 blocks before this `startHand` (older ones are discarded: the hand's events, read from `startBlock`, would start far back), its participant set equals the roster and its fingerprint equals the current `(seat, owner, encPk)` of every participant, it is adopted:
- every prepared key is the participant's key of the hand (`KeySubmitted` events of the preparation carry `handId = h+1`); with keys missing the hand enters `KeyGen` with obligations only for the missing keys;
- with every key: `J` is the prepared `J_next`; with `k` prepared shuffle rounds the hand enters `Shuffle[k]` with the preparation's chain, or, if the final deck is stored, `DealHole` with that deck; adopted escrows are the hand's escrows and can still be complained about in the hand (§6.13);
- the hand's `startBlock` is `prepBlock`, so the events of the preparation lie in the hand's block range.

Otherwise the preparation is discarded and the hand starts with `KeyGen` as in §6.1. Either way `startHand` ends the preparation; a new one can be opened for the hand after. Deadlines are armed by `startHand` and the state transitions as always: a prepared round that a participant never submitted is its ordinary obligation once adopted.

### 6.11 Designated contender and tiers

Applies to the community cards of `Reveal` and `Runout` step 1 while three or more players are not folded (§6, phases). Phase B then runs in tiers. One contender, the **designated** contender, submits its shares last, alone in the last tier; every other contender submits in an earlier one.

- **Draw.** Let `b` be the block in which the state was entered. The designated contender is the candidate number `keccak256(abi.encode(blockhash(b), tableId, handId, deckGen, state, street)) mod c` (as an unsigned integer) among the `c` **candidates** in roster order; `deckGen` is the deck's generation (0 for the first deck, §9.1), `state` and `street` are the enum values of §6 and §7. If `blockhash(b)` is no longer available (more than 256 blocks later) the value 0 takes its place.
- **Candidates.** Every contender, except at a table with dynamic penalties (§4.1). There each contender has a **cover** `min(4, ⌊4·(bond + stack) / L⌋)`: how many quarters of the liability `L` of §8.12 it could pay, 4 meaning all of it. The candidates are the contenders with the highest cover. The candidates change during the state only by losing an offender: there is no betting in it, the pot and so `L` stay the same, and only offenders, which are no longer contenders, pay anything.
- **Tiers.** At a table without dynamic penalties there are two: every contender but the designated one, then the designated one. At a table with dynamic penalties the contenders other than the designated one submit in ascending order of cover, those with the same cover together in one tier, and the designated contender, whose cover is the highest, follows alone: at most six tiers (five covers, the highest split by the draw). Each tier has the reveal timeout (§4.4), armed when it opens; within a tier the order is free. A table whose seats all deliver passes the tiers at the pace of its transactions.
- **When it is fixed.** By the first transaction of the state in a later block than `b` that needs it — a contender's share submission or `timeout()` — or by `designate(tableId)`, which anyone may call in a later block than `b`: it fixes the draw and does nothing else (it moves no deadline; with the draw fixed, or with none pending, it changes nothing). It is recorded and announced (`Designated`); views show it. Clients compute it themselves as soon as block `b` is known, and a contender's client calls `designate` as soon as block `b` has a successor (CLIENT). A share outside its tier is rejected and fixes nothing, so without this call only the contenders of the first tier could fix the draw; by waiting until `blockhash(b)` is gone they could trade the drawn seat for candidate number 0.
- **In block `b` itself** a contender's share is rejected (`DesignationPending`); a folded holder's release is accepted.
- A contender's shares are accepted only in its tier, the designated contender's only in the last. The first tier opens with phase B, whether the draw is fixed or not.
- **After a recovery starts** (§8.11) the phases are opened again from phase A, and phase B from its first tier, among the contenders left. The designated contender stays if it did not fail and three or more contenders are left; if it failed and three or more are left, a new one is drawn as above with `b` = the block of the `timeout()` that started the recovery; with two contenders left nobody is designated and both submit together.

The block hash is unknown to every player while it bets, so no player can plan its betting around being last or steer the draw: the transaction that closes the betting is final before its block's hash exists. The producer of block `b` could influence it; the chain's validators are trusted for liveness and ordering anyway (`docs/THREAT_MODEL.md`).

At a table with dynamic penalties the tiers put the contenders in the order of what they can answer for. A ring's seats share what they know, so one of them that has not submitted when every honest contender has can decode the card and withhold. Such a seat is in the tier of the richest honest contender or in a later one, so its cover is no lower: what it loses when a new deck replaces the card (§8.12) is at least the quarters of the liability that honest contender covers. A seat with less submits earlier, where it decodes nothing. The draw only decides who is last among the seats with the highest cover. When a single contender has it, everyone knows in advance that it will be last; that matters little, since the liability, not the draw, is what makes withholding unprofitable there (§8.12). When nobody covers the liability — typically when every contender is all-in — the draw has to do what the liability cannot, and the quarters keep it among seats that stake about the same: a seat does not make itself the last word by keeping one chip more than the others, only by staking another quarter of the liability. Finer steps would hand the last word to whoever holds a little more; no steps would give a seat with a bare bond the same chance as one that stakes most of the pot. The order does not protect a contender that has little left itself: beside an honest contender that is all-in, a partner with a bare bond waits in the same tier, and its bond is all it stakes; the bond of such a table is therefore at least a quarter of the largest buy-in (§4.1, §8.12; `docs/THREAT_MODEL.md`, residual risk 1).

### 6.12 `Redeal`

The state of a new deck after a community failure: §9.

### 6.13 Key escrow (resilient hands)

In a resilient hand every participant escrows its board key with the other participants, so that all of them together can supply its shares of the community cards if it fails (§8.11), and no smaller group can. Its hand key is never escrowed, so no group can open its hole cards (§6.4). This is Feldman's verifiable secret sharing with threshold `n − 1` of the `n − 1` other participants, its shares encrypted to their seat keys.

**Escrow.** Player `i` picks a polynomial `f_i(x) = bk_i + Σ_{m=1..n−2} a_m·x^m` over `Z_r` with uniform coefficients `a_m`. Its escrow, submitted with its keys (§6.1, §6.10), is:
- **commitments** `A_m = a_m·G`, `m = 1..n−2`;
- for every other participant `j` (slot `j'` = the `j'`-th roster index other than `i`, in roster order; sharing point `x_j`): `ct_ij = s_ij + Pad_ij mod r`, where `s_ij = f_i(x_j)`, `K_ij = bk_i·encPk_j` (= `sk_enc_j·bpk_i`: the Diffie–Hellman value of the dealer's board key and the recipient's seat key), and
  `Pad_ij = Ch(keccak256(tag("TrustPoker/v2/escrow-pad") ‖ ctx_i ‖ uint8(x_j) ‖ bpk_i ‖ K_ij ‖ keccak256(abi.encode(A))), 0)` (§2.1) with `ctx_i` the dealer's `escrow`-domain context. The hash of the commitments makes the pad differ whenever the polynomial does (the same prepared key escrowed again after a discarded preparation, §6.10).

The share of `j` is committed by `P_ij = bpk_i + Σ_m x_j^m·A_m` (`= s_ij·G`): anyone computes it from public data. The `n − 1` shares determine `f_i` (degree `n − 2`), so the other participants together can rebuild `bk_i`, and no `n − 2` of them can (if the coefficients are uniform, which only hurts the dealer if broken).

**Contract checks at `submitKey`.** `A` has `n − 2` entries, `ct` has `n − 1`; every `ct_ij < r`; every `A_m` is valid (§2.7: they are part of the key proof's multi-scalar multiplication, with scalar 0); the board key's proof (§2.2) has the `escrow` domain. The contract stores `escrowHash[i] = keccak256(abi.encode(bpk_i, A, ct))` (the hash binds the dealer's key, so whoever confirms the hash also confirms the base of a complaint); the escrow is in the key event. Correct encryption is not proven: it is enforced by complaints.

*Why the dealer's own key is the ephemeral key.* With a fresh `R_ij = ρ_ij·G` chosen by the dealer, nothing would bind `R_ij` to a value the dealer knows: a dealer could put another dealer's `R_kj` into its own escrow with a wrong `ct`, and the honest recipient's complaint would publish `K = sk_enc_j·R_kj`, which decrypts the other dealer's share `s_kj`. With `K_ij = sk_enc_j·bpk_i` the base of every complaint is the dealer's proven, unique board key, so a complaint reveals only a value the dealer can compute itself.

**Recipient check.** Recipient `j` computes `K = sk_enc_j·bpk_i`, `s = ct_ij − Pad(K) mod r`, and checks `s·G = P_ij`. An honest client checks every escrow addressed to it as soon as it is published, and sends its `DealHole` shares, which end its complaint window, only after it has checked every escrow addressed to it, with their hashes confirmed by independent endpoints (CLIENT).

**Complaint** `complainEscrow(tableId, handId, dealerSeat, escrow, K, proof)`, by the operator of recipient seat `j`:
- `handId` is the current hand, in `KeyGen`, `Shuffle`, or `DealHole` while `j`'s own `DealHole` obligation and another participant's are unfulfilled (once every other participant's shares are in, `j` could open its hole cards, and a complaint would cancel a hand it does not like at the dealer's expense); or the hand of the open preparation (§6.10), whose participant set and fingerprint are current;
- `j` and the dealer `i` are participants of that hand or preparation, `i ≠ j`, `i`'s board key with its escrow is submitted, and the re-supplied `escrow` matches `escrowHash[i]`;
- `proof` is a valid complaint proof (§2.9) for `(encPk_j, bpk_i, K)`, `bpk_i` the dealer's board key in the hand or preparation;
- with `s' = ct_ij − Pad(K) mod r` (pad computed with the proven `K`): `s'·G ≠ P_ij`.

Otherwise the call is rejected. A valid complaint:
- in the hand: the dealer is the offender and the hand is cancelled as at a timeout of the current state (§8.1: `P_pre` in `KeyGen` and `Shuffle`; §8.2: `P_deal` in `DealHole`); the complainer is not penalized;
- in a preparation: discards the preparation (§6.10), no penalty.

A complaint is evidence, not an accusation: the contract decrypts the share with the proven key and checks it against the dealer's own commitments, so a correct escrow can never be convicted; a complaint about a correct share is rejected, and its calldata shows only that recipient's own share, which the recipient holds anyway, and `K`, which the dealer knows (`bk_i·encPk_j`). This is the dispute of Feldman-VSS-based on-chain key generation (EthDKG, Schindler et al., ePrint 2019/985, as described by Sober et al., SAC 2023, §6; `docs/references/`).

**No complaint means acceptance.** After its own `DealHole` transaction, or once every other participant's is in, a recipient can no longer complain. If it later cannot compute a recovery share because its escrow share was wrong, it is an offender like any helper with a missing recovery share (§8.11): its client should have complained.

*Why no proof of correct encryption.* Without a SNARK, proving that a ciphertext encrypts the discrete log of `P_ij` needs either exponential ElGamal over small chunks with range proofs (as in Groth's non-interactive DKG, 2021) or cut-and-choose (Stadler, 1996) — several orders of magnitude more gas and calldata per key. The complaint costs nothing unless a dealer cheats, and then it costs the dealer the penalty (`docs/ARCHITECTURE.md` §5.7).

*Price.* All `n − 1` other participants together can rebuild `bk_i`, and with their own board keys open the community cards of the hand's first deck before their streets. They cannot open player `i`'s hole cards, nor a burn or unused card: those stay locked by the full keys, and `sk_i` is never shared. In a strict hand no group short of every participant including `i` can open any card. A resilient table trades the early sight of the board by all other players together for a hand that goes on with its own deck when one player fails (§8.11): no card of a player who left comes back into play (`docs/THREAT_MODEL.md`).

---

## 7. Betting rules

No-Limit Texas Hold'em. No ante, straddle, or rake.

### 7.1 Per-round state

| Variable | Meaning |
|---|---|
| `street_i` | Chips player `i` put in during this betting round (blinds count preflop; a poster's dead small blind does not, §5) |
| `currentBet` | Amount every active player must match. Preflop it starts at `BB` even if the big blind posted less. Postflop it starts at 0 |
| `raiseIncrement` | Size of the last full raise. Starts at `BB` on every street |
| `acted_i` | Player `i` has acted in this round. Posting a blind is not acting |
| `level_i` | `currentBet` at the moment of player `i`'s last action |

### 7.2 Actions

| Action | Legal when | Effect |
|---|---|---|
| `fold` | Always | Player is folded |
| `check` | `street_i = currentBet` | — |
| `call` | `street_i < currentBet` | Pays `min(currentBet − street_i, stack)`; a short call is all-in |
| `raiseTo(total)` | Raising is open for the player (§7.3) and `total > currentBet` and `total − street_i ≤ stack` | See §7.3 |

Postflop, the first bet is a `raiseTo` from `currentBet = 0`; its minimum is `BB`.

**Turn binding.** Every action names the turn it answers: `handId`, the street and `currentBet` as the player saw them. If any differs, the action is rejected. A player acts at most once per (hand, street, `currentBet`): after acting it is asked again only after a raise, which changes `currentBet`. So a delayed transaction (stuck in the mempool while the player timed out) never acts in a later turn, for example a call meant for a small bet calling a later raise.

### 7.3 Raises

- A raise is **full** if `total − currentBet ≥ raiseIncrement`. Then `raiseIncrement = total − currentBet`.
- A raise smaller than that is legal only as an all-in. It sets `currentBet = total` and leaves `raiseIncrement` unchanged.
- Raising is **open** for player `i` if `acted_i = false`, or `currentBet − level_i ≥ raiseIncrement`. Otherwise the player may only call or fold.

### 7.4 Round completion

The round is complete when every active player has `acted = true` and `street = currentBet`.

### 7.5 Betting closed

Betting is closed when the number of active players is at most one, and that player (if any) has `street ≥` the largest `street` among the other non-folded players. No further betting happens in the hand.

This also covers blinds: if the only active player already covers every all-in, no call is required from them.

### 7.6 Timeout

`check` if legal, otherwise `fold` (a holder stays unreleased and owes its release in the next phase A, §6.5). The seat gets `sitOutNext`. No penalty.

Chips above what any other non-folded player can match are returned by the pot rules (§10.2).

---

## 8. Failures

An **offender** is a seat with an unfulfilled obligation at the deadline, except in `Bet` (§8.3) and for a forced muck (§8.5).

Each offender: penalty taken from the bond into the hand's penalty pool, which is shared at the end of the hand among the participants that were not penalized (§10.4); §4.1 makes a full bond cover it (should the bond ever fall short, the rest comes from the stack, never more than the seat holds). `strikes += 1`, `handsSinceStrike = 0`, `sitOutNext` set. At a table with dynamic penalties a contender that fails at a community card with three or more contenders in the hand also has an amount frozen (§8.12).

### 8.1 Before the deal: `KeyGen`, `Shuffle`

- Hand cancelled. Blinds returned, posters' dead small blinds too (§5).
- Penalty `P_pre` for every offender.
- End-of-hand processing (§10.5), state `Idle`. Position history unchanged.

### 8.2 `DealHole`

- As §8.1, penalty `P_deal`.

### 8.3 `Bet`

- Automatic `check` or `fold` (§7.6). Not an offender.

### 8.4 Classification in `Reveal`, `Runout`, `Showdown`

For each seat with an unfulfilled obligation at the deadline:
- **Community failure:** in `Reveal` and `Runout` step 1 (an unrevealed community card lacks the seat's share, or the seat's recovery shares are missing, §8.11).
- **Hole failure:** in `Runout` step 2 and `Showdown` (only the seat's own hole-card shares are missing).

A timeout never holds both kinds: community and hole cards are never owed in the same step.

### 8.5 Hole failure

- **Forced muck.** The seat counts as folded. No penalty, but a strike (`strikes += 1`, `handsSinceStrike = 0`, §8.9); `sitOutNext` is set. Silence must not be a free way to keep a hand unseen and make the table wait out the deadline.
- After all forced mucks of this timeout:
  - one non-folded player left → `Settle`;
  - none left (all failed at once) → the pot is settled per §10.2 with exactly those players treated as non-folded and all their hands equal (**split settle**); they still get `sitOutNext`.

### 8.6 Community failure

Every such seat is an offender: penalty `P_mid`. It folds, also when it is all-in: it forfeits its claim to the pot, and its chips stay in the pot. A folded holder that fails (its release, or a step of a new deck) pays the same and stays folded. At a table with dynamic penalties a contender that fails while three or more contenders are in the hand also has an amount frozen (§8.12); a folded holder, and a contender that fails with two in the hand, pay `P_mid` only.

1. If exactly one non-folded player is left → `Settle`; it wins without revealing.
2. If none is left → nobody can win, and the hand is voided as in §8.8: every contribution and dead small blind returns to its player; the penalties stand (§10.4: shared among the participants that did not fail, or returned if there are none).
3. Otherwise, if recovery is available (§8.10) → the others recover the offender's shares (§8.11) and the hand goes on with its deck.
4. Otherwise → `Redeal` (§9): the players left go on with a new deck, which every participant that has not failed holds.

A failure in `Redeal` itself is handled the same way (§9.4).

The hand never ends with the remaining players' hands treated as equal after a community failure: an offender whose partner is behind gains nothing by failing before a card it cannot decode, and the board stays random for everyone left. When every player left fails at once, nobody is left to gain from it, and the chips go back as they came: the usual cause is an outage that hits every client, and a seat able to keep an opponent's shares off the chain would take the pot by delivering its own, not by failing too. A contender that has not submitted when every seat outside its ring has — the designated contender of §6.11 above all — can decode the card before it fails: the remaining case in a strict hand; in a resilient hand its shares are recovered and the same card opens (`docs/THREAT_MODEL.md`).

### 8.7 `Redeal`

A holder that misses its re-encryption, its shuffle round, its blinds or its openings of the exclusion (§9.2, §9.3) is a community offender: `P_mid`, folded if it was not, and §8.6 applies to the players left (§9.4); recovery is never available there (§8.10).

### 8.8 Protocol fault

Raised when a revealed point is not a card or a card repeats (§6.6, §10.1). The hand is voided: every contribution and every dead small blind (§5) returns to its player, with no penalty for the fault. A hand in which every player left fails at once ends in the same void (§8.6). Penalties charged earlier in the hand (an offender before a recovery or a redeal) stand and are shared, or returned if every participant was penalized (§10.4); a frozen amount (§8.12) a new deck already made lost is burned, any other is returned. End-of-hand processing, state `Idle`. Position history unchanged.

### 8.9 Strikes

- `strikes ≥ strikeLimit` → the seat is vacated in end-of-hand processing (as `leaveTable`).
- Strikes outlive the seat. When a seat is vacated (any way), the table remembers its owner's strikes, at most `strikeLimit − 1`; the owner's next `join` at that table starts with them (`handsSinceStrike = 0`). Leaving and rejoining therefore never clears strikes, and a seat removed at the limit is removed again by its next offence.
- A strike comes with every penalty (§8) and with a forced muck (§8.5).
- `handsSinceStrike` increases by 1 for every hand the seat played to `Settle` without a strike. When it reaches `strikeDecayHands`, `strikes` decreases by 1 (not below 0) and the counter resets.

### 8.10 When recovery is available

All must hold:
- the hand is resilient (§6.1: a resilient table, `n ≥ 3`);
- it is the hand's first failure: no participant has been penalized in the hand before this timeout;
- exactly one seat fails in this timeout;
- the state is `Reveal` or `Runout` step 1 (a community failure on the hand's first deck).

The escrow has threshold `n − 1` (§6.13): recovering a seat's shares takes every other participant, so a second failed seat — in the same timeout or later, a helper that misses its recovery shares included — can never be recovered. Then §8.6 step 4 applies: a new deck among the participants that have not failed.

### 8.11 Recovery

The offender of a failure with recovery available is the hand's **recovered seat** `i`. It has paid `P_mid` and is folded (§8.6); it owes nothing more in the hand. Its shares are supplied by the others; the hand stays in its state, on its deck.

**Cards.** Every unrevealed community card whose accumulator lacks the share of `i`: the street being revealed and every later one, at once.

**Obligation** of every other participant `j` (a **helper**), folded or not: `submitRecoveryShares(escrow, batches)` with, for each of those cards `k`, the value `d_{ij,k} = λ_j·s_ij·c1_k` and a share proof (§2.3) for `P = λ_j·P_ij`. The call carries seat `i`'s escrow `(A, ct)` as in its `KeySubmitted` event; it must match `escrowHash[i]` with the stored `bpk_i` (§6.13). The contract computes `P_ij = bpk_i + Σ_m x_j^m·A_m` from it and

`λ_j = Π_{m ≠ i, m ≠ j} x_m / (x_m − x_j) mod r`,

the Lagrange coefficient of `x_j` at 0 over the helpers' points. When all `n − 1` recovery shares of a card are in, their sum (`= Σ_j λ_j·s_ij·c1_k = bk_i·c1_k`) is added to its accumulator as the share of `i`; `bk_i` is never rebuilt or published. A card whose accumulator then includes every holder is revealed (§6.6).

**Phases and deadline.** The timeout that makes `i` the recovered seat opens the state's obligations again from phase A (§6), with the designation of §6.11 (it stays, or is drawn again, or lapses): a helper's recovery obligation is in its phase and tier, together with what it still owes itself. Each phase and tier has the reveal timeout (§4.4). So the last share of every card still comes from a contender.

**Late shares.** While its recovery runs, the recovered seat may still deliver its own shares: one `submitShares` transaction with its share of every card of the recovery, in any phase or tier. It ends the recovery: the shares enter the accumulators as the seat's own, the recovery shares collected so far are dropped, and no helper owes one any more; what each seat still owes itself stays in its phase and tier, and the open one keeps its deadline. If nothing is owed in it any more, the next one opens as always, with its own full deadline (§6): late shares delivered at the last moment never shorten the time of a seat that submits later. The seat stays folded and penalized and owes nothing after it. Late shares are accepted until the recovery ends — by its cards' accumulators taking the recovered share, or by the `timeout()` that makes a helper an offender — and not after. Nothing is opened between the failure and this transaction, so a seat that withheld on purpose learns nothing by waiting, and delivering late gives exactly the card it withheld. A seat that only lost its connection saves the others the recovery, and no helper's missing recovery shares can then start a new deck.

**Failure.** A helper with recovery shares missing at the deadline is a community offender (§8.4, §8.6): `P_mid`, folded if it was not. Recovery is then no longer available (§8.10): one player left → `Settle`; none → void (§8.6); otherwise a new deck (§9) among the participants that have not failed, the recovered seat excluded. The recovery shares collected so far are dropped.

Why: a dealer who loses a player in the middle of a hand still deals the board from the same deck, and the player's cards stay out of play. A strict hand cannot do that, since only the absent player's key opens the rest of its deck: its new deck has to leave the absent player's cards in (§9). A resilient hand pays for it with the escrow's threshold (§6.13, *price*).

### 8.12 Dynamic penalties

Applies at a table with `dynamicPenalty = α > 0` (§4.1; resilient tables only).

**Liability.** `L = max(P_mid, ⌈α · pot / 100⌉)`, where `pot` is every contribution and dead small blind of the hand (§10.2). The pot does not change in `Reveal`, `Runout` (with its recovery) or `Redeal`, so `L` is the same for the candidates of §6.11 and for the freeze.

**Freeze.** When a contender is an offender at a community card while three or more contenders are in the hand (the failing ones counted; phase B runs in tiers, §6.11) — its shares, its own or its recovery shares, missing at the deadline of its tier — it pays `P_mid` as every community offender (§8.6), and in addition `F = min(L − P_mid, what its bond and stack still hold)` is taken from its bond, then its stack, and held as its **frozen amount**, apart from the penalty pool. Its **withheld cards** are the community cards of the current deck it owed shares for: street `s` in `Reveal[s]`, every unrevealed board card in `Runout` step 1. A folded holder that fails has nothing frozen: it delivers in phase A, before any card can be decoded. Nor has a contender that fails with two contenders in the hand: its failure hands the pot to the other. A seat is penalized at most once per hand, so it has at most one frozen amount; several seats of a hand may each have one.

**Burn or return.** The frozen amount is **burned** (§10.4) if a new deck (§9) replaces one of the withheld cards: when the failure itself starts a new deck (recovery not available, §8.10), or when a later failure does so before the withheld cards are revealed (a helper's, §8.11, or another contender's). This is decided when the new deck starts; the chips are burned at the end of the hand. Otherwise it is **returned** at the end of the hand (§10.5) to the seat's bond and stack, in the amounts taken from each: the withheld cards were revealed from their deck with the shares the others recovered or with its own late shares (§8.11), or the hand ended before they could be (one player left or none, §8.6; a protocol fault, §8.8). The frozen amount is no penalty: it is never shared (§10.4) and no address but its seat ever receives it.

**Why.** A seat can decode a card before it fails only if it still owes a share when every seat outside its ring has delivered: partners tell each other their shares. A folded seat is never in that position (phase A), and with two contenders a failure only hands over the pot. With three or more it is a contender: the designated one, or a partner in an earlier tier that waits while the designated seat is a partner too. Its failure gains a partner something only if a new deck replaces that card: the first failure of a resilient hand is recovered and the same card opens (§8.11). So every failing contender answers for the pot exactly then; if only the designated one did, a ring whose seat was drawn would let a poorer partner fail before it, for `P_mid`. The tiers (§6.11) make the liability collectible: a contender that can still fail when the richest honest contender has delivered covers at least as many quarters of the liability as that contender does. A ring's gain is the pot times the rise of its chances from the new card, less than the pot whatever the stakes: with `α = 100` withholding never pays against an honest contender that covers the liability, and against one that covers `q` quarters of it the ring loses at least `q` quarters (`docs/THREAT_MODEL.md`, residual risk 1). The frozen amount is burned and not shared among the hand's players, since a ring would get its own share of it back (§10.4) and could break a recovery on purpose to share an honest seat's frozen amount; burned, it is nobody's gain. Not covered: an honest contender with little behind — all-in, at the limit — beside which a partner with a bare bond waits in the same tier; and a pot in which no contender covers the liability, where the candidates of §6.11 at least keep the last word among the seats that stake the most. There the bond is the whole stake, which is what the bond rule below is for. An honest contender that loses its connection at a community card pays `P_mid` only, unless its cards go to a new deck, which takes another failure in the hand; while the recovery runs it can still deliver its shares itself (§8.11). That other failure can be deliberate: a folded helper that misses its recovery shares on purpose pays `P_mid` and gets the frozen amount burned, without gaining a chip (§14).

**Bond.** A table with dynamic penalties has `bond ≥ ⌈maxBuyIn / 4⌉` (§4.1). A contender that is all-in holds nothing but its bond, so the bond is what it answers with, and with the default bond of `10·BB` that is a thirtieth of a pot of three buy-ins of `100·BB`. A quarter of the largest buy-in makes it a twelfth of such a pot: a seat that withholds beside an honest all-in loses at least that when a new deck replaces the card. It does not close the case: only a bond near the whole pot would (`docs/THREAT_MODEL.md`, residual risk 1, with the gains measured at several bond sizes), and a bond of that size would keep players from sitting down at all. A table's creator may set a larger bond. The bond is apart from the stack: it limits no bet, and an all-in is always the whole stack; a larger bond only raises what a seat locks at the table (`buyIn + bond`, §4.2), returned when it leaves. Stacks that have grown above `maxBuyIn` make pots the bond covers less of.

---

## 9. New deck after a community failure

A community card is opened only with the shares of all holders of its deck. Once a holder has failed, the cards of that deck that are not yet open can never be opened — unless the hand is resilient and the others recover the failed seat's shares (§8.10, §8.11). In a strict hand, and in a resilient hand when recovery is not available, the participants that have not failed therefore make a **new deck** and open the rest of the board from it, as a dealer would deal on without a player who left the table: every participant that has not failed shuffles it, the folded ones too, so that their cards are left out of it and stay hidden as well. Their hole cards stay those of the first deck: every other participant's share of them was delivered in `DealHole`, so each owner can still show its own hand (§6.8).

The new deck must not contain a card that is on the board or in the hand of a participant that has not failed (a folded hand included, as a dealer never deals the muck again), and the hands must stay hidden. The offenders' hole cards cannot be left out: only an offender's own key opens them, so they stay in the new deck. The exclusion (§9.3) tests, without decrypting anything, whether a card of the new deck equals one of those cards, and burns it unopened if it does.

### 9.1 Generations and holders

- The hand's first deck is generation `deckGen = 0`; its holders are all participants, its key `J = Σ Q_i` (§6.1).
- A community failure (§8.6 step 4) starts generation `deckGen + 1`. Its holders are the holders of the current deck without its offenders: every participant that has not failed in the hand, folded or not, `m` of them in roster order; at least two of them are not folded (§8.6). Its key is `J' = Σ Q_i` over them — their full keys (§1), no new keys; its cards are opened with full-key shares (`P = Q_i`), without the two parts of §6.4 and without recovery (§8.10). If `J' = O` (possible only when one party knows every holder's key, since each key comes with a proof of knowledge), the hand is voided (§8.8).
- The offenders hold no share of the new deck and owe nothing for it. Every holder, folded or not, shuffles it, re-encrypts its hole cards and takes part in the exclusion. A folded holder shuffles for the sake of its own cards: whoever knows the whole order of the new deck learns from a burned candidate (§9.3) which card its target holds, so a deck shuffled by the contenders alone would show a folded holder's card to contenders that pool their permutations.
- Every folded holder is unreleased for the new deck (§6.5): it owes its release, the shares of every community card still empty, in the first phase A after the exclusion (§6.6), and nothing after that. A holder that folds later carries releases like any folded holder.

### 9.2 Hole re-encryption and shuffle

State `Redeal`, in steps.

1. **Re-encryption** (the reveal timeout). Every holder submits `submitReencrypt(holeH1, holeH2, holeProof)`: its two hole cards (deck indices `i` and `i + n`, §6.3) re-encrypted under `J'`, with a re-encryption proof (§2.5) against their first-deck ciphertexts and accumulators. The holders submit in parallel. A holder that misses the step fails before anything is shuffled (§9.4).
2. **Shuffle**, rounds `r = 0 .. m−1`, one per holder in roster order, each under the `Shuffle` timeout. Round `r` is one transaction `submitRedeal(X, Y, proof)` of holder `r`: a shuffle round as §6.2, with the new key `J'` and a deck chain that starts at `D0` (the new deck is a full 52-card deck).

The last round stores the first `K = 5 + 2m` cards of its output deck, the **candidates** `Y_0 .. Y_(K−1)`; the rest of the deck is never used.

### 9.3 Exclusion

**Targets:** the `2m` re-encrypted hole cards of the holders (the folded ones included), and for each card `M_b` already on the board the ciphertext `(O, M_b)`. **Needed:** the number of empty board positions, `5 − |board|`. Candidates are tested in order, in passes; a pass takes the next `q` untested candidates, where `q` is the number still needed minus the candidates already found clean. For candidate `k` and target `t` the contract computes the difference `Δ_kt = Y_k − T_t` (both components).

1. **Blind.** Every holder submits (`submitBlinds`), for every candidate of the pass and every target, `B_kt = (a·Δ1_kt, a·Δ2_kt)` with a fresh secret `a` per pair, and a blinding proof (§2.8). A transaction covers one or more candidates of the pass that the holder has not covered yet, each with all targets; the obligation is fulfilled when all are covered. The contract keeps the sums `S_kt = Σ B_kt` over the holders.
2. **Open.** When every holder has blinded the whole pass: every holder submits (`submitOpenings`) `e_kt = q_i·S1_kt` for every pair of the pass with a share proof (§2.3, `P = Q_i`, `c1 = S1_kt`), again in one or more transactions. The contract keeps `Z_kt = S2_kt − Σ e_kt`.
3. **Result.** When every holder has opened the whole pass: `Z_kt = A·(M_k − M_t)` with `A` the sum of the holders' secrets, so `Z_kt = O` exactly when candidate `k` holds the card of target `t` (unless `A = 0`, probability `1/r`). A candidate with `Z_kt = O` for some target is **burned**; otherwise it is **clean**. Another pass follows while fewer candidates are clean than needed. `K` candidates always suffice: at most `2m + |board|` are burned.

The clean candidates, in candidate order, become the community cards of the empty board positions in board order (flop, turn, river): their ciphertexts replace those of the first deck at the community indices (§6.3), with empty accumulators. Then the hand resumes: `Runout` (step 1) if betting is closed (§7.5), otherwise `Reveal[s]` of the street whose reveal failed. With three or more players left, the designation of §6.11 applies with the new `deckGen`.

What the exclusion reveals: for each tested candidate, whether it equals the card of a target and of which one. A burned candidate is never opened, and every holder shuffled the deck, so nobody short of all holders together knows its card; a clean candidate is a card nobody holds. The blinding sum `A` is uniform as long as one holder is honest, so `Z_kt` for a clean pair is a uniform point that says nothing about either card; a secret `a` shared by two pairs would break this (§2.8).

### 9.4 Failures in `Redeal`

Every holder with an unfulfilled obligation at the deadline (its re-encryption, its shuffle round, or blinds or openings of the current pass) is an offender: penalty `P_mid`, and it folds if it was not folded. Then §8.6 applies: one player left → `Settle`; none → the hand is voided (§8.6); otherwise a new generation starts with the holders that have not failed. A failure in the re-encryption step costs only that step: nothing has been shuffled yet.

### 9.5 Cost

A hand without a failure pays nothing for this section. After a failure: one parallel re-encryption step, one shuffle round per holder (one after the other), then two parallel steps per pass, usually one pass; the folded holders' releases come in the first phase A after it, and the streets run as before. The re-encryption proof costs about as much as a share proof; a blinding proof is one multi-scalar multiplication over `6q` points.

---

## 10. Settlement

### 10.1 Hole cards

Skipped when one non-folded player is left. Otherwise, for each of the two hole cards of every non-folded player: `M = c2 − acc[idx]` → `CardTable`. By then `acc[idx]` holds the shares of all `n` participants, the owner's included: the owner adds its own in `Runout` step 2 (§6.7) or with its reveal at `Showdown` (§6.8). This differs from `DealHole`, where the owner's share is left out of `acc` and the owner subtracts `q_i·c1` locally (§6.4). All revealed cards (board and hands) must be distinct, also when part of the board comes from a new deck (§9.3 excludes the cards in play). A point that is not a card or a repeated card is a protocol fault (§8.8).

### 10.2 Pots

- Contribution = all chips a player put in during the hand, except a dead small blind (below).
- Levels are the distinct contribution amounts of non-folded players, ascending.
- Every participant, folded or not, pays into each level up to the level cap. Chips of a folded player above the highest level go into the highest level.
- Non-folded players with a contribution of at least the level are eligible.
- A level is split equally among the best eligible hands.
- Odd chips of a level go one each to its winners in clockwise order starting after `buttonSeat`.

A level with a single eligible player returns to that player; this is how an uncalled bet comes back.

**Dead blinds.** The posters' dead small blinds (§5 step 7) are not contributions and make no level. They are added to the lowest level and won with it, so they never come back to a poster as an uncalled bet. A hand nobody can win (§8.6) returns them with the contributions.

### 10.3 Hand strength

The best five-card hand out of the seven cards (two hole cards, five board cards), ranked by the standard order: straight flush, four of a kind, full house, flush, straight, three of a kind, two pair, pair, high card; ties within a category are broken by the ranks that define it, then by the side cards. A–2–3–4–5 is the lowest straight; suits never break ties. Equal hands split the pot (§10.2). Implementation: `contracts/src/lib/HandRank.sol` (a score whose integer order is this order).

### 10.4 Penalties and burned chips

**Penalty pool.** A penalty (§8) is taken from the offender when it is charged and held in the hand's penalty pool. It never enters a pot. A frozen amount (§8.12) is not part of the pool.

**Sharing.** At the end of the hand (§10.5), whatever its outcome (settled, cancelled by §8.1 or §8.2, voided by §8.6 or §8.8), the pool is shared equally among the hand's **recipients**: its participants that were not penalized in this hand, folded ones included. Each share is added to the recipient's stack. Odd chips go one each to the recipients in clockwise order starting after `buttonSeat`, as in §10.2. An offender receives nothing from the pool of a hand in which it was penalized, so it loses at least its own penalty (§13 inv. 4).

**Return.** If every participant was penalized in the hand, nobody can receive the pool: each offender gets back exactly what it paid into it, to its bond and stack in the amounts taken from each. Its strike and `sitOutNext` stay (§8.9). Such a hand is a fault, not a choice: any player that could deliver gains by delivering — it would receive the whole pool and, as the last player, the pot — so every participant fails only when their clients fail together (a client bug, an outage of the network or of its endpoints). Nobody in such a hand is owed compensation.

**Burn.** A frozen amount whose withheld cards a new deck replaced (§8.12) is **burned** at the end of the hand (`bank.burn`): it leaves custody and exists no longer, and its tokens stay in the bank backing no chip (§3.1). It must reach no player (§8.12), and there is no other receiver.

**No receiver outside the table.** Every chip a hand holds goes back to a player of that hand — as a pot, a refund, a penalty share, a returned penalty or a returned frozen amount — or is burned. There is no treasury and no fee: no address outside the table, the developers' included, ever receives a chip, so nobody outside the game gains from a player's failure.

**Why the participants of the same hand.** Paying the honest parties out of the deviator's deposit is the penalty rule of Kumaresan, Moran and Bentov, *How to Use Bitcoin to Play Decentralized Poker* (CCS 2015, §3 and Figure 2, §4), and of Bentov, Kumaresan and Miller, *Instantaneous Decentralized Poker* (arXiv:1701.06726); sources in `docs/references/`. Everybody in the hand lost the time and work the failure wasted, folded seats included (they owe releases and recovery shares). Two differences from those papers:
- There every honest party receives a fixed `q` and the violator's deposit covers `(n − 1)·q`. Here the penalty is a fixed table parameter (§4.1) split among the recipients, so each share is the penalty divided by their number. Consequence: a player with `k` of the `n` seats gets `(k − 1)/(n − 1)` of a penalty of one of its seats back (`docs/THREAT_MODEL.md` §5, risk 3).
- There an abort ends the game and returns the deposits. Here the hand goes on without the offender: the players left finish it with a new deck (§9).

No chips are carried between hands. A penalty credited to a later pot could be collected by the offender's opponent, or by a second account of the opponent that joins for it, in the next hand; paying it to the last leaver could be exploited by evicting the offender. The pool is shared only within the hand in which it was charged, among the seats that were dealt into it.

### 10.5 End of hand

In order: stack updates (pots, refunds, then the penalty pool, shared or returned, §10.4; returned frozen amounts to bond and stack, §8.12); position history (§5); strike accounting (§8.9); forced removals; deferred `leaveTable`; seats with `stack = 0`, short `bond`, or `sitOutNext` move to `SittingOut` with `established = false`; state `Idle`. A recipient whose stack the pool raised above 0 is not busted. Bank calls (releases of vacated seats, then the burn) come after all of these (checks-effects-interactions).

---

## 11. Client key derivation (interoperability norm)

All keys derive from a master secret `S` (32 bytes) of the seat **owner**.

**Master secret.** `S = keccak256(sig)`, where `sig` is the 65-byte `r ‖ s ‖ v` encoding (`v ∈ {27, 28}`; clients normalize `v ∈ {0, 1}` and expand 64-byte compact signatures first) of the owner wallet's EIP-712 signature over `MasterKey(string purpose)` with `purpose = "Trust Poker master key v1. Sign this only in the Trust Poker app: the signature unlocks your cards and your session keys."` (exact ASCII string), in the core contract's domain. The wallet shows this text: the signature *is* the master secret, so a page that obtains it can read the owner's cards and use the session keys within the grant (`docs/THREAT_MODEL.md`). ECDSA signatures from standard wallets are deterministic (RFC 6979), so the same wallet re-derives `S` on any device. Clients must request the signature twice on first use and compare; if they differ (some contract wallets), use a random `S` with an encrypted backup instead.

**Derived keys.** `HKDF-SHA256(ikm = S, salt, info)`, 64 bytes of output read as a big-endian integer and reduced modulo the target order; if the result is 0, increment `counter` and repeat.

| Key | `salt` | `info` = `abi.encode(...)` | Order |
|---|---|---|---|
| Hand key `sk` | `"TrustPoker/v2/hand"` | `chainId, core, tableId, handId, seat, owner, counter` | `r` |
| Prepared hand key `sk` (§6.10) | `"TrustPoker/v2/prepared/"` ‖ `F` | `chainId, core, tableId, handId, seat, owner, counter` (`handId` = the prepared hand) | `r` |
| Board key `bk` (§6.1) | `"TrustPoker/v2/board"` | `chainId, core, tableId, handId, seat, owner, counter` | `r` |
| Prepared board key `bk` (§6.10) | `"TrustPoker/v2/prepared-board/"` ‖ `F` | `chainId, core, tableId, handId, seat, owner, counter` (`handId` = the prepared hand) | `r` |
| Seat key `sk_enc` (§4.2) | `"TrustPoker/v2/seat"` | `chainId, core, tableId, 0, seat, owner, counter` | `r` |
| Session key number `k` (secp256k1) | `"TrustPoker/v1/session"` | `chainId, core, 0, k, 0, owner, counter` | secp256k1 `n` |

Types in `abi.encode`: `uint256 chainId, address core, uint256 tableId, uint64 handId, uint8 seat, address owner, uint32 counter` (224 bytes); `counter` starts at 0 and is used only to retry a zero result. Salts are UTF-8 bytes. For session keys the `handId` slot carries the key number `k`. `F` in the prepared-key salts is the participants' fingerprint of §6.10 as lowercase `0x`-hex (66 characters).

- Permutations, re-encryption scalars (§2.4, §2.5), blinding scalars (§2.8), escrow polynomials (§6.13), every random value of a proof and `ρ` come from a CSPRNG, are fresh for every hand, round, pass, pair and escrow, and are never stored. A proof's random values reused across two proofs reveal the witness (`sk`); reused between a proof against `pk` and one against `Q`, they reveal `sk` to whoever holds the board key. The `v2` in the salts of the hand, board, prepared and seat keys keeps them apart from every salt used for keys in another group: the same bytes must never serve two groups.
- `handId` is unique per hand start, so the key of a cancelled hand is never reused. A key prepared for a hand (§6.10) is the prepared hand key or prepared board key for the preparation's participants `F`, never a key of the hand's own `KeyGen`: if the preparation is discarded, or opened again for other participants, the keys the seat submits in that hand are different ones, so one key never serves two participant sets. In particular no board key is ever escrowed to two different sets of recipients: two escrows of one key, one to recipients who do not play the hand, would let those recipients and some players of the hand together rebuild it. The client tells which of the two derivations a hand holds by comparing with the keys on chain.
- Private state is recoverable from `S` and chain data: own cards from `deck_N`, `acc` and `q`; received escrow shares from `KeySubmitted` events and `sk_enc`; the session key itself.
- A new session key (for `setOperator`) uses the next key number `k`.

---

## 12. Transparent parameters (no trusted setup)

Nothing needs a ceremony or a secret: the proofs are Σ-protocols whose soundness rests on the discrete-logarithm problem in `G1` and on keccak256 behaving as a random oracle (Fiat–Shamir), and the only parameters are the group (BLS12-381 `G1`), the constants of this document (`D0`, the transcript tags) and the commitment key of §2.6, which anyone recomputes from public strings. A deployment can be checked from its bytecode alone (the shuffle verifier's commitment key is compared with the recomputed one).

---

## 13. Invariants (mandatory tests)

1. **Chip conservation.** `Σ stack + Σ bond + Σ hand contributions + Σ dead blinds + penalty pool + Σ frozen amounts = Σ lock − Σ release − Σ burn` at all times, and `Σ free + custody` changes only by deposits (claims), withdrawals and burns of lost frozen amounts (§10.4). With `TokenBank`, every chip is backed: the bank's token balance is at least `UNIT · (Σ free + custody)` (§3.1).
2. **No deadlock.** From any reachable state the hand reaches `Idle` through `timeout()` and `settle()` calls alone.
3. **Deadlines cannot be armed externally.** A deadline changes only on a state change, a change of the player to act, the opening of a phase or step (§6, §6.7, §6.8, §9), or the start of a recovery (§8.11).
4. **Failure is never free.** Every offender loses at least `P_pre`, and receives no share of the penalties of a hand in which it was penalized (§10.4).
5. **Folded and busted players receive no chips** from a pot in any settlement. The only exception is the refund of a void (§8.6, §8.8). A share of the penalty pool (§10.4) is no pot chip.
6. **A card is revealed only when `acc` includes every holder of its deck:** all `n` participants for hole cards and the first deck's community cards (in a resilient hand both the hand-key part and the board-key share of each, §6.4; for the recovered seat its recovered share or its own late share, §8.11), the holders of the new deck (every participant that has not failed) for its cards (§9.1).
7. **A share for one's own hole card** is accepted only in `Showdown` and `Runout` step 2.
8. **Hand and board keys are unique** within a hand; `J ≠ O`, and in a resilient hand `Σ bpk_i ≠ O`.
9. **The deck is bound to `D0`:** the first round is accepted only with an input deck whose `DeckHash` is `D0`, and every later round only with the previous round's output deck.
10. **A new deck never repeats a card in play** (§9.3): no community card of a new deck equals a card on the board or a hole card of one of its holders (every participant that has not failed, folded or not), and the exclusion opens no hole card and no burned candidate.
11. **Three attacks on naive table designs do not reproduce:** a pre-armed deadline, a busted seat returning to play, a tagged initial deck.
12. **Funds are released only to the seat owner.** No address but a player is ever credited: there is no treasury, and a burn credits nobody (§10.4). A penalty share or a returned penalty stays in custody on the seat's stack and bond.
13. **Locks initiated by an operator never exceed the grant's `maxLock` in total.**
14. **Every point is valid (§2.7):** a point taken from calldata enters a `G1MSM` (canonical, on the curve, in `G1`) before it is stored, added with `G1ADD` or used in a reveal; points in state were valid when stored. No entry point may store or add a calldata point that skipped this check — `G1ADD` alone would accept points outside `G1` (torsion tagging of cards). A precompile call that does not return the 128 bytes of a point fails the check.
15. **Preparing the next hand never blocks the current one:** it arms no deadline, creates no obligation, moves no chips and changes nothing of the current hand; it is adopted only by `startHand` of the hand it was opened for, with the same participants (seat, owner, seat key), and discarded otherwise (§6.10). An adopted preparation satisfies inv. 8, 9 and 14 like a hand's own key generation and shuffle.
16. **The designated contender is drawn, not chosen** (§6.11): it is a function of the hash of the block that opened the phase and of the hand's data only; it is a non-folded seat, and at a table with dynamic penalties a candidate (a contender with the highest cover, the quarters of `L` its `bond + stack` pays); anyone can fix the draw once block `b` has a successor (`designate`), which does nothing else; its shares are accepted only in the last tier of phase B, every other contender's in an earlier one, at a table with dynamic penalties in ascending order of cover; no folded seat's obligation is in phase B; with fewer than three contenders nobody is designated.
17. **A community failure never splits the pot** (§8.6): it folds the offenders and nobody else; with nobody left the hand is voided; with two or more players left the hand goes on — with the offender's recovered shares on its deck when recovery is available (§8.10), otherwise with a new deck — and their claims, hole cards and contributions are unchanged.
18. **Penalties go only to participants that were not penalized** (§10.4). The pool is 0 whenever the hand is `Idle`. At the end of a hand it is credited, in equal shares (odd chips clockwise after the button), to the stacks of exactly the participants without a penalty in that hand. Only when every participant was penalized does it go back to its payers instead, each exactly what it paid.
19. **The set of open tables is exact** (§4.6): after every transaction it holds each table with at least one seat that is not `Empty`, once, and no other table.
20. **At most one seat is recovered in a hand** (§8.10): only in a resilient hand, only at its first failure, only when exactly one seat fails; recovery shares are accepted only from the other participants, only for the recovered seat's unrevealed community cards of the first deck, and a card takes the recovered share only when every helper's share of it is in, or the recovered seat's own late share instead, never both. A hand of two players, or any hand of a strict table, never has an escrow.
21. **Escrow complaints convict only faulty dealers** (§6.13). A complaint is accepted only if the share decrypted with the proven key (§2.9) differs from the dealer's own commitment `P_ij`; it is accepted only from the recipient, only within its window, and its effect is the cancellation of §8.1/§8.2 (a hand) or the discard of a preparation (no chips move).
22. **A complaint is no decryption oracle.** The base `B` of a complaint proof (§2.9) is always the dealer's board key `bpk_i` read from the contract's state, never a calldata point; and every key that can be such a base is stored only after its key proof under its own seat's `ctx` (§2.2, §6.1, §6.10). So `K = sk_enc_j·bpk_i` is a value the dealer `i` can compute itself, and no complaint reveals `sk_enc_j` times a point of anyone else's choosing.
23. **A frozen amount goes back to its seat or is burned** (§8.12). It exists only at a table with dynamic penalties, only for a contender that failed at a community card with three or more contenders in the hand, at most `L − P_mid` and at most what its bond and stack held; it is burned exactly when a new deck replaced one of its withheld cards, otherwise returned to that seat's bond and stack in the amounts taken; it is never credited to another seat. The sum of frozen amounts is 0 whenever the hand is `Idle`.
24. **No escrow opens a hole card** (§6.4, §6.13). Only board keys are escrowed. A hand-key part `sk_i·c1` is accepted only in `DealHole` and only for the five community cards of the final deck; every share of a hole card, and every share of a new deck's card, is made with a full key. So the other participants of a resilient hand together can open its community cards early and nothing else: what a rebuilt board key leaves on a hole card is still locked by its owner's hand key.
25. **The showdown has an order** (§6.8): no reveal or muck of another seat is accepted before the opener has revealed or mucked, or was mucked by force. A forced muck costs a strike and no chip (§8.5).

---

## 14. Open questions

| Question | Status |
|---|---|
| Storing `deck_N` as a commitment instead of storage | Open |
| Time bank | Open |
| 10 seats | Open (gas at 9 seats: `docs/ARCHITECTURE.md` §10) |
| Hands face up at an all-in, as at live tables (TDA "Face Up for All-Ins"): in `Runout`, releases first (phase A), then the contenders' hole cards, then the board. Safe with two contenders (a seat that withholds a board share only forfeits its claim). With three or more in a strict hand, the designated contender (§6.11) would know every hand and the board before its share, and could fail on purpose so that its losing partner gets a new board (§9) for one `P_mid`; in a resilient hand that needs two failures (§8.10) | Deferred; §6.7 applies |
| In a strict hand the designated contender decodes a community card before anyone else, as does a partner still to submit when every other seat has, and may fail on purpose when the card is bad for a partner, which gives the players left a new deck (`docs/THREAT_MODEL.md`, the last submitter); in a resilient hand that takes a second failure, by the next last submitter. A fair exchange without an honest majority is impossible (Cleve, STOC 1986); options: a penalty near the pot (a bond near the buy-in), shares locked by time (a time-lock puzzle, or a beacon such as drand). Tables with dynamic penalties (§8.12) make every contender that fails answer for up to the whole pot when its card is replaced, and order the contenders by what each can pay (§6.11); left open there when the honest contenders cover little of the liability themselves (an honest contender all-in: a partner with a bare bond waits beside it; the bond floor of §4.1 sets what it loses), and when no contender can cover it (every contender all-in: the bond is the stake). Further options for those pots: a board opened street by street in `Runout`, with a draw per street, so that the last word sees one street and not the whole outcome, at the price of two more rounds in every all-in hand; an escrow threshold below `n − 1`, so that breaking a recovery takes more seats, at the price of fewer seats seeing the board early (§6.13) | Open |
| A folded helper that misses its recovery shares on purpose gets another seat's frozen amount burned for `P_mid`, without gaining a chip (§8.12; a contender that does so has its own amount frozen and burned). Making that helper answer for the liability as well would put the same sum at risk for every folded seat that is away when a recovery starts | Open |

---

## 15. Scenario matrix

Each row is a required test: exactly one test named `test_<ID>_...` in `contracts/test/` (checked by `contracts/script/check-scenarios.sh`). Stage: the implementation stage whose tests cover the scenario. Hand: `S` = a strict hand (a strict table, or two players), `R` = a resilient hand (a resilient table, `n ≥ 3`); a row without it holds for both.

### 15.1 Positions and roster

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| P1 | First hand, 2 ready seats | Lower seat is button/SB, higher is BB | 3 |
| P2 | First hand, 4 ready seats | Button, SB, BB = three lowest seats in order | 4 |
| P3 | Heads-up, consecutive hands | BB alternates | 3 |
| P4 | 3-handed, SB player busts | Next hand: BB advances one seat, dead small blind, button on the previous SB seat | 4 |
| P5 | 3-handed → heads-up | BB advances; other player is SB/button | 4 |
| P6 | Heads-up → third player joins behind the BB | Joins only when `bbSeat` reaches the seat | 4 |
| P7 | One established player plus two newcomers, BB lands on the established one | Rule 3: all ready seats play; fresh-start positions: button, SB, BB on three different seats | 4 |
| P8 | Hand cancelled in `KeyGen` | Next hand has the same `bbSeat` unless that player was the offender | 3 |
| P9 | Blind larger than stack | Player is all-in for the stack; `currentBet = BB` | 3 |
| P10 | Three established players, a newcomer with `postToEnter` the big blind would reach only later | Dealt in at the next `startHand`, positions unchanged; posts `BB` live and `SB` dead (pot `2·SB + 2·BB` with a small blind); acts in seat order and, with no raise, may check; flag cleared, seat established, plays the next hand without posting | 17 |
| P11 | Poster on `sbSeat` or `buttonSeat` (a newcomer on the seat of the last big or small blind) | Not dealt in, flag kept; dealt in by posting once the positions moved on | 17 |
| P12 | `postToEnter(true)` with strikes; poster with `stack < BB + SB`; poster sits out | Rejected; not dealt in (it waits for the big blind or a top-up); flag cleared | 17 |
| P13 | Heads-up plus a poster | Hand of three, the heads-up positions kept (`sbSeat = buttonSeat`); next hand rotates from them | 17 |
| P14 | Poster with the largest contribution at showdown; poster folds; nobody can win | Its dead small blind is in the lowest level: won with the main pot, never returned to the poster; returned with the void when nobody can win | 17 |
| P15 | Hand with a poster cancelled in `KeyGen`; voided by a protocol fault | Both blinds returned to the poster; the poster stays established | 17 |
| P16 | `postToEnter` on the seat the big blind reaches; in a first hand; under rule 3 | That seat is the big blind and posts only it; every ready seat plays and nobody posts; the flags are cleared | 17 |

### 15.2 Betting

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| B1 | Preflop limp around, BB checks | BB gets the option; round completes after BB acts | 3 |
| B2 | Raise below `raiseIncrement`, not all-in | Rejected | 3 |
| B3 | Short all-in raise after a player acted | That player may only call or fold | 3 |
| B4 | Two short all-ins adding up to a full raise | Raising reopens for the earlier actor | 4 |
| B5 | Heads-up: SB all-in from the blind, BB covers | Betting closed on entering `Bet[Preflop]` → `Runout` | 3 |
| B6 | Heads-up: BB all-in for less than SB | Betting closed; SB excess returned by pot rules | 3 |
| B7 | 3-handed: BB all-in short, two players active | `currentBet = BB`; both must match `BB` | 4 |
| B8 | All fold to one player | `Settle`, no cards revealed | 3 |
| B9 | Action timeout facing a bet | Fold; `sitOutNext`; no penalty | 3 |
| B10 | Action timeout with check available | Check | 3 |
| B11 | All-in called, one active player covers | `Runout` | 3 |
| B12 | An action names another hand, street or `currentBet` than the current turn (a delayed call meant for a smaller bet); a muck names another hand | Rejected (§7.2) | 3 |

### 15.3 Settlement

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| T1 | Three all-ins of different size | Three levels; each level to the best eligible hand | 4 |
| T2 | Split pot with an odd chip | Odd chip to the first winner clockwise after the button | 3 |
| T3 | Folded player contributed more than the lowest all-in | Folded chips fill the levels up to their amount | 4 |
| T4 | A penalty in an earlier hand | Shared at the end of that hand (§10.4); the next hand's pot holds the contributions only | 3 |
| T5 | Showdown: one player mucks in heads-up | Other wins without revealing | 3 |
| T6 | Showdown: all reveal | Best hand wins; chips conserved | 3 |
| T7 | A river bet is called; in another hand the river is checked around | The opener is the bettor; the first non-folded seat after the button. Only its reveal or muck is accepted in step 1; step 2 opens after it with its own deadline; the caller mucks unseen and the opener wins | 23 |
| T8 | Three players at the showdown, the opener mucks; heads-up, the opener misses step 1 | Step 2 for the two others; forced muck with a strike, and the other wins without revealing | 23 |

### 15.4 Failures before betting

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| F1 | One player misses `KeyGen` | Cancel; blinds back; `P_pre`; offender sits out | 3 |
| F2 | Shuffler misses the round | Same | 3 |
| F3 | A round whose input deck does not hash to the chain (a changed previous deck, another hand's deck) | Rejected | 16 |
| F5 | One player misses `DealHole` | Cancel; blinds back; `P_deal` | 3 |
| F6 | Duplicate `pk`; `pk = O`; last key with `J = O`; in a resilient hand a board key equal to `O`, to another key of the hand or to the seat's own hand key, or a last one with `Σ bpk_i = O`; `encPk = O` at `join`, or a seat-key proof made for another seat or owner | Transaction rejected | 3 |
| F7 | First shuffle with an input deck other than `deck_0` | Rejected | 3 |
| F8 | Penalties out of order or above the bond at `createTable` | Rejected (§4.1); with all equal, a penalty takes the bond and leaves the stack | 3 |
| F9 | Third strike | Seat vacated at hand end; stack and bond released | 3 |
| F10 | Any submission with a point whose encoding is not canonical, a point off the curve or outside `G1` (deck, proof, key, seat key, escrow commitment, share, re-encrypted hole card, blinded difference), or a proof scalar `≥ r` | Rejected | 16 |
| F11 | Shuffle round whose proof was made for another `J` (valid proof, other hand key) | Rejected | 16 |
| F12 | Shuffle proof copied from another seat's or hand's round (other `ctx`) | Rejected | 16 |
| F13 | Shuffle round with a non-permutation, a substituted card or a wrong re-randomization (a cheating prover), or any proof element changed | Rejected; chain and round unchanged | 16 |
| F14 | Key proof or share proof made for another `ctx`, key, card or share | Rejected | 16 |

### 15.5 Failures after the deal

| ID | Hand | Scenario | Expected | Stage |
|---|---|---|---|---|
| D1 | 2 | Active player misses flop shares | Offender folded, `P_mid`; one player left → `Settle`; opponent wins | 3 |
| D2 | 2 | Both miss flop shares | Both folded, `P_mid` each; nobody can win: the hand is voided and both get their contributions back; nobody can receive the penalties: each gets its own back (`PenaltiesReturned`), the strikes stay | 3 |
| D3 | S, 3 | Folded unreleased player (timeout fold) misses its release on the flop | `P_mid`; the two others make a new deck (§9) and the flop comes from it; the hand goes on and the best hand wins | 21 |
| D4 | S, 3 | Active player misses turn shares, two non-folded remain | Offender folded, `P_mid`; new deck; turn and river from it; betting continues | 21 |
| D5 | S, 3 | All-in player misses its street shares | Folded: it forfeits its claim and its chips stay in the pot; new deck among the other two | 21 |
| D6 | any | Player misses `Showdown` | Forced muck: no penalty, one strike | 3 |
| D7 | any | Three players at the showdown: the opener misses step 1, then both others miss step 2 | The opener is mucked by force; the pot is split between the two others as equal hands (split settle, §8.5); a strike each | 3 |
| D8 | any | All-in player misses `Runout` step 2 (its hole cards) | Forced muck, one strike | 4 |
| D17 | any | Revealed point is not a card | Protocol fault: all contributions returned, no penalties | 3 |

### 15.6 Table and seats

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| S1 | `join` on a private table without a valid signature | Rejected | 5 |
| S2 | Invite signed for another address | Rejected | 5 |
| S3 | `setInviteSigner` then old invite | Rejected | 5 |
| S4 | `leaveTable` during a hand | Deferred to hand end; obligations remain | 5 |
| S5 | `evict` before / after `maxSitOutTime` | Rejected / seat vacated, chips released | 5 |
| S6 | Both players leave after a penalty, the offender last | The penalty was shared at the end of its hand and left with the other player's stack; the last leaver receives its own stack and bond, nothing else | 5 |
| S7 | `topUp` during a hand; above `maxBuyIn` | Rejected | 5 |
| S8 | Busted player | `SittingOut`; cannot `sitIn` with `stack = 0` | 3 |
| S9 | `timeout()` before the deadline | Rejected | 3 |
| S10 | Any share submitted by a non-obligated seat or beyond the obligation | Rejected | 3 |
| S11 | `join` with a valid grant | Funds locked from the owner; owner and operator recorded | 5 |
| S12 | Grant expired, for another table, for another session, revoked, or signed by someone else | `join` rejected | 5 |
| S13 | Grant budget used up across two tables | Second `join` or `topUp` rejected | 5 |
| S14 | Operator leaves | Funds released to the owner, not the operator | 5 |
| S15 | `setOperator` mid-hand | New operator fulfils the pending obligation; old operator rejected | 5 |
| S16 | Operator calls `setOperator` or `revokeGrant` for the owner | Rejected | 5 |
| S17 | Grant signed by an ERC-1271 contract wallet | Accepted | 5 |
| S18 | Owner already seated; second `join` through another session | Rejected | 5 |
| S19 | Private-table invite issued to the owner, `join` sent by the session | Accepted; invite for another owner rejected | 5 |
| S20 | Owner with strikes leaves and rejoins; owner removed at the strike limit rejoins | Strikes kept; after removal the owner rejoins at `strikeLimit − 1` and the next offence removes it (§8.9) | 5 |
| S21 | `createTable` directly; through a valid grant; through a grant that is expired, revoked, for another session, signed by someone else, or for another table id | `host` = caller; `host` = grant owner and `hostOperator` = session, nothing locked; rejected | 19 |
| S22 | `name` of 20 characters of up to 4 bytes each; 21 characters; 81 bytes | Accepted and shown by `tableView`; rejected; rejected | 19 |
| S23 | `maxMediumBots + maxStrongBots` above `maxSeats − 1` at creation or in `setTableRules` | Rejected | 19 |
| S24 | Bots declaring `Medium` join up to `maxMediumBots`, then one more; a `Strong` one with `maxStrongBots = 0`; a `None` player at a full bot quota | Accepted; rejected; rejected; accepted | 19 |
| S25 | A seated bot leaves; another bot of its kind joins | The vacated seat no longer counts: accepted | 19 |
| S26 | `setTableRules` on a private table by `host`, by `hostOperator`, by anyone else; limits lowered below the seated bots | Accepted, event, later joins follow the new limits; accepted; rejected; seated bots stay, the next bot of that kind is rejected | 19 |
| S27 | `setTableRules` or `setInviteSigner` on a public table by its host | Rejected: a public table never changes | 19 |
| S28 | A table is created; a first `join`; a second; the first player leaves; the second leaves; a new `join` | Not in `openTables`; in it once; once; still in it; out of it; in it once again | 20 |
| S29 | The last seat is vacated by a leave executed at the end of a hand, by `evict`, by removal at the strike limit; one table of three leaves | The table leaves the set in that transaction; the other two stay, each once | 20 |
| S30 | `openTables` mid-hand at a private table with changed rules, a seat sitting out and owners in seats 0, 3 and 8; pages of the set, a `start` past the end | The record of §4.6 field by field; the pages together list every open table once; no entries, `total` still right | 20 |
| S31 | `tableInfos` of a public and a private table; with an id of no table | The creation values (`mode` included), `createdBlock` = the block of `createTable`, the current rules; rejected | 20 |

### 15.7 Bank (`TokenBank`, §3.1)

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| U1 | `deposit(amount)` with an allowance | `amount · UNIT` tokens pulled, `amount` chips credited to the caller | 11 |
| U2 | `deposit(0)`, a deposit without allowance, a native transfer to the bank | Rejected | 11 |
| U3 | `withdraw(to, amount)` to an address other than the caller | `to` receives `amount · UNIT`; the caller's free balance drops by `amount` | 11 |
| U4 | `withdraw` above the free balance, to address 0, or to a recipient the token refuses | Rejected; balances unchanged | 11 |
| U5 | A token with transfer hooks re-enters `withdraw` or `deposit` during a transfer | The inner call reverts; the outer call completes; the backing stays exact | 11 |
| U6 | `lock`, `release` or `burn` called by anyone but the core | Rejected | 11 |
| U7 | Join, penalty, settlement and leave at a table of a `TokenBank` core; a hand where both players fail | Chips conserved; token balance = `UNIT · (free + custody)`; the penalty is in the opponent's stack and withdrawn with it; each player of the hand where both failed gets its penalty back; every chip is withdrawn by the players and the bank ends empty | 11 |
| U8 | `burn` by the core | Custody and `totalChips` drop and `totalBurned` grows by the amount; no balance is credited; no token moves: the token balance is `UNIT · (totalChips + totalBurned)` | 24 |
| U9 | Tokens reach the bank without a deposit (a plain transfer) | Credited to nobody: no chip is created, no balance changes, no function moves them; the players withdraw as before | 24 |
| U10 | A call of `treasury()`, `sweep()` or `forfeit(uint256)` on the bank | Rejected: no such function; the only credits are a deposit to its depositor and a release to a seat owner | 24 |
| U11 | `depositWithPermit` with a valid permit; with a permit someone submitted first; with a permit for another amount | Deposited; deposited (the allowance is there); rejected | 13 |
| U12 | Bank deployed with a token address without code, or a token with fewer than 2 decimals | Rejected | 13 |
| U13 | A token that delivers less than the amount pulled (fee on transfer) | Rejected; nothing credited | 13 |

### 15.8 Preparing the next hand (§6.10)

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| N1 | Stable heads-up table; both prepare keys and both rounds during hand `h` | `startHand` enters `DealHole` with the prepared deck; cards decode as dealt; no `KeyGen` or `Shuffle` transaction in hand `h+1` | 15 |
| N2 | 3 seats; keys and round 0 prepared | Hand `h+1` starts in `Shuffle[1]` with the preparation's deck chain; deadline armed by `startHand`; rounds 1 and 2 as usual | 15 |
| N3 | Some keys prepared, others not | Hand `h+1` starts in `KeyGen`; only the missing keys are obligations | 15 |
| N4 | The participant set of `h+1` differs (bust, leave, a new seat, a sit-out) | Preparation discarded; normal `KeyGen`; prepared keys are not keys of the hand | 15 |
| N5 | Same seats, but another owner or seat key took a seat after some submissions | Discarded at `startHand`; before it, a later `submitNextKey` for the new fingerprint opens the preparation again, one for the old fingerprint and a later shuffle submission are rejected | 15 |
| N6 | Preparation calls from a seat outside `P`, during `KeyGen`/`Shuffle`/`DealHole` of `h`, a key with the ctx of another hand, a duplicate key, a round out of turn, a shuffle proof for another `J`, an input deck that does not hash to the preparation's chain | Rejected | 15 |
| N7 | A participant never submits its prepared round | After adoption it is its ordinary round; at the timeout the hand is cancelled and it pays `P_pre` (as F2) | 15 |
| N9 | Resilient table, 3 seats: prepared keys with escrows adopted; a seat fails on the flop of hand `h+1` | Its shares are recovered with the adopted escrows (as V1) | 22 |
| N10 | A preparation exists while hand `h` times out, settles, or is voided | Hand `h` proceeds exactly as without it; invariants hold | 15 |
| N11 | Preparation calls for hand `h+1` after `startHand(h+1)` | Rejected; a preparation for `h+2` opens only in the post-deal states of `h+1` | 15 |
| N12 | A preparation opened more than 10,000 blocks before `startHand` | Discarded; normal `KeyGen` | 15 |

### 15.9 Penalty sharing (§10.4)

| ID | Hand | Scenario | Expected | Stage |
|---|---|---|---|---|
| C1 | 3 | One player misses `KeyGen` | Cancel; its `P_pre` is shared equally by the other two (added to their stacks); event lists both in clockwise order after the button | 18 |
| C2 | 3 | A penalty that does not divide by the number of recipients | Odd chip to the first recipient clockwise after the button | 18 |
| C3 | 3 | One player folds preflop; on the flop an active player misses its shares | The offender's `P_mid` is shared by the folded player and the one left, who also takes the pot (§8.6 step 1) | 18 |
| C4 | 3 | Every participant misses `KeyGen` (n=2 with a pot: D2) | Nobody to share with: each gets its own `P_pre` back (`PenaltiesReturned` lists all three); the strikes stay; nothing burned | 24 |
| C5 | S, 3 | A community offender, then a holder misses its redeal shuffle round | Both penalties go to the one seat never penalized, which also takes the pot; neither offender receives any of them | 21 |
| C6 | S, 3 | A seat fails on the flop, then the new deck reveals a point that is not a card (§8.8) | Contributions refunded; the earlier penalty stands and is shared by the other two | 21 |
| C7 | S, 3 | A timeout-folded seat misses its release (as D3); of the two recipients one asked to leave during the hand, the other loses its whole stack at the showdown | The leaver's share is released with its stack and bond; the other keeps its share and is not busted | 21 |
| C9 | S, 3 | A community offender, then both holders of the new deck miss their re-encryption | Nobody left: voided, contributions back; nobody to share with: each gets back exactly the penalty it paid; the strikes stay | 24 |
| C8 | any | The pool during a hand and in `Idle` | `HandView.penaltyPool` shows the penalties charged so far in the hand; 0 in `Idle`; it never counts towards `pot` | 18 |

### 15.10 New deck after a community failure (§9)

Strict hands; a resilient hand gets a new deck only when recovery is not available (V4, V5, V7).

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| R1 | n=3: an active player misses its flop shares | Offender folded, `P_mid`; `Redeal`: the re-encryption step (both players left at once), two shuffle rounds, one exclusion pass (blind, open); the flop comes from the new deck; betting continues; at the showdown the first deck's hole cards decide | 21 |
| R2 | A new deck rigged so that early candidates hold a holder's hole card and a card on the board | Those candidates are burned unopened, a second pass tests more; the board never repeats a card and never shows a holder's hole card; the exclusion opens no hole card | 21 |
| R3 | A shuffler misses its round, with three players left; with two | Offender folded, `P_mid`; a new deck among the two left; `Settle`, the last player wins | 21 |
| R4 | A holder misses its blinds; in another hand a holder misses its openings | Offender folded, `P_mid`; a new generation among the players left, or `Settle` | 21 |
| R5 | A second community failure after a new deck (n=4) | Generation 2 among the two left; the hand completes | 21 |
| R6 | After a new deck: a holder folds; a holder times out facing a bet | The fold carries releases for the new deck's unrevealed cards; the timed-out holder owes its release in the next phase A | 21 |
| R7 | `Runout` with three all-in players; one misses its board shares | Folded, `P_mid`; new deck among the two; the rest of the board from it; then step 2 and settlement | 21 |
| R8 | A re-encryption of another card or under another key; a blinding proof for other differences; an opening share for another point; any proof element changed | Rejected | 21 |
| R9 | Redeal submissions by a seat that is not a holder (an offender), out of turn, with an input deck other than `deck_0`, with a shuffle proof for the first deck's `J`; a second re-encryption; a re-encryption or a round outside its step; blinds or openings for a candidate outside the pass or already covered | Rejected | 21 |
| R10 | The failure leaves one active player against all-in players (betting closed) | After the exclusion the hand resumes in `Runout`, not `Reveal` | 21 |
| R11 | Blinds and openings of a pass sent one candidate per transaction, at 9 seats with eight holders | Accepted; the open step starts after the last blinds; every transaction under 10M gas | 21 |
| R12 | n=4: a player folds before the flop; an active player misses its flop shares | The folded seat holds the new deck: it re-encrypts its hole cards with the two players left, shuffles in its roster turn, blinds and opens; a candidate rigged to hold its hole card is burned; it releases the new flop in phase A and owes nothing after that; the offender's cards are not targets | 21 |
| R13 | A folded holder misses the re-encryption step | Offender, `P_mid`, stays folded; a new generation without it starts at once with its own re-encryption step (nothing was shuffled); its hole cards are not targets | 21 |
| R14 | One of three players left misses the re-encryption step | Offender, `P_mid`, folded; a new generation among the two left starts at once | 21 |
| R15 | A folded holder of a new deck misses its release in the phase A after the exclusion | Offender, `P_mid`, stays folded; another new deck among the others | 21 |
| R16 | n=4, one player folded before the failure; the two players left pool their permutations of the new deck; in another hand the folded holder misses its shuffle round | The folded holder's round hides the order from them: they cannot tell which card a burned candidate holds; offender, `P_mid`, stays folded, and a new generation starts without it | 23 |

### 15.11 Designated contender (§6.11)

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| L1 | Four non-folded players at a flop reveal | The designated seat is the draw of §6.11 for the block that entered `Reveal` (event, view); phase A: the folded holders' releases, a contender's share rejected; phase B, first tier: the other three, the designated seat's share rejected; last tier: the designated seat alone, with its own deadline | 21 |
| L2 | A contender's share in the block that entered the state (no release owed); a folded holder's release in that block | `DesignationPending`; accepted | 21 |
| L3 | Two non-folded players (heads-up, or after folds) | Nobody designated; phase A the releases, phase B both contenders | 21 |
| L4 | Strict hand: the designated seat misses its tier | Offender folded, `P_mid`; new deck among the others (resilient hand: V3) | 21 |
| L5 | The draw fixed more than 256 blocks after the phase opened | The hash is taken as 0; the same seat in every later call | 21 |
| L6 | All-in players at a `Reveal` | They owe the street's shares like active players, not a release | 21 |
| L7 | Every contender of the first tier waits; `designate` in the block that entered the state; by anyone in the next block; again later; then a contender's share 256 blocks on | `DesignationPending`; the draw of the opening block's hash is fixed and announced, no deadline moves; nothing changes; the same seat is designated | 23 |

### 15.12 Key escrow (§6.13)

| ID | Scenario | Expected | Stage |
|---|---|---|---|
| E1 | R, n=3: a dealer's escrow share to `j` is wrong; `j` complains in `Shuffle` | Dealer offender, `P_pre`; hand cancelled, blinds back | 22 |
| E2 | Complaint about a correct share | Rejected; nothing changes | 22 |
| E3 | Complaint with a key `K` that is not `sk_enc·pk_i` (invalid proof), or a proof for another recipient's seat key | Rejected | 22 |
| E4 | Complaint in `DealHole` before the complainer's own `DealHole` transaction, another participant's still missing; one after the complainer's own transaction; one when every other participant's is in | Dealer offender, `P_deal`, cancel; the other two rejected | 22 |
| E5 | Complaint about a prepared escrow while the preparation is open | Preparation discarded; no penalty; hand `h` unchanged; a later `submitNextKey` opens it again | 22 |
| E6 | Complaint about an adopted prepared escrow in hand `h+1` | As E1 | 22 |
| E7 | `submitKey` in a resilient hand without a board key or an escrow, with arrays of the wrong length, a commitment outside `G1`, a `ct ≥ r` or a board-key proof of the `hand` domain; in a strict hand (strict table, or two players at a resilient table) with a board key or an escrow | Rejected | 22 |
| E8 | Complaint by a seat that is not the share's recipient, about a dealer without escrow (strict hand) or not yet submitted, with an escrow that does not match the stored hash, or outside the window (`Bet` and later, an old hand) | Rejected | 22 |
| E9 | A dealer reuses another dealer's escrow data (its `ct`, or any point) to make an honest recipient complain about its own escrow | The complaint proves `K` against the dealer's own key, so it reveals nothing about the other dealer's shares; a proof for any other base is rejected | 22 |
| E10 | R, n=3: `DealHole` | Every transaction carries the hand-key parts of the five community cards. One without them, with a part for a hole, burn or unused card, or with a part proven for another key is rejected. After the last one a community card opens with board-key shares alone; a share of it made with the full key is rejected | 23 |
| E11 | R, n=3: the two other players decrypt their escrow shares of the third's board key and rebuild it | With it and their own keys they decode the community cards before `Reveal` (the price, §6.13). The third player's hole cards do not decode: what is left on them is `M + sk·c1`, not a card (inv. 24) | 23 |
| E12 | A strict hand: a key submission with a board key; a `DealHole` transaction with hand-key parts | Rejected | 23 |

### 15.13 Recovery (§8.10, §8.11)

| ID | Hand | Scenario | Expected | Stage |
|---|---|---|---|---|
| V1 | R, 3 | A folded unreleased player (timeout fold) misses its release on the flop | Offender, `P_mid`, the recovered seat; the two contenders owe their recovery shares for flop, turn and river in phase B with their flop shares; the flop opens from the first deck; turn and river open with the two others' shares alone; no new deck; the best hand wins | 22 |
| V2 | R, 3 | An active player misses its flop shares in the first tier | Folded, `P_mid`; two contenders left, so the designation lapses; both owe recovery shares in phase B (the formerly designated one also its flop shares); the flop is the first deck's; the hand goes on heads-up | 22 |
| V3 | R, 5 | One player folds preflop; the designated contender of the four others misses its tier on the flop | Folded, `P_mid`; three contenders left: a new designated seat drawn from the block of the timeout; phase A the folded helper's recovery shares, then the two other contenders' in the first tier and the new designated seat's in the last; the flop opens with the first deck's cards | 22 |
| V4 | R, 4 | A recovery is running; a helper misses its recovery shares | Second offender, `P_mid`, folded; no recovery; a new deck among the two players left, without the recovered seat and the helper (their hole cards are no targets); the flop comes from it | 22 |
| V5 | R, 4 | Two players miss the same flop reveal | Both offenders, `P_mid`; no recovery; a new deck among the two others | 22 |
| V6 | R, 3 | An all-in player misses its flop shares | Folded: it forfeits its claim and its chips stay in the pot; `P_mid`; its shares are recovered and the two others go on with the first deck | 22 |
| V7 | R, 4 | A seat recovered on the flop; on the turn another seat misses its shares | Second failure: no recovery; a new deck among the two left; turn and river from it | 22 |
| V8 | S | A hand of two players at a resilient table, also right after a hand of three was cancelled | No escrow: a key with one rejected, without one accepted; a failure on the flop ends in `Settle`, the other wins | 22 |
| V9 | R, 4 | Recovery shares in a hand without a recovery; by an address without a seat in the hand; by the recovered seat; by the designated contender before the last tier (outside the helper's tier); with an escrow that does not match the stored hash; for other cards than the owed ones; with a share proof for another `P` (without `λ_j`, another helper's `P_ij`, the helper's own key); a second time; outside `Reveal` and `Runout` step 1 | Rejected | 22 |
| V10 | R, 9 | Keys with escrows; a seat fails on the flop; eight helpers' recovery shares for five cards | Every transaction under 10M gas | 22 |
| V11 | R, 3 | `Runout` with three all-in players; one misses its board shares | Folded, `P_mid`; recovery; the board completes from the first deck; step 2 and settlement as usual | 22 |
| V12 | R, 3 | An all-in player misses `Runout` step 2; in another hand a player misses `Showdown` | Forced muck, no penalty, no recovery (as D8, D6) | 22 |
| V13 | R, 4 | A folded holder misses its release with two contenders left | Phase A: the other folded seat's recovery shares; phase B: both contenders' flop and recovery shares; the last share of every card comes from a contender | 22 |
| V14 | R, 4 | A contender misses its flop shares in the first tier; while the recovery runs it delivers its own shares of flop, turn and river | The recovery ends: the recovery shares collected are dropped and no helper owes one; the flop opens from the first deck once the others' own shares are in; the seat stays folded with its `P_mid`; turn and river need nothing more from it | 23 |
| V15 | R, 4 | Late shares by a seat other than the recovered one; for some of the cards only; a second time; after a helper's timeout started a new deck; in a hand without a recovery | Rejected | 23 |
| V16 | R, 4 | A contender of the first tier is the recovered seat; the designated contender has not submitted; a helper of the first tier still owes its recovery shares when the recovered seat delivers its late shares just before the tier's deadline | The helper owes nothing; the last tier opens with a full deadline of its own; the designated contender's shares are accepted until it, and the flop opens from the first deck | 23 |

### 15.14 Dynamic penalties (§8.12)

`α` is the table's `dynamicPenalty`.

| ID | Hand | Scenario | Expected | Stage |
|---|---|---|---|---|
| M1 | — | `createTable` with `dynamicPenalty` 0, 50, 75 and 100 at a resilient table; 50 with `mode = Strict`; 25 and 101; `setTableRules` on a private table with dynamic penalties | The first four accepted (0 = off) and reported by `tableInfos`; the others rejected; the host's rules leave `dynamicPenalty` unchanged | 23 |
| M2 | R, 4 | `α = 100`, a flop reveal; every contender's `bond + stack` covers `L` | The designated contender is the draw of §6.11 among all four, as at a table without dynamic penalties | 23 |
| M3 | R, 4 | `α = 100`; one contender is all-in for less than the others and its `bond + stack < L`; the other three cover `L` | The draw is among the three; the short contender submits in the first tier, the two covering contenders not drawn in the second, the designated one in the last | 23 |
| M4 | R, 4 | `α = 100`; no contender covers `L`: every `bond + stack` is below a quarter of it, one of them a chip above the others; in another hand one contender covers two quarters, two cover one and one none | The draw is among all four; the one with two quarters is designated | 23 |
| M5 | R, 4 | The designated contender misses its tier on the flop, the hand's first failure | `P_mid` into the pool and `L − P_mid` frozen (bond first, then stack); recovery; the flop opens from the first deck; at the end of the hand the frozen amount returns to bond and stack as taken, the pool is shared as in C1 | 23 |
| M6 | R, 5 | A folded seat recovered on the flop; on the turn the designated contender misses its tier | No recovery: a new deck; at the end of the hand its frozen amount is burned (`totalBurned` grows by it, no balance does), after the hand is `Idle`; with its bond short it sits out | 23 |
| M7 | R, 5 | One player folded; the designated contender misses its tier on the flop; during the recovery the folded helper misses its recovery shares; in another hand a contender does | A new deck replaces the flop; the designated contender's frozen amount is burned; the folded helper pays `P_mid` only; the contender has its own amount frozen and burned as well | 23 |
| M8 | R, 5 | The designated contender misses its tier on the flop and is recovered, the flop opens; on the turn another contender fails | A new deck for turn and river; the flop's frozen amount is returned; the turn's offender has its own amount frozen and burned | 23 |
| M9 | R, 4 | `L − P_mid` above what a failing contender's bond holds after `P_mid`; above its bond and stack together | The rest from its stack; never more than it holds; a return goes back to bond and stack as taken | 23 |
| M10 | R, 3 | `Runout` with three all-in players, none covering `L`; the designated contender misses its board shares | Frozen: what its bond holds after `P_mid`; recovery; the board completes from the first deck; returned at settlement | 23 |
| M11 | R, 4 | A frozen amount, then a protocol fault in the same reveal; a frozen amount lost by a new deck, then a protocol fault in it | Returned; still burned | 23 |
| M12 | R, 4 | `α = 100`: a folded holder's missed release, a folded helper's missed recovery shares, a contender's failure with two contenders in the hand, a hand of two players; and a contender's failure at a table without dynamic penalties | `P_mid` only, nothing frozen; designations as in §6.11 | 23 |
| M13 | R, 9 | `α = 100`: a designation among candidates, a freeze, a recovery, and the return at settlement | Every transaction under 10M gas | 23 |
| M14 | R, 5 | The designated contender misses its tier on the flop and delivers its shares late while the recovery runs; a helper sends no recovery shares | The recovery ends and the helper owes nothing; the flop opens from the first deck; the frozen amount is returned at the end of the hand | 23 |
| M15 | R, 6 | `α = 100`, a flop reveal: a timeout-folded holder and five contenders that cover 0, 2, 2, 4 and 4 quarters of `L` | Phase A: the release. Phase B in four tiers, each with its own deadline: the contender with cover 0; the two with cover 2, in any order; the covering contender not drawn; the designated one. A share outside its tier is rejected | 23 |
| M16 | R, 4 | A contender of an earlier tier misses its flop shares, the hand's first failure | `P_mid` into the pool and `min(L − P_mid, what it holds)` frozen; recovery, the tiers opened again among the three left; the flop opens from the first deck; the amount is returned at the end of the hand | 23 |
| M17 | R, 5 | One player folded. The designated contender and a contender of the tier before it wait until the others of that tier have delivered; that contender misses its shares; the folded helper then misses its recovery shares | A new deck replaces the flop; the contender's frozen amount is burned; the folded helper pays `P_mid` only; the designated contender, which missed nothing, pays nothing | 23 |
| M18 | R, 4 | Two contenders of one tier miss the same flop reveal with four contenders; with three | Both have an amount frozen. Four: no recovery, a new deck among the two left, both amounts burned. Three: one player left, `Settle`, both amounts returned | 23 |
| M19 | — | `createTable` with `dynamicPenalty = 100`, `maxBuyIn = 100·BB`: `bond` 0; `25·BB`; `24·BB`; `60·BB`; `maxBuyIn = 30·BB` and `bond` 0; the same values with `dynamicPenalty = 0` | Resolved to `25·BB`; accepted; rejected; accepted; resolved to `10·BB`. Without dynamic penalties: `10·BB`, and every value from `P_mid` up accepted | 23 |

---

## 16. Changes

### v2.4 → v2.5

Precompile answers are checked, and the text is corrected where it differed from the contracts. No change of the ABI, of a proof format or of what a client does; on a network with the EIP-2537 precompiles nothing a correct call does changes.

Why: a call to an address without code succeeds and returns nothing. The verifiers read the result of `G1MSM` from fresh memory, so on a network without that precompile the result read as the identity and every proof verified. Requiring the 128 bytes of the answer makes a missing precompile fail closed.

| # | Area | Change |
|---|---|---|
| 1 | §2.7, §13 | A `G1MSM` or `G1ADD` call counts only if it succeeds and returns 128 bytes; inv. 14 extended |
| 2 | §2.4 | The bytes absorbed before `β` named: the 158 scalars in the order of the proof encoding |
| 3 | §2.6, §3, §12 | The shuffle verifier derives its commitment key in its constructor; `CardTable` is a search with an exact comparison, no hash |
| 4 | §1 | Operator consents listed among the typed signatures |
| 5 | §4.6 | Only a seat that takes part in a hand is never vacated during it |
| 6 | §15 | Subsections numbered without a gap (15.9–15.14) |

### v2.3 → v2.4

No treasury. A penalty nobody can receive goes back to its payers and a lost frozen amount is burned, so no address outside a table ever receives a chip. Breaking change: new bank and core (`IBank.burn` replaces `forfeit`; `treasury()`, `totalForfeited()` and `sweep()` are gone; event `PenaltiesReturned`; `FrozenSettled.burned` and `HandPlayerView.frozenBurned` rename `forfeited` and `frozenForfeit`).

Why: the treasury was an address held by the developer that received the penalties of hands in which every participant failed, the frozen amounts a new deck made lost, and tokens sent to the bank without a deposit. Whoever publishes the client, picks its default endpoints and runs bots should gain nothing from players' failures, and a player should not have to trust that party to pay anything back. A hand in which every participant fails is a fault, since any player that could deliver gains by delivering, so its penalties go back. A frozen amount must reach no player of the hand (a ring would get part of it back), so it is burned. Tokens sent without a deposit stay in the bank.

| # | Area | Change |
|---|---|---|
| 1 | §3, §3.1 | `IBank.burn` instead of `forfeit`: chips leave custody and `totalChips`, no balance is credited, `totalBurned` counts them; no treasury and no `sweep`; tokens sent without a deposit stay in the bank. No receiver of chips other than the players |
| 2 | §10.4, §10.5 | A pool nobody can receive (every participant penalized) goes back to its payers, each what it paid, to bond and stack as taken (`PenaltiesReturned`); strikes stay |
| 3 | §8.12, §10.4 | A frozen amount a new deck made lost is burned |
| 4 | §13, §14 | Inv. 1, 12, 18, 23 restated; the broken-recovery question restated |
| 5 | §15 | New C9; D2, C1, C4, U5–U10, M6–M8, M11, M17, M18 adjusted |

### v2.2 → v2.3

Dynamic penalties, a board key, and the failure rules around them. Breaking change: new core, new ABI (`TableParams`, `tableInfos`, key and `DealHole` submissions), new shuffle proof format (tag `TrustPoker/v3/shuffle`).

**Dynamic penalties**, a table switch. A contender that has not submitted when the others have decodes a community card before it may fail; with a partner in the pot, a failure that gets that card replaced by a new deck can be worth far more than `P_mid`. At a table with dynamic penalties the contenders submit in the order of what they can answer for, the last word goes to a seat that can answer for a set share of the pot (50, 75 or 100 %), and a failing contender has that amount frozen: returned if its cards open from the same deck, forfeited to the treasury if a new deck replaces them. Off by default; a table without it draws the designated contender as in v2.2.

**Board key.** A resilient hand escrowed the hand key, so all other players together could read a player's hole cards and the whole deck; at three seats that took two players. Now a resilient hand has two keys per player and escrows only the board key: every card is encrypted under both, the hand-key part of the five community cards is delivered in `DealHole`, and the rest of the hand opens them with board-key shares. All other players together can still see the board early, the price of a recovery, and nothing else.

**Failures.** A recovered seat may deliver its own shares late. A hand in which every player left fails at once is voided instead of losing its pot to the treasury. Every holder shuffles a new deck, folded or not, so that contenders cannot read a folded holder's card off a burned candidate. Anyone can fix the designation, which the designated seat itself could not do. The showdown has an order, and a missed reveal costs a strike. The shuffle proof drops a commitment and two scalars that carry nothing with `m = 1`.

| # | Area | Change |
|---|---|---|
| 1 | §4.1, §4.6, §8.12 | Table parameter `dynamicPenalty` (0 = off, 50, 75 or 100), resilient tables only, fixed at creation; `tableInfos` reports it. With it the bond is at least a quarter of `maxBuyIn` |
| 2 | §6, §6.6, §6.7, §6.11 | Folded holders always deliver in phase A, before every contender. With three or more contenders phase B runs in tiers, the designated contender alone in the last; at a table with dynamic penalties one tier per cover (the quarters of the liability a contender's bond and stack pay), the lowest first, and the candidates of the draw are the contenders with the highest cover. `designate(tableId)`, callable by anyone, fixes a pending draw |
| 3 | §8, §8.6, §8.8, §8.12 | The liability `L`; the frozen amount of a contender that fails at a community card with three or more contenders in the hand, its forfeit or return |
| 4 | §10.4, §10.5 | Frozen amounts are outside the penalty pool; forfeited to the treasury or returned at the end of the hand |
| 5 | §1, §2.2, §2.3, §2.5, §2.7, §2.9, §6.1, §6.3, §6.4, §6.6, §6.10, §6.13, §8.11, §9, §11 | Board key `bk_i` and full key `Q_i` in resilient hands: `J = Σ Q_i`; the board key has the `escrow`-domain proof and the escrow (pad, commitments, hash and complaint base use `bpk_i`); `DealHole` carries the hand-key parts of the community cards; first-deck community cards open with board-key shares; hole cards, re-encryption, exclusion and a new deck's cards use the full key; derivation of the board keys |
| 6 | §8.11, §6.6 | Late shares of the recovered seat end its recovery |
| 7 | §8.6, §8.8, §9.4, §10.2, §10.4, §3 | No player left after a community failure: the hand is voided (contributions and dead blinds returned, penalties stand); a pot is never forfeited |
| 8 | §9.1, §9.2, §9.3 | Every holder shuffles a new deck, the folded ones too |
| 9 | §6.8, §8.5, §8.9, §4.4 | Showdown in two steps: the opener (the last raiser of the river, else the first seat after the button), then the others. A forced muck counts a strike |
| 10 | §2.4 | Shuffle proof without `c_b0`, `b̂`, `ŝ` and their equation: 8 points and 158 scalars (6,080 bytes), five equations, tag `TrustPoker/v3/shuffle` |
| 11 | §13, §14 | Inv. 1, 3, 5, 6, 8, 16, 17, 20, 22 restated; new inv. 23–25; the last-submitter question restated, with further options; a recovery broken on purpose is open |
| 12 | §15 | New M1–M19, E10–E12, V14–V16, T7–T8, L7, R16; F6, D2, D6–D8, P14, U7, E7, R9, R12, L1, L2, L4, V2, V3, V9 adjusted |

### v2.1 → v2.2

Resilient tables again, as the default. With only a new deck after a failure, the failed player's hole cards cannot be left out of it (only its own key opens them), so a card of a player who left can come back on the board, which no dealer would allow. A resilient table escrows every hand key with the other players (threshold `n − 1`, as up to v1.6): when one seat fails, the others supply its shares and the board comes from the hand's own deck. The price is that all other players together can open a player's cards. Unlike v1.6 there is no `FailSettle`: the recovered seat folds like any offender, and a failure that cannot be recovered (a second one) gives a new deck as in v2.1. A designated contender that fails on purpose now changes no card in a resilient hand. Strict tables keep the v2.1 rules. Breaking change: new core, new ABI.

| # | Area | Change |
|---|---|---|
| 1 | §1, §2.2, §2.3, §2.7, §2.9 | Sharing points and seat keys; `seat` and `escrow` proof domains; key proofs validate escrow commitments; recovery shares as share proofs for `λ_j·P_ij`; the escrow complaint proof (tag `TrustPoker/v2/complaint`) |
| 2 | §4.1, §4.2, §4.4, §4.6 | Table parameter `mode` (`Resilient` by default, or `Strict`); `join` takes the seat key `encPk` with a `seat`-domain key proof; recovery shares use the reveal timeout; `tableInfos` reports `mode` |
| 3 | §6, §6.1, §6.4, §6.10, §6.11, §6.13 | Key escrow in resilient hands (`KeyGen` and preparation), escrow complaints; recovery obligations in the phases; the designation after a recovery starts; preparation fingerprint with the seat key |
| 4 | §8.4, §8.6, §8.10, §8.11, §9 | The first community failure of a resilient hand, with one offender, is recovered on the same deck; otherwise, and in strict hands, a new deck |
| 5 | §11 | Seat-key derivation; no hand key escrowed twice |
| 6 | §13, §14 | Inv. 3, 6, 15, 17 restated; new inv. 20–22; open questions restated for resilient hands |
| 7 | §15 | Hand column; D3–D5, C5–C7, L4 strict; F6, F10, N5, S31 adjusted; new N9, E1–E9, V1–V13 |

### v2.0 → v2.1

Folded hands out of the new deck. In v2.0 only the players left in the pot held a new deck, so the folded hands were not excluded and could come back on the board: a dealer never deals the muck again, and a folded player could see its own card turn up. Only a folded player's own key still locks its hole cards (every other share was delivered in `DealHole`), so it has to take part: it holds the new deck for the re-encryption and the exclusion, and releases its community cards at once. It does not shuffle: one honest shuffler among the players left makes the deck random. The re-encryption moves out of the shuffle rounds into a first step that all holders run in parallel, so an absent holder costs that step only. The offenders' cards still cannot be excluded.

| # | Area | Change |
|---|---|---|
| 1 | §1 notation, §6 holders, §9.1 | A new deck's holders are the current deck's holders without its offenders: the folded participants stay holders. Its shufflers are the holders that are not folded. A new deck makes every folded holder unreleased |
| 2 | §4.4, §9.2 | `Redeal` starts with the re-encryption step (`submitReencrypt`, every holder in parallel, reveal timeout); `submitRedeal` is a shuffle round only, by the shufflers |
| 3 | §8.6, §8.7, §9.4 | A folded holder that fails pays `P_mid` and stays folded; a failure in the re-encryption step costs only that step |
| 4 | §9.3, §13 inv. 6, 10 | The targets include the folded holders' hole cards; `K = 5 + 2m` counts every holder |
| 5 | §15 | R1, R3, R6, R9 adjusted; new R12–R15 |

### v1.6 → v2.0

Failures without `FailSettle`. A strict hand ended a community failure in `FailSettle`, which treated the remaining hands as equal, so a seat could fail on purpose to protect a partner's chips: blind, after the partner's bad all-in was called (a free bluff), or knowing the card when it submitted the last share. A resilient hand avoided the split once per hand, at the price of a key escrow that all other players together could open. Now the offender only folds and the players left finish the hand with a new deck, so a failure before a card is decoded protects nobody; the last share of a community card comes from a contender drawn from a block hash. The designated contender can still fail after decoding a card (§14, open). Breaking change: new core, new ABI, new proof tags.

| # | Area | Change |
|---|---|---|
| 1 | §1, §4.1, §4.2, §4.6, §5, §11 | No table mode, no seat key: `join` takes neither `encPk` nor a key proof; `tableInfos` and the views carry no mode; the hand has no mode; the `seat` and `escrow` proof domains and the seat-key derivation are gone |
| 2 | §2.3 | Share proofs without `λ` (tag `TrustPoker/v3/shares`); the same proof opens blinded differences |
| 3 | §2.5, §2.8 | New proofs: hole re-encryption under a new deck's key; blinded differences. The escrow-complaint proof is gone |
| 4 | §4.4 | No recovery timeout; `Redeal` rounds use the shuffle timeout, the exclusion steps the reveal timeout |
| 5 | §6 | Holders of a deck; contenders are the non-folded seats, and all-in players owe each street's shares like active ones (release only for folded holders); phases with a designated contender when three or more are left (§6.11); state `Redeal` (§6.12) |
| 6 | §6.10 | Preparation without escrow and complaints; fingerprint of `(seat, owner)` |
| 7 | §8 | Community failure: offenders fold (all-in ones too) and pay `P_mid`; one left → `Settle`, none → forfeit, otherwise a new deck. Hole failure: forced muck; all failing → split settle. Recovery and `FailSettle` removed |
| 8 | §9 | Resilient mode replaced by the new deck: generations and holders, shuffle with hole re-encryption, exclusion by blinded differences, resumption, failures |
| 9 | §10, §13, §14 | Hole cards at settlement without recovery; penalties without `FailSettle`; inv. 3, 6, 7 adjusted, inv. 10, 16, 17 replaced (new deck, designation, no split); open question: the designated contender |
| 10 | §15 | D3–D5, C5–C7 rewritten; D9–D16, D18, D19, E1–E9, N9 removed; new R1–R11, L1–L6 |

### v1.5 → v1.6

Lobby views. A lobby found tables by reading `TableCreated` and `SeatLeft` logs from the deployment's first block and then read the full `tableView` and `handView` of every table ever created, every few seconds: the first load grew with the age of the deployment (about 520 log requests after a month of one-second blocks) and every refresh with the number of tables, including abandoned ones and any an attacker creates for a fraction of a cent. The core now keeps the set of tables where someone sits and serves it in a compact form; a lobby needs one call per refresh, whatever the age of the deployment and however many empty tables exist. Closing tables on chain was considered and rejected: an empty table holds no chips and no obligations, so there is nothing to close, and a closed table would break the invite links of private tables. Nothing here touches the hand, the chips or the proofs.

| # | Area | Change |
|---|---|---|
| 1 | §4.1 | A table records `createdBlock` |
| 2 | §4.6 | The set of open tables; views `openTables(start, count)` (compact records) and `tableInfos(ids)` |
| 3 | §13 | Inv. 19: the set of open tables is exact |
| 4 | §15 | Scenarios S28–S31 |

### v1.4 → v1.5

Table profile and bot declaration. Players see who created a table, its name, and whether bots and chat are allowed there before they sit down; bot programs that honour the rules declare themselves, and the core enforces each table's limits for them. Nothing here touches the hand, the chips or the proofs.

| # | Area | Change |
|---|---|---|
| 1 | §4.1 | `host` is recorded for every table (was: private tables only), as the grant owner when `createTable` is sent with a session grant; `hostOperator` is the caller. New parameters `name` (≤ 20 characters, ≤ 80 bytes), `maxMediumBots`, `maxStrongBots` (sum ≤ `maxSeats − 1`) and `chat` |
| 2 | §4.1, §4.3 | A public table never changes after creation; the host's rights (`setInviteSigner`, new `setTableRules`) exist only on a private table and belong to `host` and `hostOperator` |
| 3 | §4.2 | `join` takes `botKind` (`None`, `Medium`, `Strong`); a declared bot is rejected when its kind's limit is reached; the seat keeps the kind |
| 4 | §15 | Scenarios S21–S27 |

### v1.3 → v1.4

Penalty sharing. Penalties compensate the players whose hand was disrupted instead of going to the treasury, the standard rule of the decentralized-poker literature (Kumaresan–Moran–Bentov, CCS 2015; §10.4). The treasury holder no longer gains from other players' failures, apart from the rare case where nobody can receive (`docs/THREAT_MODEL.md` risk 16). The fixed table penalty is split equally instead of the papers' fixed compensation for each honest player (that needs a bond of `(seats − 1)` times the compensation); the cost is that colluding seats get part of a partner's penalty back (risk 3).

| # | Area | Change |
|---|---|---|
| 1 | §8, §10.4 | A penalty is held in the hand's penalty pool when charged; at the end of the hand the pool is shared equally among the participants not penalized in it (odd chips clockwise after the button); forfeited only when every participant was penalized |
| 2 | §8.8, §10.5 | A void keeps the penalties charged earlier in the hand and shares them; sharing is a stack update before the sit-out checks |
| 3 | §3 | The treasury receives only penalties nobody can receive and pots nobody can win |
| 4 | §13 | Inv. 1 counts the pool; inv. 4, 5 and 12 restated; new inv. 18 |
| 5 | §15 | T4, D2, S6, U7 updated; scenarios C1–C8 |

### v1.2 → v1.3

Editorial correction from an independent review (2026-12-02). The contracts already behaved as the corrected text says and were not changed.

| # | Area | Change |
|---|---|---|
| 1 | §10.1 | Hole cards at settlement: `M = c2 − acc[idx]`. The former `M = c2 − acc[idx] − ownerShare` subtracted the owner's share a second time, since `acc[idx]` already includes it then (`Runout` step 2, `revealHole`, or recovery); the subtraction belongs only to the owner's local decryption in `DealHole` (§6.4) |

### v1.1 → v1.2

Posting to enter. A newcomer or a player back from sitting out waited for the big blind, up to an orbit; now it may post both blinds and be dealt in at the next hand. The cryptography is untouched: the roster is fixed at `startHand` as before and nothing in key generation, the shuffle or the escrow depends on how a seat entered.

| # | Area | Change |
|---|---|---|
| 1 | §4.2 | Seat flag `postToEnter` and the operation `postToEnter(on)` (requires `strikes = 0`; cleared when the seat is dealt in or sits out) |
| 2 | §5 | Rule 5a: posters join the participants after the positions are set and move none of them; not on `sbSeat` or `buttonSeat`, not with strikes, only with `stack ≥ BB + SB`. Step 7: a poster posts the big blind live and the small blind dead. The deviation from live poker is restated; a cancelled or voided hand returns dead blinds and leaves posters established |
| 3 | §8.1, §8.8, §10.2 | Dead blinds return with the blinds on a cancel or void; otherwise they go into the lowest pot level and never come back as an uncalled bet |
| 4 | §13 inv. 1, §14 | Chip conservation counts dead blinds; the open question "posting out of turn" is closed |
| 5 | §15.1 | Scenarios P10–P16 |

### v1.0 → v1.1

Findings of an independent security review of v1.0 (2026-12-01).

| # | Area | Change |
|---|---|---|
| 1 | §2.5, §9.1, §13 inv. 17 | Critical: an escrow complaint was a decryption oracle on the recipient's seat key (a dealer could choose `R_ij` as another dealer's, and the complaint published `sk_enc_j·R_ij`). The escrow has no `R` any more: `K_ij = sk_i·encPk_j`, the complaint proves `K` against the dealer's key `pk_i` from the contract's state; the escrow is `(A, ct)` and `escrowHash = keccak256(abi.encode(pk_i, A, ct))`; the pad binds `pk_i` and the commitments. Scenario E9 |
| 2 | §9.1 | A recipient's client sends its `DealHole` shares, which end its complaint window, only after it has checked every escrow addressed to it, with their hashes confirmed by independent endpoints; a client does not prepare again a hand whose preparation a complaint discarded |
| 3 | §6.10 | A seat may escrow the same prepared key again after a discard (the client always did); the threshold argument is stated |
| 4 | §6.4, §9.1, §15 E4 | Re-review: a `DealHole` complaint is accepted only while another participant's `DealHole` shares are missing too; before, the last recipient to deliver could read its hole cards and, holding a wrong share, cancel a hand it did not like at the dealer's expense |
| 5 | §13 inv. 17 | Re-review: the invariant behind row 1 is stated; a regression test covers the attack on the preparation path |

### v0.20 → v1.0

Transparent Σ-protocols over BLS12-381 replace Groth16 over BN254 and ElGamal on BabyJubJub. Why: the Groth16 keys needed a trusted setup (the beta keys had one private contribution), and BN254 gives at most about 100 bits of security against the exTNFS attacks, where BLS12-381 is the IETF's 128-bit choice (draft-irtf-cfrg-pairing-friendly-curves). Σ-protocols need no setup and no proving key, and proving is faster (a shuffle round about 0.2 s in a browser instead of 1.6 s); a shuffle round costs more gas (about 2.4M instead of 0.6M), which the beta network makes negligible. The game — states, betting, phases, deadlines, penalties, treasury, preparation of the next hand — is unchanged.

| # | Area | Change |
|---|---|---|
| 1 | §1 | Group `G1` of BLS12-381 (order `r`), EIP-2537 point encoding and the 4-word `Point`; decks as `Point[104]`; `DeckHash` (keccak256) and `D0` replace Poseidon `DeckCommit` and `C0`; `ctx` is a full 32-byte hash |
| 2 | §2 | Proofs: Fiat–Shamir transcript and batch check; Schnorr key proof; batched Chaum–Pedersen share proof (any number of cards, no `K` sizes); Bayer–Groth shuffle argument (`m = 1`, `n = 52`) replacing the mask and apply proofs; complaint proof; transparent commitment key (RFC 9380); validity of points and scalars |
| 3 | §3 | Two verifier contracts instead of one per circuit; `CardTable` keyed by point hash |
| 4 | §6.1, §6.2 | Keys with Schnorr proofs; a round re-supplies its input deck and is checked against the deck chain; the deck-commitment circuit, `maskCommit`, field checks and the data-availability fault (`reportDAFault`) are removed |
| 5 | §6.10 | Prepared rounds against the preparation's chain; complaints about prepared escrows discard the preparation |
| 6 | §9.1 | Key escrow: Feldman commitments and hashed-ElGamal encryption to the seat keys, enforced by complaints with a Chaum–Pedersen proof instead of the `key_escrow` circuit (v1.1 changed the ephemeral key, see above) |
| 7 | §9.2 | Recovery shares with share proofs against `P_ij` computed from the commitments; `λ_j` mod `r` |
| 8 | §11 | Keys mod `r`; salts of hand, prepared and seat keys `v2` |
| 9 | §12 | Trusted setup replaced by transparent parameters |
| 10 | §13 | Invariants 9 and 14 restated; invariant 16 |
| 11 | §15 | F3, F4, F7, F10–F14, N6, N8 restated or removed; scenarios E1–E8 |
