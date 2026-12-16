// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

/// @title Shared types of the Trust Poker protocol.
/// @notice Normative source: docs/PROTOCOL.md. Section references (§) point there.
///         Architecture: docs/ARCHITECTURE.md.

/// @notice A point of BLS12-381 `G1` (§1). Its ABI encoding (four words) is exactly the 128-byte
///         EIP-2537 encoding: `x = xHi·2^256 + xLo`, `y = yHi·2^256 + yLo`, each below `p`, so
///         `xHi` and `yHi` are below 2^128; the identity is all zero.
struct Point {
    uint256 xHi;
    uint256 xLo;
    uint256 yHi;
    uint256 yLo;
}

/// @notice Schnorr proof of knowledge of a key (§2.2).
struct KeyProof {
    Point R;
    uint256 z;
}

/// @notice Chaum–Pedersen proof: batched decryption shares, recovery shares and openings of
///         blinded differences (§2.3, §8.11, §9.3); escrow complaints (§2.9).
struct DleqProof {
    Point T0;
    Point T1;
    uint256 z;
}

/// @notice Hole re-encryption proof (§2.5): `T1[k]`, `T2[k]`, `zr[k]` belong to hole card `k`.
struct ReencProof {
    Point T0;
    Point[2] T1;
    Point[2] T2;
    uint256 z;
    uint256[2] zr;
}

/// @notice Blinded-differences proof (§2.8): one `U1`, `U2`, `z` per difference.
struct BlindProof {
    Point[] U1;
    Point[] U2;
    uint256[] z;
}

/// @notice Table parameters, set at creation (§4.1). A zero `bond`, timeout, penalty,
///         `strikeLimit`, `strikeDecayHands` or `maxSitOutTime` selects the protocol default (the
///         zero `mode` is the default `Resilient`);
///         `createTable` emits and stores the resolved values. Only a private table changes later,
///         and only `inviteSigner`, the bot limits and `chat` (§4.3).
struct TableParams {
    uint8 maxSeats; // 2..9
    uint128 smallBlind;
    uint128 bigBlind;
    uint128 minBuyIn;
    uint128 maxBuyIn;
    uint128 bond; // default 10 * bigBlind; with dynamic penalties at least ceil(maxBuyIn / 4) (§4.1)
    TableMode mode; // §4.1: key escrow and recovery in hands of three or more players
    /// @dev §4.1, §8.12: 0 = off, or 50, 75, 100 (the percentage of the pot a contender answers for
    ///      when it fails at a community card); `Resilient` tables only. No default.
    uint8 dynamicPenalty;
    Timeouts timeouts;
    Penalties penalties;
    uint8 strikeLimit; // default 3
    uint16 strikeDecayHands; // default 20
    uint32 maxSitOutTime; // seconds, default 900
    address inviteSigner; // zero = public table
    uint8 maxMediumBots; // declared medium bots at most (§4.2); zero = none
    uint8 maxStrongBots; // declared strong bots at most; maxMediumBots + maxStrongBots <= maxSeats - 1
    bool chat; // the table chat contract accepts messages (docs/CLIENT.md §4.4)
    string name; // at most 20 UTF-8 characters and 80 bytes; may be empty; the game never reads it
}

/// @notice Timeouts in seconds (§4.4).
struct Timeouts {
    uint32 keyGen;
    uint32 shuffleRound;
    uint32 dealHole;
    uint32 action;
    uint32 reveal; // Reveal, Runout, Showdown, recovery shares; the re-encryption and each exclusion step of a new deck
}

/// @notice Penalties in chips (§4.1).
struct Penalties {
    uint128 pre; // P_pre
    uint128 deal; // P_deal
    uint128 mid; // P_mid
}

/// @notice Table mode (§4.1). `Resilient`: a hand of three or more players escrows its board keys, so
///         that the community-card shares of one failed seat are recovered (§6.13, §8.10). `Strict`: no escrow; a
///         community failure always gives a new deck (§9). A hand of two players is always strict.
enum TableMode {
    Resilient,
    Strict
}

/// @notice A seat's self-declaration at `join` (§4.2): a person (or an undeclared program),
///         or a bot of one of two kinds. Limited per table by `maxMediumBots` / `maxStrongBots`.
enum BotKind {
    None,
    Medium,
    Strong
}

enum SeatStatus {
    Empty,
    Ready,
    SittingOut
}

/// @notice Hand state (§6). `Idle` = no hand in progress.
enum HandState {
    Idle,
    KeyGen,
    Shuffle,
    DealHole,
    Bet,
    Reveal,
    Runout,
    Showdown,
    Settle,
    Redeal // a new deck after a community failure (§9)
}

/// @notice Step of `Redeal` (§9.2, §9.3); `None` outside it.
enum RedealStep {
    None,
    Reencrypt,
    Shuffle,
    Blind,
    Open
}

enum Street {
    Preflop,
    Flop,
    Turn,
    River
}

/// @notice Betting action (§7.2). `RaiseTo` carries an absolute street total.
enum Action {
    Fold,
    Check,
    Call,
    RaiseTo
}

/// @notice How a hand ended (for events and the UI).
enum HandOutcome {
    Settled, // §10
    SplitSettled, // §8.5: every remaining player failed at its hole cards
    CancelledPreDeal, // §8.1, §8.2
    ProtocolFault, // §8.8
    Voided // §8.6: every player left failed at a community card; contributions returned
}

/// @notice Obligation kinds reported by `obligations()` (§6, §9).
enum ObligationKind {
    Key,
    ShuffleRound,
    HoleShares,
    Action,
    StreetShares,
    Release,
    RunoutShares,
    ShowdownReveal,
    RedealShuffle, // §9.2 step 2: a shuffle round of the new deck
    Blind, // §9.3 step 1; `cardMask` = candidates still owed
    Open, // §9.3 step 2; `cardMask` = candidates still owed
    Reencrypt, // §9.2 step 1: the holder's hole cards under the new deck's key
    Recovery // §8.11: recovery shares for `HandView.recoveredSeat`; `cardMask` = cards still owed
}

/// @notice Decryption shares for a set of cards with one share proof (§2.3).
///         `cards[i]` is a deck index; `d[i]` is the share for that card.
struct ShareBatch {
    uint8[] cards;
    Point[] d;
    DleqProof proof;
}

/// @notice Key-escrow data of one player's board key for one hand (§6.13): Feldman commitments
///         `A_m = a_m·G` (`m = 1..n−2`) and, per recipient in roster order with the submitter
///         skipped, `ct_ij = s_ij + Pad_ij mod r` (the pad from `K_ij = bk_i·encPk_j`). Empty in a
///         strict hand.
struct KeyEscrow {
    Point[] A;
    uint256[] ct;
}

/// @notice A participant's keys for one hand (§6.1, §6.10): the hand key `pk` with a key proof
///         (§2.2) in the `hand` domain; in a resilient hand also the board key `bpk` with a key
///         proof in the `escrow` domain and the escrow of `bk` (§6.13). In a strict hand `bpk` is
///         `O`, `escrow` is empty and `bpkProof` is not read.
struct HandKeys {
    Point pk;
    KeyProof pkProof;
    Point bpk;
    KeyProof bpkProof;
    KeyEscrow escrow;
}

/// @notice One obligation of the current state, as reported to clients.
struct Obligation {
    uint8 seat;
    ObligationKind kind;
    uint64 cardMask; // bit i = deck index i owed (shares), candidate i owed (`Blind`, `Open`)
    bool fulfilled;
}

/// @notice Session grant (§4.5): EIP-712 struct in the core contract's domain, signed by `owner`
///         (ECDSA, or ERC-1271 for contract wallets). Lets `session` join and play a seat whose
///         funds come from and return to `owner`. `tableId = 0` means any table. `maxLock` caps
///         the total ever locked through the grant; `grantId` is the EIP-712 hash of the struct.
struct SessionGrant {
    address owner;
    address session;
    uint256 tableId;
    uint128 maxLock;
    uint64 expiry;
    uint256 salt;
}

/// @notice Public view of a seat (§4.2, §4.5). `owner` is the funds source and destination and
///         the identity in proof contexts; `operator` sends all game calls. `grantId` is zero for
///         a seat joined without a grant.
struct SeatView {
    address owner;
    address operator;
    bytes32 grantId;
    Point encPk; // seat key (§4.2, §6.13)
    SeatStatus status;
    uint128 stack;
    uint128 bond;
    bool established;
    uint8 strikes;
    uint16 handsSinceStrike;
    uint64 sitOutSince;
    bool leaveRequested;
    bool sitOutNext;
    bool postToEnter; // §5 rule 5a
    BotKind botKind; // §4.2
}

/// @notice Public view of a table.
struct TableView {
    TableParams params;
    address host; // the creator (every table, §4.1)
    address hostOperator; // the address that sent `createTable`
    address inviteSigner;
    uint64 handId;
    bool hasHistory;
    uint8 lastBBSeat;
    uint8 lastSBSeat;
    SeatView[9] seats;
}

/// @notice Per-roster-entry hand view. Index = roster index.
struct HandPlayerView {
    uint8 seat;
    Point pk; // hand key (§6.1)
    Point bpk; // board key of a resilient hand (§6.1); O in a strict hand
    /// @dev keccak256(abi.encode(bpk, A, ct)) of the player's escrow (§6.13) once its keys are in; 0
    ///      in a strict hand. The escrow data is in the `KeySubmitted` event.
    bytes32 escrowHash;
    uint128 contribution;
    uint128 streetAmount;
    uint128 level; // currentBet at the player's last action in this round (§7.1)
    bool raiseOpen; // raising is open for the player now (§7.3); false outside `Bet`
    bool folded;
    bool allIn;
    bool acted;
    bool released;
    bool holder; // holds a share of the current deck (§6, §9.1)
    /// @dev Posted to enter (§5 rule 5a): its big blind is in `contribution`, its dead small blind
    ///      (`smallBlind`) only in `HandView.pot`.
    bool posted;
    /// @dev Penalized in this hand (§8): receives no share of its penalty pool (§10.4).
    bool penalized;
    /// @dev `Reveal`, `Runout`, `Showdown` (§6): the phase or tier its obligations belong to, as
    ///      `HandView.tier`; 0 outside them, for a seat that owes nothing there, and for the drawn
    ///      designated contender until the last tier opens (§6.11).
    uint8 tier;
    /// @dev At a table with dynamic penalties, while community cards are open with three or more
    ///      contenders (§6.11): the contender's cover `min(4, ⌊4·(bond + stack)/L⌋)`; 0 otherwise.
    uint8 cover;
    /// @dev Frozen amount of the hand (§8.12), and whether a new deck replaced one of its withheld
    ///      cards (burned at the end of the hand; otherwise returned).
    uint128 frozen;
    bool frozenBurned;
}

/// @notice Public view of the current hand.
struct HandView {
    uint64 handId;
    uint64 startBlock;
    HandState state;
    Street street;
    uint64 deadline;
    uint8 n;
    uint8 buttonSeat;
    uint8 sbSeat; // 0xff = no small blind posted
    uint8 bbSeat;
    uint8 toAct; // roster index, 0xff = none
    uint8 shuffleRound;
    Point J;
    bytes32 deckChain; // DeckHash of the last accepted deck (D0 before round 0), §6.2
    uint128 currentBet;
    uint128 raiseIncrement;
    uint128 pot; // all contributions and the posters' dead small blinds (§10.2)
    uint128 penaltyPool; // penalties charged in this hand, shared at its end (§10.4); 0 in `Idle`
    uint8[5] board; // card ids 1..52, 0 = not revealed
    HandPlayerView[] players;
    uint8 runoutStep; // `Runout` only (§6.7): 1 = board, 2 = hands; 0 in every other state
    /// @dev `Reveal`, `Runout`, `Showdown` (§6): 1 = phase A, 2 = phase B; 0 otherwise.
    uint8 sharePhase;
    /// @dev The open phase or tier of `Reveal`, `Runout`, `Showdown` (§6, §6.8, §6.11): 0 = phase A
    ///      (the folded holders); in phase B `1 + cover` for the contenders of that cover at a table
    ///      with dynamic penalties, 5 for every contender but the designated one otherwise (all of
    ///      them when nobody is designated), 6 for the designated contender alone; in `Showdown` 1 is
    ///      the opener's step and 5 the others'. 0 outside those states.
    uint8 tier;
    /// @dev `Showdown` (§6.8): the opener's seat; 0xff otherwise.
    uint8 openerSeat;
    /// @dev At a table with dynamic penalties, while a hand runs: the liability
    ///      `L = max(P_mid, ⌈α·pot/100⌉)` (§8.12); 0 otherwise.
    uint128 liability;
    /// @dev The current deck's generation: 0 = the hand's first deck (§9.1).
    uint8 deckGen;
    /// @dev A resilient hand (§6.1): its keys carry escrows.
    bool resilient;
    /// @dev The recovered seat of a resilient hand (§8.11), 0xff = none; set when its recovery
    ///      starts and kept for the rest of the hand. While the recovery runs (`Reveal` or `Runout`
    ///      with `deckGen` 0) the other participants owe `Recovery` obligations for it.
    uint8 recoveredSeat;
    /// @dev Designation (§6.11): `designating` while the current phases have a designated
    ///      contender; `designatedSeat` once drawn (0xff before; shown from block `b + 1` on, before
    ///      the draw is fixed on chain); `designationFixed` once it is fixed; `phaseBlock` = the
    ///      block `b` of the draw.
    bool designating;
    uint8 designatedSeat;
    bool designationFixed;
    uint64 phaseBlock;
    /// @dev `Redeal` only (§9): the step; the round of its `Shuffle` step (0 .. holders − 1); the
    ///      candidates of the current exclusion pass `[passStart, passEnd)`; the clean ones so far
    ///      (bit = candidate index).
    RedealStep redealStep;
    uint8 redealRound;
    uint8 passStart;
    uint8 passEnd;
    uint32 cleanMask;
}

/// @notice The exclusion of a new deck (§9.3): the candidates, the re-encrypted hole cards of the
///         holders and the running sums of the current pass. Arrays of pairs are candidate-major:
///         entry `(k − passStart) · targets + t`.
struct RedealView {
    uint8 deckGen;
    RedealStep step;
    uint16 holders; // roster bits
    uint8 targets; // 2 · holders + cards on the board
    uint8 passStart;
    uint8 passEnd;
    uint32 cleanMask;
    Point[] candC1; // candidates 0 .. K−1 (K = 5 + 2m)
    Point[] candC2;
    Point[] holeH1; // per holder in roster order: hole cards i and i + n (O until re-encrypted)
    Point[] holeH2;
    Point[] pairS1; // Σ B1 of the pass's pairs
    Point[] pairZ; // Σ B2 − Σ e of the pass's pairs
}

/// @notice Public view of the preparation of the next hand (§6.10). `handId` is 0 when none is
///         open for `handId + 1` of the table.
struct NextHandView {
    uint64 handId; // the hand being prepared (current hand + 1)
    uint64 startBlock; // `prepBlock`: block of the first prepared key
    uint8 n;
    bool resilient; // prepared keys carry escrows (§6.10)
    uint16 keyMask; // roster bits with a prepared key
    uint8 round; // prepared shuffle rounds
    bool ready; // the final deck is stored
    /// @dev The participants still match the recorded fingerprint: further submissions are
    ///      accepted, and `startHand` adopts the preparation if the next roster equals `roster`.
    bool fingerprintMatches;
    uint8[] roster; // seats of the participant set, ascending
    Point J; // `J_next`, valid once every key is in
    bytes32 deckChain; // DeckHash of the last prepared round's output (D0 before round 0)
}

/// @notice A table's summary for lobbies (§4.6): what never changes after creation, plus the
///         current bot limits and chat switch (a private table's host may change them, §4.3).
struct TableInfo {
    uint64 createdBlock; // the block of `createTable`
    uint8 maxSeats;
    TableMode mode;
    uint8 dynamicPenalty; // §4.1: 0 = off, else 50, 75 or 100
    bool isPrivate; // inviteSigner != 0; never changes (§4.3)
    uint32 actionTimeout; // seconds (§4.4)
    uint128 smallBlind;
    uint128 bigBlind;
    uint128 minBuyIn;
    uint128 maxBuyIn;
    uint128 bond;
    address host;
    address hostOperator;
    uint8 maxMediumBots;
    uint8 maxStrongBots;
    bool chat;
    string name;
}
