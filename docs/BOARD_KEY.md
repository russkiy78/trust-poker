# Trust Poker — Board key: security argument

Applies to `docs/PROTOCOL.md` v2.4, resilient hands (§6.1, §6.4, §6.13). "§N" points to the protocol; "section N" points to this document. Threats, client rules and residual risks are in `docs/THREAT_MODEL.md`.

A resilient hand gives every player two keys. Every card is encrypted under both; only the board key is escrowed with the other players. This document argues what follows from that: the escrow never opens a hole card, what it does open, and why a card opened in two parts is still the right card.

It is an argument from the protocol's stated assumptions, with each reduction sketched and the conditions it needs listed. It is not a game-based proof written out in full: section 3 says what it takes as given, section 9 what it requires of an implementation, and section 12 what lies outside it.

---

## 1. Claims

`v` is any honest participant of a resilient hand of `n ≥ 3` players.

| # | Claim | Against | Section |
|---|---|---|---|
| C1 | **Hole cards.** The other participants learn nothing about `v`'s hole cards that a strict hand would not show them | Any number of colluding participants, all `n − 1` others included | 5 |
| C2 | **Board.** A community card of the first deck stays hidden until its street | At most `n − 2` colluding participants | 6.1 |
| C3 | **The price.** All `n − 1` other participants together can open the five community cards of the first deck once `DealHole` is complete, and nothing else: no hole card, no burn or unused card, no card of a new deck | — | 6.2 |
| C4 | **Correct opening.** Every card that opens is the plaintext of its ciphertext, and a recovered share is exactly the failed seat's share | Any number of colluding participants | 7 |
| C5 | **Keys.** A hand key and a board key are independent secrets; no key serves two hands or two sets of recipients | — | 8 |

## 2. Construction

Notation as in §1 of the protocol. In a resilient hand, player `i` has:

- a **hand key** `sk_i`, `pk_i = sk_i·G`, and a **board key** `bk_i`, `bpk_i = bk_i·G`, each with its own proof of knowledge (§2.2, domains `hand` and `escrow`);
- the **full key** `q_i = sk_i + bk_i`, `Q_i = pk_i + bpk_i`. The deck is encrypted under `J = Σ Q_i`.

A decryption share for a ciphertext `(c1, c2)` is `q_i·c1`. It is delivered in one piece or in two:

| Card | What player `i` delivers | When | Proven against |
|---|---|---|---|
| Hole card of another player | `q_i·c1` | `DealHole` | `Q_i` |
| Community card of the first deck | **hand-key part** `sk_i·c1` | `DealHole` | `pk_i` |
| | **board-key share** `bk_i·c1` | the card's street | `bpk_i` |
| Own hole card | `q_i·c1` | showdown, by choice | `Q_i` |
| Card of a new deck (§9), exclusion opening | `q_i·X` | `Redeal`, the card's street | `Q_i` |

After `DealHole` a community card of the first deck is `c2 − Σ sk_i·c1 = M + Σ bk_i·c1`: locked by the board keys alone. Each `bk_i` is shared among the other `n − 1` participants with threshold `n − 1` (Feldman, shares encrypted to seat keys, §6.13). If one seat fails, the others supply `bk_i·c1` for the community cards (§8.11).

## 3. Setting and assumptions

**Adversary.** It controls a set `C` of the hand's participants, reads everything on chain, and in every step sends its own transactions after seeing the honest ones. It may deviate from the protocol in any way the contract accepts. The honest participants `H` run a client that follows the protocol and the client rules of `docs/THREAT_MODEL.md` section 4.5.

**Assumptions.**

- **A1.** The decisional Diffie–Hellman problem is hard in `G1` of BLS12-381 (`docs/THREAT_MODEL.md`, assumption 1). The curve has a pairing, so this is the assumption that no efficient map leads from `G1` to `G2`; the whole protocol's ElGamal encryption already rests on it.
- **A2.** keccak256 is a random oracle where the protocol uses it as one (Fiat–Shamir challenges, the escrow pad). Every proof of §2 is then zero-knowledge (its transcript can be produced without the witness) and a proof of knowledge.
- **A3.** HKDF-SHA256 with different salts yields independent keys (§11).
- **A4. The strict hand.** In a strict hand, a participant that shuffles honestly keeps its hole cards secret from all other participants together (`docs/THREAT_MODEL.md`, assumptions 2 and 4). This is the protocol's base property; it is taken as given here, and C1 is shown relative to it.

## 4. What an honest seat publishes

Everything that depends on a secret of an honest seat `v`, by step. `X` stands for the point the secret is multiplied with.

| # | Step | Value | Secret | Where `X` comes from |
|---|---|---|---|---|
| 1 | `KeyGen`, preparation | `pk_v`, key proof | `sk_v` | — |
| 2 | `KeyGen`, preparation | `bpk_v`, key proof | `bk_v` | — |
| 3 | `KeyGen`, preparation | escrow: `A_m`, `ct_vj` | `bk_v`, the polynomial, `bk_v·encPk_j` | the recipients' seat keys |
| 4 | `Shuffle`, `Redeal` | output deck, shuffle proof | permutation, re-encryption scalars | — |
| 5 | `DealHole` | `q_v·c1` | `q_v` | `c1` of the other players' hole cards |
| 6 | `DealHole` | `sk_v·c1` | `sk_v` | `c1` of the five community cards |
| 7 | street, release, late shares | `bk_v·c1` | `bk_v` | `c1` of community cards |
| 8 | recovery, as a helper | `λ_v·s_fv·c1` | the escrow share `s_fv` of seat `f`'s board key | `c1` of community cards |
| 9 | escrow complaint | `K = sk_enc_v·bpk_i` | seat key | the dealer's proven board key |
| 10 | showdown, `Runout` step 2 | `q_v·c1` | `q_v` | `c1` of its own hole cards |
| 11 | `Redeal` | re-encrypted hole cards, proof (§2.5) | `q_v`, fresh scalars | — |
| 12 | `Redeal` | blinds `a·Δ` | fresh scalars | pair differences |
| 13 | `Redeal` | openings `q_v·S1` | `q_v` | blinded pair sums |
| 14 | street of a new deck | `q_v·c1` | `q_v` | `c1` of new-deck cards |

Two facts carry the argument:

- **F1.** `sk_v` appears alone only in rows 1 and 6. Everywhere else it appears inside `q_v`.
- **F2.** Apart from row 10, which is the player's own choice to show, no `X` is the `c1` of one of `v`'s own hole cards, nor a point whose relation to it the adversary knows. Rows 5–7 and 14 take `c1` from a deck that `v` shuffled itself, so every `c1` carries re-encryption randomness only `v` knows. Row 13 takes sums of blinded differences that include `v`'s own fresh blind and a new-deck card `v` shuffled.

## 5. Hole cards (C1)

### 5.1 The shifted hand

Give the adversary every honest board key `bk_h` outright. This is more than any adversary gets: a coalition of all `n − 1` others can rebuild `bk_v` from the escrow, a smaller one cannot (section 6.1).

**Lemma.** With the honest board keys known, the adversary's view of the resilient hand can be computed from its view of the following hand `Π*`, together with those board keys: a strict hand with the same joint key `J`, in which each honest player `h` has the single key `sk_h`, and publishes its shares of the five community cards in `DealHole` instead of at their streets.

*Why.* Write `J = Σ_h pk_h + Y` with `Y = Σ_h bpk_h + Σ_{j ∈ C} Q_j`. The adversary knows the discrete logarithm of `Y`: the honest board keys were given to it, and its own keys are its own. So `J` is the joint key of a strict hand in which the honest keys are `pk_h` and the adversary's keys sum to `Y`. Decks, shuffles and ciphertexts are identical in both hands. Go through section 4:

- Rows 2, 3, 7: functions of `bk_h` and public data. The adversary computes them itself.
- Rows 5, 10, 13, 14: `q_h·X = sk_h·X + bk_h·X`. The first term is the share of `Π*`; the adversary adds the second.
- Row 6: `sk_h·c1` is the complete share of a community card in `Π*`, published in `DealHole`.
- Row 11: the re-encrypted ciphertext is the same object in both hands (same card, same `J'`). In the statement, `R = c2 − acc` of the resilient hand is `R* + bk_h·c1` for the `R*` of `Π*`.
- Rows 4, 8, 9, 12: no hand key and no board key of `h` enters.
- Every proof: zero-knowledge (A2), so its transcript adds nothing to the values it proves.

So whatever the adversary learns about `v`'s hole cards in the resilient hand, it learns in `Π*`.

### 5.2 From `Π*` to the strict hand

`Π*` differs from a strict hand in one thing: the honest shares of the community cards appear before the betting, all five at once. For hole-card secrecy this changes nothing A4 does not already cover:

- A strict hand publishes the same values. A hand that reaches the river publishes every participant's shares of all five community cards, and a player that folds publishes them with its fold (§6.5). A4 has to hold for those hands, so it holds with the adversary knowing `sk_v·c1` for the five community `c1`.
- The values are fixed when the shuffle ends: each is a function of `sk_v` and of the final deck. Publishing them earlier lets the adversary choose its later messages with them in view. The only later messages `v` answers with a secret are those of a new deck (rows 11–14), and there the adversary of a strict hand has the same power: a new deck after the flop is built by an adversary that already holds `v`'s flop shares. The points `v` answers for are still outside the adversary's control (F2).

What `Π*` does give away early is the board, and only to an adversary that holds every honest board key. That is C3, not a hole card.

### 5.3 What is left on a hole card

For a hole card `(c1, c2)` of `v`, the others' shares are public after `DealHole`. A coalition that has rebuilt `bk_v` computes

`c2 − Σ_{j ≠ v} q_j·c1 − bk_v·c1 = M + sk_v·c1`.

Removing the last term needs `sk_v·c1` for this `c1`. By F1 and F2 the protocol never publishes it: `v` multiplies `sk_v` alone only with the five community `c1` (row 6), and `q_v` only with points unrelated to its own cards, until it chooses to show. Telling `M + sk_v·c1` from a random point, given `pk_v` and `c1`, is the decisional Diffie–Hellman problem (A1).

The same holds after the hand. A folded or mucked hand is never opened: the escrows that stay in the events are escrows of board keys, so a later leak of every seat key (`docs/THREAT_MODEL.md`, residual risks 14 and 29) opens community cards and no hole card.

## 6. The board (C2, C3)

### 6.1 Fewer than `n − 1` colluders

Let `|C| ≤ n − 2`, so at least two participants are honest. A community card after `DealHole` is `M + Σ bk_i·c1`. For each honest `h` whose share is not yet in, the adversary lacks `bk_h·c1`. What it holds about `bk_h`:

- `bpk_h` and the commitments `A_m`: these fix `bk_h·G`, not `bk_h`;
- the shares of the recipients in `C`: at most `n − 2` points of a polynomial of degree `n − 2`. They fit every candidate value of `bk_h`;
- the ciphertexts for the honest recipients: each is padded with a hash of `bk_h·encPk_j`, a Diffie–Hellman value of two honest keys, random to the adversary under A1 and A2.

An escrow with these properties can be produced from `bpk_h` alone: pick the adversary's shares at random and solve for the commitments. So the escrow tells the adversary nothing about `bk_h` beyond `bpk_h`, and `bk_h·c1` is hidden by A1 until `h` delivers it.

A recovery (§8.11) publishes `bk_f·c1` of the failed seat `f` for the current street and the later ones at once. It removes that seat's lock from those cards and no other: each helper's part is `λ_j·s_fj·c1`, a share of `f`'s key, and contains nothing of the helper's own board key. The later streets stay locked by every other holder's board key until its street.

### 6.2 All `n − 1` others

The `n − 1` other participants hold all shares of `bk_v` and rebuild it. With their own board keys they compute `Σ bk_i·c1` for the five community cards as soon as the last hand-key part is in, and read the board. This is the stated price of a recovery (§6.13, *Price*; `docs/THREAT_MODEL.md`, residual risk 29). At three seats it takes two players.

They get nothing else:

- **Hole cards:** section 5.
- **Burn and unused cards:** no hand-key part is ever delivered for them (§6.4), so they stay locked by the full keys.
- **A new deck:** its key is `J' = Σ Q_i` over its holders and its cards open with full-key shares only (§9.1). The coalition's knowledge of `bk_v` leaves `sk_v·c1` on every card of it, as on a hole card. A hand that has moved to a new deck is, for the rest of the board, as closed as a strict hand.

The coalition can also see the board and its own cards before the hand's first bet and let one of its seats miss `DealHole` to cancel the hand (`P_deal`, §8.2). A coalition of that size reads the board throughout the hand anyway; the cancellation adds nothing to it.

## 7. Correct opening (C4)

**Keys.** `J = Σ Q_i`, and every `pk_i` and `bpk_i` is accepted only with a proof of knowledge bound to its seat, owner, hand and domain (§2.2). A key proof made for one domain or seat does not verify for another, so no participant can register a key built from another participant's key, and none can cancel an honest key out of `J`.

**Parts.** A hand-key part is accepted only with a share proof against `pk_i`, a board-key share only with one against `bpk_i`, both keys and every `c1` read from the contract's state (§2.3, §2.7). The proofs are sound, so the accepted values are `sk_i·c1` and `bk_i·c1`. Their sum over all participants is `(Σ q_i)·c1`, and `c2` minus that is the plaintext. A participant cannot shift a value from one part to the other: each part is proven on its own.

**Recovery.** The commitments of seat `f` define one polynomial `g` of degree `n − 2` with `g(0)·G = bpk_f` and `g(x_j)·G = P_fj`. Helper `j`'s part is accepted only with a share proof against `λ_j·P_fj`, a point the contract computes from `bpk_f` and the escrow it stored the hash of. So an accepted part is `λ_j·g(x_j)·c1`, and all `n − 1` of them sum to `g(0)·c1 = bk_f·c1`: the failed seat's own share. This does not depend on what the dealer encrypted: a wrong `ct` can make a helper unable to produce its part (the helper's complaint window covers that, §6.13), but it cannot make a wrong card open.

**Degenerate sums.** `Σ bpk_i = O` would leave the community cards open to everyone after `DealHole`; `J = O` would leave the deck unencrypted. Both are rejected at the last key submission (§6.1). Only a party that knows every other board key (or key) can aim at them, which a coalition of `n − 1` could do after reading `v`'s escrow.

## 8. Keys (C5)

- **Independence.** `sk` and `bk` are derived from the master secret with different salts (§11). By A3, `bk_v`, which the other players may rebuild, says nothing about `sk_v`.
- **One hand.** Every derivation includes `handId`, which is unique per hand start, cancelled hands included. No hand key or board key is used in two hands.
- **One set of recipients.** A prepared board key is derived for the preparation's participants (the fingerprint `F` of seats, owners and seat keys, §6.10) and is never the board key of the hand's own `KeyGen`. So no board key is escrowed to two different sets of recipients, which would let the first set and part of the second rebuild it.
- **The same key escrowed twice to the same recipients** (a preparation discarded by a complaint and opened again): each escrow uses a fresh polynomial. `n − 2` recipients hold `n − 2` points of each; either set alone fits every candidate key, and the two polynomials share nothing but the key, so both together still do. The pads differ, since the pad hashes the commitments (§6.13).
- **Complaints.** A complaint publishes `K = sk_enc_j·bpk_i` for the dealer's proven board key: a value the dealer can compute itself (§13 inv. 22). It involves no hand key.

## 9. What this requires of an implementation

The argument holds only if these do. Each is a rule of the protocol or of the client; the list says which claims depend on it.

**Contract.**

| # | Requirement | Protocol | Needed for |
|---|---|---|---|
| K1 | A hand-key part is accepted only in `DealHole`, only for the five community indices of the final deck, only against `pk_i` | §6.4, inv. 24 | C1, C3 |
| K2 | Every share of a hole card, of a new deck's card and every exclusion opening is checked against `Q_i` | §6.4, §6.8, §9.1, §9.3 | C1, C3 |
| K3 | Recovery shares are accepted only for unrevealed community cards of the first deck, against `λ_j·P_fj` computed from stored data | §8.11, inv. 20 | C3, C4 |
| K4 | `pk_i` and `bpk_i` each need a key proof in their own domain, bound to seat, owner and hand | §2.2, §6.1 | C4 |
| K5 | `P` and every `c1` of a share proof come from the contract's state | §2.3, §2.7 | C4 |
| K6 | `J = O` and `Σ bpk_i = O` are rejected | §6.1, inv. 8 | C2, C4 |
| K7 | An escrow is stored by a hash that includes `bpk_i`; the base of a complaint is that stored key | §6.13, inv. 22 | C5 |

**Client.**

| # | Requirement | Where | Needed for |
|---|---|---|---|
| L1 | `sk·c1` is computed only for the five community cards of the hand's final deck, in `DealHole`, and never for a `c1` the client holds as its own hole card's | `docs/THREAT_MODEL.md` 4.5 | C1 |
| L2 | `q·X` is computed for an own hole card only at the showdown; for any other `X` only after it is confirmed from chain data as that section says | `docs/THREAT_MODEL.md` 4.5 | C1 |
| L3 | Every random value of a proof is fresh. A value used both in a proof against `pk` and in one against `Q` gives `sk` to whoever holds `bk`: from `z_1 = t + c_1·sk` and `z_2 = t + c_2·(sk + bk)`, `sk = (z_1 − z_2 + c_2·bk) / (c_1 − c_2)` | §11 | C1 |
| L4 | `sk` and `bk` come from separate derivations; neither is computed from the other | §11 | C5 |
| L5 | The shuffle uses a fresh permutation and fresh scalars, never stored | §11 | C1 (F2) |
| L6 | An escrow addressed to the client is checked against `P_ij` before its `DealHole` transaction | §6.13 | availability of a recovery, not secrecy |

## 10. Things that look like problems and are not

- **A seat whose two keys cancel** (`bpk = −pk`, so `Q = O`). The seat holds no key of the deck: its own hole cards are readable by everyone, and it adds no lock to any card. The other players' cards are unaffected, since `J` still contains every honest key. Two colluding seats can reach the same state together, so the protocol does not try to forbid it; a new deck whose key becomes `O` this way is voided (§9.1).
- **The last key submitter of a coalition of `n − 1` knows `bk_v`** before it chooses its own keys. It can only choose keys it knows the secrets of (K4); it cannot remove `pk_v` from `J`, and `Σ bpk_i = O` is rejected (K6).
- **The hand-key parts are public before the betting.** They open nothing without every board-key share of the card (section 6.1).
- **A helper's recovery part is a multiple of a later street's `c1`.** It is a share of the failed seat's key for that card and says nothing about the helper's own board key (section 6.1).

## 11. Scenarios that test the claims

| Claim | Scenarios (§15) |
|---|---|
| C1, C3 | E10 (parts accepted only where specified), E11 (two players rebuild the third's board key: board decodes, hole cards do not), E12 (no board key or part in a strict hand) |
| C2 | L1, L6 and the V-series: a card opens only when every holder's share, or the recovered one, is in |
| C4 | E1–E9 (complaints), V1–V16 (recovery; V9 for rejected recovery shares), F6 and F10 (key proofs, point validation) |
| C5 | N4, N5 (a preparation for other participants is discarded; a key made for a seat's former occupant is rejected), N9 (adopted escrows); E5 (a wrong escrow in a preparation) |

## 12. Outside this argument

- The base property A4 of the strict hand, the shuffle argument (§2.4) and the exclusion of a new deck (§9.3) are used, not re-derived.
- What a seat can gain by withholding a share it can already decode, and what that costs it: `docs/THREAT_MODEL.md`, residual risk 1, and §8.12.
- Collusion in play (partners that tell each other their hole cards, soft play): `docs/THREAT_MODEL.md`, residual risk 5.
- A compromised client or a leaked master secret: `docs/THREAT_MODEL.md`, assumption 6.
