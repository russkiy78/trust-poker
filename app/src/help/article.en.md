# Poker without a dealer: shuffling a deck when nobody trusts anybody

I am a long-time fan of the great RSA trio. In case anyone has forgotten, the algorithm is named after the initials of their surnames: Rivest, Shamir, Adleman. I once seriously dreamed of meeting them in person. That meeting never happened, but while digging through their work I came across a 1979 paper with a title you would not expect from cryptographers: "Mental Poker". In it they posed the problem of playing cards with no trusted party at all.

Since meeting the authors did not work out, I decided to take on their problem instead. At the time it seemed easier. The result is No-Limit Texas Hold'em with no server, no dealer and no administrator: the players shuffle the deck themselves, and a smart contract enforces the rules. Below I explain how the cards are encrypted and shuffled, how to open them without trusting anyone, what happens when a player disappears in the middle of a hand, and the one gap that cannot be closed at all without a trusted party.

## What has to be guaranteed

In ordinary online poker a server shuffles and deals the deck, and it also knows every player's cards. Players have to trust that the operator does not peek and does not help its friends. Here there is no server, so fairness has to be proven rather than promised.

The scheme follows the line of Barnett and Smart (2003): the deck is encrypted under a joint key of all players, each player in turn shuffles it and proves correctness in zero knowledge, and a card can be opened only by everyone together. For such a game to be called secure, it needs five properties:

1. **Card secrecy.** Nobody knows other players' hole cards or the community cards not yet revealed.
2. **Deck randomness.** Nobody chooses or can predict the order of the cards.
3. **Deck integrity.** Exactly 52 distinct cards are in play, with no duplicates and no marks.
4. **Safety of funds.** Chips change hands only by the rules of poker.
5. **Liveness.** Nobody can lock up a table or other people's money, and breaking a hand always costs the offender money.

The adversary is any participant in the system, including the developer. The guarantees must not depend on anyone's good faith except that of one honest player at the table:

| Adversary | Can | Guaranteed |
|---|---|---|
| Observer | Read all contract state and all transactions | Learns no unrevealed card |
| One player | Stall, play for time, send invalid data | Invalid data is rejected by the proofs. A missed bet is checked or folded for the player; a missed key, shuffle round or card share costs a penalty, and a missed showdown costs the hand and a strike. The player learns no one else's cards |
| Several players colluding, short of all the others | The same, plus exchanging cards and shares off-chain | Learn neither the other players' hole cards nor future community cards |
| Everyone colluding against one | The same | The victim's hole cards stay hidden: its hand key is never handed out, and the share for its own cards is given only at the showdown. At a strict table the coalition also learns no future community card before the victim releases it. At a resilient table (the default) it can see the community cards early; at three seats that takes two players |
| Developer | Deploy other contracts | Has no rights in the deployed contracts |
| Network validators | Delay and reorder transactions, choose among block hashes | Learn no cards, but can push a player into a timeout and influence the lot that picks the last contender |

There are three cryptographic assumptions. The discrete logarithm and decisional Diffie–Hellman (DDH) problems are hard in the group of the BLS12-381 curve, which gives about 128 bits of security. The keccak256 hash function is collision resistant and behaves like a random oracle. And in every hand at least one player shuffles honestly and keeps their permutation secret.

A hand goes through six stages: keys, shuffle, dealing the hole cards, betting with the streets revealed, showdown and settlement. I will walk through them in order and then describe what happens when someone fails to make their move.

## Cards as points on a curve

All the cryptography lives in one group: G1 of the BLS12-381 curve, a group of prime order r (255 bits) with generator G. I chose this curve because the Ethereum virtual machine computes point additions and linear combinations of many points in built-in precompiles (EIP-2537), which makes verifying proofs in a contract cheap. The card with number k from 1 to 52 is simply the point k·G.

**Keys.** In every hand, player i creates a new secret key skᵢ and publishes the public key pkᵢ = skᵢ·G. The sum of the public keys forms the joint key J. The matching secret is the sum of all skᵢ, and nobody knows it: it is never computed anywhere. Together with the key, the player submits a Schnorr proof of knowledge of skᵢ. The proof is bound to the network, contract, table, hand, seat and the seat's owner, so it cannot be carried over to another hand. It also closes the rogue-key attack: the last player cannot pick their pk so as to know the secret of J, because then they could not prove knowledge of sk.

**Encryption.** A card M is encrypted with ElGamal under the joint key J with a random ρ:

$$
(c_1, c_2) = (ρ·G,  M + ρ·J)
$$

**Decryption.** Each player computes their share dᵢ = skᵢ·c₁, and the card is obtained only when the shares of all n players are collected:

$$
M = c_2 − ∑_{i=1}^{n} sk_i·c_1
$$

Without the share of at least one player, ρ·J is indistinguishable from a random point (that is exactly the DDH assumption), so even a coalition of n−1 players learns nothing about the card. (At a resilient table every player also has a board key and hands the others pieces of it, so that all n−1 together can stand in for one who disappears on the community cards; more on that below.) Keys are one-time: a leaked key exposes one hand, not the whole history.

**Proofs.** Every proof in the protocol is a Σ-protocol: the prover publishes a commitment, receives a random challenge and responds. The challenge is computed by hashing (the Fiat–Shamir transform), and the whole statement goes into the hash: the weak variant, where the statement is not hashed, allows forgeries (Bernhard, Pereira and Warinschi, 2012). Without knowing the secret, one can answer correctly only with probability about 1/r, and the answers themselves reveal nothing about the secret. The contract folds all equations of a proof into one with a random linear combination and checks it with a single precompile call. The same call rejects any point outside G1. This matters: a point with a small-order component could mark a card so that it would be recognised after the shuffle.

## Shuffling

All players shuffle the deck in turn, and each proves that they only permuted and re-encrypted the cards without substituting anything. One honest player is enough for the final order to be random and unknown to everyone.

The initial deck is fixed by the protocol: 52 cards in the clear, in order. Its hash is written in the specification. The contract stores the hash of the last accepted deck and accepts a round only if its input deck matches. Nobody can slip in their own deck with duplicates or marks.

In their round, a player takes the input deck X, chooses a secret permutation π and 52 random numbers ρ, and outputs the deck Y:

$$
Y_l = X_{π(l)} + (ρ_l·G,  ρ_l·J)
$$

The added pair does not change the encrypted card but makes the ciphertext unrecognisable, so Y does not reveal which card went where.

**How to prove the deck was really shuffled.** This is what the Bayer–Groth argument (EUROCRYPT 2012) is for. The player uses Pedersen commitments to commit to the vector a = (π(1), …, π(52)) and, after getting a random x from the hash, to the vector b of powers of x with exponents π(1), …, π(52). Then, for new random y and z, the player proves that two products are equal:

$$
∏_{l=1}^{52} (y·a_l + b_l − z) = ∏_{i=1}^{52} (y·i + x^i − z)
$$

The verifier computes the right-hand side itself. As polynomials, the two sides are equal only if the pairs (aₗ, bₗ) differ from the pairs (i, xⁱ) only in order. By the Schwartz–Zippel lemma, random y and z let a forgery through with probability at most 52/r, so a really is a permutation. The last step checks one equation between the decks: the sum of the cards of X weighted by powers of x must equal the sum of the cards of Y weighted by the elements of b, corrected for the re-encryption. If even one card of Y encrypts the wrong card, the difference of the two sides is a nonzero polynomial in x, and a random x will not make it vanish.

The proof takes 6,080 bytes: 8 points and 158 scalars. The contract verifies it with one linear combination of 271 points for about 2 million gas, and the whole round costs 2.6–2.7 million. The points for the Pedersen commitments come from hashing strings to the curve per RFC 9380: anyone can recompute them, and no trusted setup is needed.

This gives the three required properties. Permutation and re-encryption preserve the set of cards, so the final deck holds exactly 52 distinct cards. The final permutation is the composition of all players' permutations, and if even one of them is random and secret, so is the whole. And the zero-knowledge property of the argument means the verifier learns neither π nor ρ.

The client does most of the work in advance: the permutation, the numbers ρ, the masks and four of the eight proof points can be computed without knowing the input deck. That takes about 0.2 s in the background while others shuffle, leaving about 0.15 s for the player's own turn (measured in Node.js).

## Dealing and showdown

A card is opened only when the contract has collected the shares of all players in the hand and each share is proven. A share is proven with the classic Chaum–Pedersen proof of equality of discrete logarithms (1992): the player shows that the share was computed with the same secret that stands behind their public key. A batch of cards is checked with one proof: the hash yields random weights, and all the cards fold into a single pair of points.

**Hole cards.** For other players' hole cards, each player submits shares to everyone else. The owner does not publish their own share for their own card but applies it locally and is the only one who sees the card. The contract accepts that share only when the hands are opened at the end of the hand.

**Community cards.** The flop, turn and river are opened with the shares of all players. A player who folds must hand over the shares for the remaining community cards together with the fold, so nobody can leave and block the hand.

**Who submits the last share.** The last player to submit sees the card before everyone else and could withhold their share. So shares go in two phases: folded players submit in the first, and the contenders for the pot in the second; with three or more contenders one of them, chosen by lot, submits alone at the very end. A player out of the hand never decides whether to release a share while already knowing the card. Why this is still not enough is covered below, in the section on Cleve's theorem.

At showdown the board is opened completely first, and only then the hole cards, so nobody decides whether to open the board while knowing other hands. The hole cards are opened in order too: first the last player to bet or raise on the river (if nobody bet, the first player still in the hand after the button), then the others, who may muck their cards unseen. The decrypted point is looked up in a table of 52 cards. If it is not there, or a card repeats, the hand is voided and the bets are returned. The contract itself determines the winner: hand strength is computed in its code, and side pots are split by the standard rules. There is nobody to argue with and nothing to argue about.

## The contract as referee

Cryptography cannot force a player to move, so the contract punishes a refusal to act: every step has a deadline, and every failure has a price. The rules of enforcement are simple:

- **Only the contract sets deadlines**, on a change of state. A player cannot start the clock at a moment that suits them.
- **Only its owner fulfils an obligation.** Someone else's proof cannot be reused: keys and context are unique to the hand and the seat.
- **Anyone can call a timeout**, and its result depends only on the state. It is not a privilege but an "apply the rule" button.
- **Failure is never free.** On joining a table a player posts a bond. A penalty is taken from it and shared among the honest participants of the hand as compensation, the same design as in Kumaresan, Moran and Bentov (CCS 2015). Three strikes remove a player from the table, one strike expires after 20 cleanly played hands, and the counter survives leaving and rejoining.

| Failure at | What happens | Default penalty |
|---|---|---|
| Keys or shuffle | Hand cancelled, blinds returned | 1 big blind |
| Dealing hole cards | Hand cancelled | 2 big blinds |
| Betting action | Automatic check or fold | None |
| Opening community cards, recovery shares or a new-deck step | The offender folds; the others open its board cards for it or play on with a new deck (next section) | 5 big blinds; at a table with dynamic penalties a contender also has part of the pot frozen |
| Opening one's own cards at showdown | The cards are mucked; a strike | None |

## A player vanishes

Community cards are opened with the shares of all players in the hand. If one of them misses the deadline for a share, the cards still closed cannot be opened the usual way. A live dealer in that situation does not cancel the hand: they remove the departed player's cards and keep dealing. The protocol does the same.

The offender folds, even when all-in, and pays a penalty (5 big blinds by default). Their chips stay in the pot. If one player is left in the pot, that player wins it; if nobody is left, the hand is voided and the bets are returned, while the penalties stand; if two or more are left, the hand goes on. How it goes on depends on the table's mode, chosen when the table is created: resilient (the default) or strict.

Why not simply split the pot as if the hands were equal? Then failing would work as insurance: a player would fail on purpose to save a losing partner's chips. As it is, failing before a card the offender cannot yet decrypt gives the partner nothing: the board stays random for everyone.

### Resilient table: the others open the cards for the player who left

At a resilient table every player has two keys in a hand: the hand key skᵢ and the board key bkᵢ, and every card is encrypted under both, so J is the sum of all pkᵢ + bpkᵢ. The hand-key parts skᵢ·c₁ of the five community cards are delivered right at the deal, together with the shares for the hole cards; after that a community card needs only the board-key shares bkᵢ·c₁. Only the board key is handed out in pieces, using Feldman's verifiable secret sharing (1987). Player i picks a random polynomial fᵢ of degree n−2 with fᵢ(0) = bkᵢ, and every other player j gets the value sᵢⱼ = fᵢ(xⱼ) at their own point. The coefficients are published as points Aₘ = aₘ·G, so anyone can compute the point Pᵢⱼ = sᵢⱼ·G of each piece. The n−1 pieces determine the polynomial and hence the board key; any n−2 of them say nothing about it.

Each piece is sent encrypted to the recipient's seat key: it is masked with a hash of the Diffie–Hellman value bkᵢ·encPkⱼ, which only the sender and the recipient can compute. That the piece was encrypted correctly is not proven: without SNARKs such a proof would cost orders of magnitude more gas. Instead, the recipient checks its piece at once and, if it is wrong, complains. The complaint publishes the Diffie–Hellman value with a Chaum–Pedersen proof that it was computed with the recipient's own seat key; the contract decrypts the piece itself and compares it with the sender's published points. A correct piece cannot be convicted, and a wrong one cancels the hand at the sender's expense, as a missed key would. The window for a complaint closes when the recipient sends its shares for the hole cards, or once all the others have sent theirs: from then on it could see its own cards and cancel a hand it does not like.

Now, when a player misses a share for a community card, the hand stays on its deck. Each of the other players submits λⱼ·sᵢⱼ·c₁ for every closed community card, where λⱼ is a Lagrange coefficient, with a share proof against λⱼ·Pᵢⱼ. Summed, these give exactly bkᵢ·c₁, the missing share; the key itself is never rebuilt anywhere. The departed player's hole cards stay closed and out of play, as with a live dealer. The others submit in the same phases as ordinary shares, so the last share of every card still comes from a contender. If the player who left comes back in time, it may still send its own shares, and that ends the recovery; it stays folded and penalized. At nine seats such a hand costs about 55 million gas, and the board keys with their pieces add about 4.5 million to every hand.

This works once per hand. Recovering a player takes all the others, so a second player who fails, a helper who does not submit its part included, cannot be recovered: then the rule of a strict table applies. A hand of two players is always strict, since the only other player would hold the whole key.

The price is the same threshold: all the other players together could rebuild a player's board key and see the community cards early. The player's hole cards stay closed even then, because they also need the hand key, which is never handed out. Any smaller group learns nothing. At a strict table not even everyone else together can do that.

### Strict table, or a second failure: a new deck

At a strict table, and at a resilient one when recovery is no longer possible, nobody can open the closed cards of the deck anymore. The players left make a new deck and draw the missing community cards from it.

The remaining players' hole cards do not change, since the shares for them were delivered during the deal. The holders of the new deck, that is, those whose keys make up its joint key J′, are all participants of the hand except the offenders, folded players included. All of them shuffle it in turn, by the same rules, so that no group of contenders alone knows its order.

The most interesting part here is how to avoid dealing from the new deck a card that is already in play. The deck again contains all 52 cards, including those on the board or in the holders' hands. Two techniques find them without opening anything.

**Re-encrypting the hands.** First, each holder re-encrypts their two hole cards under J′. The others' shares for those cards have already been delivered, so the holder knows the card and can produce a new ciphertext of it under J′ with fresh randomness. It comes with a proof that this is the same card as in the first deck, and the card itself never appears anywhere.

**Plaintext equality test.** Then the first K = 5 + 2m cards of the new deck (where m is the number of holders) are compared with the re-encrypted hands and the revealed community cards using the test of Jakobsson and Juels (2000). The difference of two ciphertexts under the same key is itself a ciphertext of the difference of the cards. It cannot be decrypted directly: the cards are the points 1·G, …, 52·G, and the difference would reveal the difference of their numbers. So each holder first multiplies the difference by their own secret random number and proves that the multiplication was honest. Joint decryption then yields A·(Mₖ − Mₜ), where A is the sum of these numbers. This is zero exactly when the cards are equal, and otherwise a random point that says nothing. The numbers are fresh for every pair, otherwise two pairs could be compared with each other.

A matching candidate is burned unopened, and the rest, in order, become the missing community cards. Cards in the deck do not repeat, so each target matches at most one candidate, and K candidates are always enough. Every new-deck step has a deadline too, and a holder who misses it is an offender like any other. A hand without failures pays nothing for all this; at nine seats, a hand with a new deck costs about 200 million gas against 47 million without a failure.

The offender's own hole cards cannot be left out of the new deck: only the offender's key opens them. So at a strict table the cards of a player who left can come up on the board, which a live dealer would never allow. That is what the resilient mode is for: there it takes a second failure in the hand.

## The last share and Cleve's theorem

Opening a card with the shares of all holders always leaves one last share. Its owner can combine the shares already submitted with their own without sending it yet, and learn the card before everyone else. If the card is bad for their partner, they can withhold the share: they fold and pay the penalty themselves, and at a strict table the partner gets a new deck, that is, another try at that card. At a resilient table the first failure does not change the card: the others open it anyway. For a new deck the coalition has to fail twice and pay two penalties.

When there are two contenders for the pot, one of them submits last, and failing merely hands the pot to the opponent. When there are three or more, the last one is chosen by lot: the hash of the block in which the hand moved to opening the cards, together with the table, hand, deck and street numbers. While betting is under way no player knows that hash, so nobody can influence the draw or plan their betting around it. Anyone can fix the draw as soon as that block has a successor, so the contenders cannot stall it until the hash is forgotten.

But the designated contender can still learn the card first and fail, and so can a partner of it that waits in the tier before it: the lot only makes this rarer. Failing pays off for a coalition as long as its part of the penalty is smaller than the pot times the partner's chance before that card. A resilient table can therefore be created with dynamic penalties, set to 50, 75 or 100 % of the pot; its bond is at least a quarter of the largest buy-in. There the contenders submit in tiers, by how much of that amount their bond and stack could pay, the lowest first, and the last word goes to one of those who could pay the most. A contender that fails at a community card while three or more are in the pot pays the usual penalty and has the rest of that amount frozen, as far as its bond and stack hold: it gets it back if the card opens from the same deck, and loses it if a new deck replaces the card. A lost amount is burned: it goes to nobody, not even to the other players, because a coalition would get its own part of it back. With 100 % withholding never pays against an honest contender that can cover the amount. It still can beside an honest player who is all-in: a partner with only its bond left waits in the same tier and risks only that bond. This makes withholding a card expensive, but it cannot be ruled out without a trusted party and without time locks. In 1986 Cleve proved that if at least half of the participants are dishonest, not even a joint coin flip can be made unbiased: someone learns the outcome before the others and can abort the protocol. The last share is exactly this case, and neither commitments to shares, nor the order of submitters, nor extra layers of encryption can fix it.

## Preparing the next hand in advance

Keys and shuffling take time (about 25 seconds at nine seats in a browser), so for the next hand they are done while the current hand is being played. If the line-up does not change, the new hand starts directly with the deal. The preparation lives in separate contract storage: it sets no deadlines, creates no obligations and moves no chips, so it cannot be used to break the current hand.

The preparation records a fingerprint of the line-up (a hash of the seats, their owners and their seat keys) and is adopted only if the new hand has the same line-up and no more than 10,000 blocks have passed since the preparation was opened. Otherwise it is discarded and the hand proceeds the usual way. The prepared keys are derived from the player's master secret with HKDF, with the line-up fingerprint in the salt, so one key never serves two different line-ups. At a resilient table the preparation also carries the board keys with their pieces; a recipient that finds a wrong piece complains, and the preparation is discarded at no one's cost.

## Money

The players' money is held by a separate bank contract, and no address has the right to move it: there is no owner, no administrator, no upgradeable proxy and no emergency withdrawal, and all dependencies are fixed at deployment. One chip is one cent of a dollar stablecoin: a test one when you play for test money, a real one when you play for real money. Only the player deposits and withdraws their free balance. Only the game contract, and only by the rules of the hand, can lock chips when a player sits down and return them to the seat's owner. No address outside the table ever receives money: there is no fee, no rake and no treasury, and the developers have no more rights than any player. A penalty goes to the other players of the hand, or back to the players who paid it if every player of the hand missed a step; a frozen amount that was lost is burned, and tokens sent to the bank without a deposit stay there, credited to nobody.

The sum of stacks, bonds, bets, penalties and frozen amounts always equals what was locked minus what was returned and what was burned. This invariant is checked after every step in fuzz tests where random players sit down, play, break hands and leave. Moves are signed by a temporary session key so that the wallet does not ask for confirmation on every action. Its budget and lifetime are limited by the owner's signature, and it cannot withdraw money: every return goes to the owner only.

## What the protocol does not guarantee

Provable security does not mean absolute security. Here is what the protocol does not protect against, or protects against only under conditions:

- **Off-chain collusion.** Players can show each other their cards and play as a team. The protocol cannot detect this.
- **The last share.** The designated contender, or a partner of it waiting in the tier before it, learns the card before everyone else and can fail. At a strict table that gives the players left a new deck; at a resilient one the same card opens anyway, and a new deck takes a second failure and a second penalty. The lot picks the contender only after betting, so a coalition can only hope that its seat is drawn, and dynamic penalties make a failure that brings a new deck cost up to the whole pot. Beside an honest player who is all-in, a partner still risks only its bond. Closing this completely is not possible yet.
- **All the other players together can see the community cards early at a resilient table.** It takes every one of them, and a player's hole cards stay closed even then: any smaller group learns nothing. A strict table removes this risk at the cost of the next point.
- **At a strict table, or after a second failure, the offender's cards go back into the deck.** Only the offender and their coalition know them. If they include the partner's outs, failing slightly improves the partner's odds.
- **Part of the penalty returns to the coalition.** A coalition holding k of n seats gets back (k − 1)/(n − 1) of the penalty. So for real money the bond has to grow with the stakes.
- **Redeal before betting.** A colluding player can pass their shares for the partner's hole cards off-chain and, if the cards are bad, not submit them on time, or, at a resilient table, plant a wrong key piece for the partner to complain about. Either way the hand is cancelled at a cost of 2 big blinds, which pays off only for a large coalition.
- **The block producer.** It can choose among block hashes and, colluding with players, influence the lot. The players themselves cannot.
- **Losing the connection costs the hand.** At a community card the player folds and pays the penalty; at the showdown their hand is mucked with a strike. Nobody can show their hand for them, and the others cannot be made to wait. At a resilient table the others open the rest of the board without them, and a player who comes back during that recovery can still send their own shares. A folded player must also stay online until the end of the hand: they may owe recovery shares or steps of a new deck.
- **A recovery broken on purpose.** At a table with dynamic penalties, a contender who drops at a community card has part of the pot frozen. A folded player who then misses their recovery shares on purpose brings a new deck, and that amount is burned. Nobody gains a chip from it and they pay their own penalty, but nothing stops them.
- **A permanent public record.** Bets, timings and shown cards stay on the blockchain forever.
- **A future break of the discrete logarithm.** If it ever becomes computable, for example on a quantum computer, the hole cards of past games could be opened from the public chain archive. The fairness of past settlements would not be affected, but there is no retroactive protection.

## Summary

Each property comes down to a concrete mechanism and assumption, and none of them relies on a trusted third party, because there is none: no operator, no dealer, no administrator, and nobody outside the table who receives a chip. What remains to trust is the network, the issuer of the dollar token and the client you run, which is open source:

| Property | Provided by | Relies on |
|---|---|---|
| Card secrecy | ElGamal encryption under a joint key; a card opens only with the shares of all holders; a hand key is never handed out | DDH in the BLS12-381 group; for the community cards at a resilient table, also that not all the other players collude against one |
| Deck randomness | Every player shuffles; the result composes all players' permutations | At least one honest shuffler |
| Deck integrity | Hash chain of decks and a Bayer–Groth argument for every round | Discrete logarithm, keccak256 |
| Safety of funds | Bank without privileged roles and without any receiver but the players; chip conservation invariant | Open, immutable code and tests |
| Liveness | Deadlines set by the contract, penalties from the bond, timeouts open to everyone; a departed player's board shares recovered by the others, or a new deck | The network includes an honest player's transaction in time |

The specification fixes 25 invariants that the tests must check, from chip conservation to the fact that from any state a hand reaches its end through timeouts alone. The last share remains an open question. If you have an idea how to close it without a trusted party and without time-locked shares, I would be glad to discuss it: open an issue in the [beta repository](https://github.com/russkiy78/trust-poker-beta/issues).

## References

The scheme follows the work of Barnett and Smart; the other sources describe individual building blocks. The proof and contract code was written from scratch based on these papers.

| What | Source |
|---|---|
| Basis of the scheme | A. Barnett, N. P. Smart. Mental Poker Revisited. Cryptography and Coding, LNCS 2898, 2003. [doi:10.1007/978-3-540-40974-8_29](https://doi.org/10.1007/978-3-540-40974-8_29) |
| The problem | A. Shamir, R. Rivest, L. Adleman. Mental Poker. MIT/LCS/TM-125, 1979. [dspace.mit.edu](https://dspace.mit.edu/handle/1721.1/148953) |
| Encryption | T. ElGamal. A public key cryptosystem and a signature scheme based on discrete logarithms. IEEE Trans. Inf. Theory, 1985. [doi:10.1109/TIT.1985.1057074](https://doi.org/10.1109/TIT.1985.1057074) |
| Proof of key knowledge | C. P. Schnorr. Efficient signature generation by smart cards. Journal of Cryptology, 1991. [doi:10.1007/BF00196725](https://doi.org/10.1007/BF00196725) |
| Non-interactive proofs | A. Fiat, A. Shamir. How To Prove Yourself. CRYPTO 1986. [doi:10.1007/3-540-47721-7_12](https://doi.org/10.1007/3-540-47721-7_12) |
| Strong Fiat–Shamir | D. Bernhard, O. Pereira, B. Warinschi. How Not to Prove Yourself. ASIACRYPT 2012. [doi:10.1007/978-3-642-34961-4_38](https://doi.org/10.1007/978-3-642-34961-4_38) |
| Share and blinding proofs | D. Chaum, T. P. Pedersen. Wallet Databases with Observers. CRYPTO 1992. [doi:10.1007/3-540-48071-4_7](https://doi.org/10.1007/3-540-48071-4_7) |
| Shuffle argument | S. Bayer, J. Groth. Efficient Zero-Knowledge Argument for Correctness of a Shuffle. EUROCRYPT 2012. [doi:10.1007/978-3-642-29011-4_17](https://doi.org/10.1007/978-3-642-29011-4_17) |
| Plaintext equality test | M. Jakobsson, A. Juels. Mix and Match: Secure Function Evaluation via Ciphertexts. ASIACRYPT 2000. [doi:10.1007/3-540-44448-3_13](https://doi.org/10.1007/3-540-44448-3_13) |
| Key pieces for a player who left | P. Feldman. A practical scheme for non-interactive verifiable secret sharing. FOCS 1987, pp. 427–438. [doi:10.1109/SFCS.1987.4](https://doi.org/10.1109/SFCS.1987.4) |
| Complaint about a wrong piece | M. Sober, M. Kobelt, G. Scaffino, D. Kaaser, S. Schulte. Distributed Key Generation with Smart Contracts using zk-SNARKs. SAC 2023 (§6, EthDKG). [doi:10.1145/3555776.3577677](https://doi.org/10.1145/3555776.3577677) |
| Limit of fair opening | R. Cleve. Limits on the security of coin flips when half the processors are faulty. STOC 1986. [doi:10.1145/12130.12168](https://doi.org/10.1145/12130.12168) |
| Penalties paid to honest players | R. Kumaresan, T. Moran, I. Bentov. How to Use Bitcoin to Play Decentralized Poker. CCS 2015. [doi:10.1145/2810103.2813712](https://doi.org/10.1145/2810103.2813712) |
| Curve | Pairing-Friendly Curves, draft-irtf-cfrg-pairing-friendly-curves. [datatracker.ietf.org](https://datatracker.ietf.org/doc/draft-irtf-cfrg-pairing-friendly-curves/) |
| Curve operations in the EVM | EIP-2537: Precompile for BLS12-381 curve operations. [eips.ethereum.org](https://eips.ethereum.org/EIPS/eip-2537) |
| Hashing to the curve | RFC 9380: Hashing to Elliptic Curves. [rfc-editor.org](https://www.rfc-editor.org/rfc/rfc9380) |
| Key derivation | RFC 5869: HKDF. [rfc-editor.org](https://www.rfc-editor.org/rfc/rfc5869) |
| Curve arithmetic in the client | [noble-curves](https://github.com/paulmillr/noble-curves) |
