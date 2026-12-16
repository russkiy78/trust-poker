// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {PointS} from "./G1.sol";
import {
    Point,
    KeyProof,
    SessionGrant,
    TableParams,
    HandState,
    Street,
    SeatStatus,
    BotKind,
    RedealStep
} from "../interfaces/ITrustPokerTypes.sol";

/// @title Storage model of the Trust Poker core (docs/ARCHITECTURE.md section 4).
/// @notice All tables live in one core contract, keyed by `tableId`. Per-hand data reuses
///         the same storage slots of the table (A9): every field is re-initialized at the
///         state where it starts to matter, and nothing is read before that.

/// @dev Highest number of seats at a table (docs/PROTOCOL.md section 4.1).
uint256 constant MAX_SEATS = 9;
/// @dev "No seat / no roster index" marker.
uint8 constant NONE = type(uint8).max;
/// @dev `D0 = DeckHash(deck_0)` (docs/PROTOCOL.md section 1): the deck chain of every hand starts here.
bytes32 constant D0 = 0xc5880d132b9ae2bcd415380c6da43ba4140b60085ea57c6e6506273975e3a4c4;

/// @notice How the pot of a hand in `Settle` is distributed.
/// @dev `Normal`: best hands among the non-folded players (docs/PROTOCOL.md section 10).
///      `Split`: every remaining player failed at its hole cards; their hands count as equal
///      (section 8.5).
enum SettleKind {
    Normal,
    Split
}

/// @notice One seat (docs/PROTOCOL.md sections 4.2 and 4.5). Slot 0 is fully packed.
/// @dev `owner` locks and receives funds and is the identity in proof contexts; `operator`
///      sends all game calls. `grantId` is zero for a seat joined without a session grant.
///      `sitOutSince` is a `uint32` timestamp (good until 2106), so that `postToEnter`, read by
///      `startHand` with `established`, shares slot 0.
struct Seat {
    address owner;
    SeatStatus status;
    bool established;
    bool leaveRequested;
    bool sitOutNext;
    bool postToEnter; // section 5 rule 5a
    uint8 strikes;
    uint16 handsSinceStrike;
    uint32 sitOutSince;
    address operator;
    BotKind botKind; // section 4.2; packs with `operator`
    uint128 stack;
    uint128 bond;
    bytes32 grantId;
    PointS encPk; // seat key (section 4.2, 6.13)
}

/// @notice One used card of the hand (docs/ARCHITECTURE.md sections 4 and 5.5). After a new deck
///         (docs/PROTOCOL.md section 9.3) the community slots of the empty board positions hold its
///         cards.
/// @dev `tag` is the `handId` the meta fields (`mask`, `partMask`, `recMask`, `cardId`) belong to. A
///      slot whose tag differs from the current hand reads as all of them 0, so meta needs no reset
///      per hand. The accumulator `acc` is meaningful only while `mask | partMask != 0` (the first
///      share or part overwrites it); the recovery accumulator `rec` (section 8.11) likewise with
///      `recMask`. Points take 3 slots each (A11).
struct CardSlot {
    PointS c1;
    PointS c2;
    PointS acc;
    uint64 tag;
    uint16 mask; // participants whose share (strict hand, new deck) or board-key share is in `acc`
    uint8 cardId;
    uint16 recMask; // helpers whose recovery share is in `rec`
    uint16 partMask; // resilient hand, first deck: participants whose hand-key part is in `acc` (6.4)
    PointS rec;
}

/// @notice A holder's two hole cards re-encrypted under a new deck's key (docs/PROTOCOL.md
///         section 9.2): index 0 = deck index `i`, 1 = `i + n`.
struct Reenc {
    PointS[2] h1;
    PointS[2] h2;
}

/// @notice Running sums of one pair (candidate, target) of an exclusion pass (section 9.3):
///         `s1 = Σ B1`; `z = Σ B2` after the blind step, minus every opening after the open step.
struct PetPair {
    PointS s1;
    PointS z;
}

/// @notice A penalty a seat paid in the current hand, from its bond and from its stack
///         (docs/PROTOCOL.md section 8): what goes back to it if nobody can receive the pool
///         (section 10.4). One slot per seat.
struct Paid {
    uint128 fromBond;
    uint128 fromStack;
}

/// @notice A new deck (docs/PROTOCOL.md section 9), reused by every generation of every hand.
/// @dev `cand*` hold the candidates of the last generation whose shuffle finished; `blindMask[k]`
///      and `openMask[k]` (holders that covered candidate `k` in the current pass) are reset when a
///      pass starts. `pairs` are indexed `(k − passStart) · targets + t`; the first blind of a
///      candidate overwrites its pairs, so stale sums are never read.
///      Candidates: at most `5 + 2m = 21` with `m <= 8` holders (section 9.2; a community failure
///      folds at least one of the 9 seats). Pairs of one exclusion pass (section 9.3): at most
///      `q · targets` with `q = 5 − board` candidates and `targets = 2m + board`, largest for an
///      empty board: `5 · 16 = 80`.
struct Redeal {
    RedealStep step;
    uint8 round; // shuffle round, 0 .. holders − 1
    uint8 passStart;
    uint8 passEnd;
    uint32 cleanMask;
    uint16[21] blindMask;
    uint16[21] openMask;
    PointS[21] candC1;
    PointS[21] candC2;
    Reenc[9] reenc; // by roster index
    PetPair[80] pairs;
}

/// @notice The current (or last) hand of a table. Arrays indexed by roster index unless noted.
struct Hand {
    // ---- header (slot 0; `phaseBlock` and `posters` open slot 1)
    HandState state;
    Street street;
    uint8 n;
    uint8 buttonSeat;
    uint8 sbSeat; // positional small-blind seat; see `sbPosted`
    uint8 bbSeat;
    uint8 toAct; // roster index, NONE outside `Bet`
    uint8 shuffleRound;
    bool sbPosted; // false: no participant at `sbSeat`, no small blind (section 5 rule 5)
    SettleKind settleKind;
    uint64 deadline;
    uint64 startBlock;
    bool runoutHands; // `Runout` step 2 (hands); false in step 1 (board), section 6.7
    /// @dev Open phase or tier of `Reveal`, `Runout` and `Showdown` (sections 6, 6.8, 6.11): 0 = phase
    ///      A, 1 .. 6 = the tiers of phase B (`HandOps.TIER_*`).
    uint8 tier;
    /// @dev Generation of the current deck: 0 = the hand's first deck (section 9.1).
    uint8 deckGen;
    /// @dev A resilient hand (section 6.1): a resilient table and `n >= 3`; its keys carry escrows.
    bool resilient;
    /// @dev Roster index of the recovered seat (section 8.11), NONE if none. Its shares of the first
    ///      deck's unrevealed community cards are recovered while `recPendingMask` is not empty.
    uint8 recovered;
    /// @dev Section 6.11: the current phases have a designated contender (three or more contenders
    ///      for community cards); `designated` is its roster index once drawn (NONE before);
    ///      `phaseBlock` is the block `b` of the draw (the block that entered the state).
    bool designate;
    uint8 designated;
    uint64 phaseBlock;
    /// @dev Roster index of the last player that raised in `Bet[River]`, NONE without one; in
    ///      `Showdown` the opener (section 6.8).
    uint8 opener;
    /// @dev Roster bits of the posters (section 5 rule 5a). Each posted a dead small blind
    ///      of exactly `smallBlind` (a poster has `stack >= BB + SB`), so the hand's dead money is
    ///      `count(posters) * smallBlind`; it belongs to the lowest pot level (section 10.2).
    uint16 posters;
    // ---- roster bitmasks (slot 1, after `phaseBlock` and `posters`), bit i = roster index i
    uint16 keyMask; // submitted hand keys
    uint16 obligedMask; // seats with an own obligation when the current state was entered
    uint16 pendingMask; // seats whose own obligation in the current state is not yet fulfilled
    uint16 actedMask;
    uint16 foldedMask;
    uint16 allInMask;
    uint16 releasedMask; // folded holders that delivered every unrevealed community card
    uint16 offenderMask; // seats penalized in this hand
    uint16 toActMask; // `Bet`: active players who still have to act in this round (section 7.4)
    uint16 holders; // holders of the current deck (section 6): every participant for deckGen 0
    uint16 recObligedMask; // helpers with a recovery obligation in the current phase (section 8.11)
    uint16 recPendingMask; // helpers whose recovery shares of the current phase are still missing
    uint16 struckMask; // seats with a strike in this hand without a penalty: forced mucks (8.5, 8.9)
    uint16 frozenMask; // seats with a frozen amount (section 8.12)
    uint16 burnMask; // frozen amounts a new deck made lost: burned at the end of the hand (section 8.12)
    // ---- roster
    uint8[9] roster; // seat index per roster index, ascending
    uint8[9] rosterPos; // per seat index: roster index + 1, 0 = not in the hand
    uint8[5] board; // card ids: flop 1..3, turn, river; 0 = not revealed
    // ---- betting (section 7)
    uint128 currentBet;
    uint128 raiseIncrement;
    /// @dev Penalties charged in this hand (section 8), shared at its end among the participants
    ///      that were not penalized, or returned to their payers if there are none (section 10.4).
    ///      0 in `Idle`.
    uint128 penaltyPool;
    uint128[9] contribution;
    uint128[9] streetAmount;
    uint128[9] level;
    // ---- penalties paid in this hand (section 10.4), valid for the bits of `offenderMask`
    Paid[9] paid;
    // ---- frozen amounts (section 8.12), valid for the bits of `frozenMask`
    uint128[9] frozenBond; // taken from the bond
    uint128[9] frozenStack; // taken from the stack
    uint32[9] withheld; // deck indices of the community cards the seat owed shares for
    // ---- keys and shuffle (section 6.1, 6.2)
    PointS[9] pk; // hand keys
    PointS[9] bpk; // board keys of a resilient hand (section 6.1)
    /// @dev Joint key of the current deck: `Σ Q` over its holders, `Q = pk + bpk` (sections 1, 6.1,
    ///      9.1).
    PointS J;
    /// @dev DeckHash of the last accepted deck of the current shuffle: D0 before round 0 (section 6.2).
    bytes32 deckChain;
    /// @dev Resilient hands (section 6.13): keccak256(abi.encode(bpk, A, ct)) of each participant's
    ///      escrow. The data is in the `KeySubmitted` event; recovery helpers and complaints re-supply it.
    bytes32[9] escrowHash;
    // ---- used cards, deck indices 0 .. 2n+7 (2n + 8 = 26 for 9 players, section 6.3)
    CardSlot[26] cards;
    // ---- new deck after a community failure (section 9)
    Redeal redeal;
}

/// @notice Preparation of the next hand (docs/PROTOCOL.md section 6.10): keys and shuffle of hand
///         `handId` made while the hand before it is played. Optional work: nothing here arms a
///         deadline or creates an obligation; `startHand` adopts it or discards it.
/// @dev Arrays are indexed by the preparation's roster index (seats of `players`, ascending).
///      `deck` holds `c1`, `c2` of the stored cards of the final deck (section 6.3), card `idx` at
///      `2·idx` and `2·idx + 1`, indexed like `Hand.cards`; `startHand` copies them when it adopts
///      a ready deck.
struct Prep {
    // ---- header (one slot)
    uint64 handId; // the hand it prepares; it is current only while equal to `Table.handId + 1`
    uint64 startBlock; // block of the first submission (`prepBlock`, section 6.10)
    uint16 players; // seat bitmask P
    uint16 keyMask; // roster bits with a submitted key
    uint8 n;
    uint8 round; // prepared shuffle rounds
    bool ready; // the final deck is stored
    bool resilient; // a resilient table and `n >= 3`: prepared board keys with escrows (section 6.10)
    // ---- fingerprint of the participants: keccak256 chain of (seat, owner, encPk) in roster order
    bytes32 fingerprint;
    uint8[9] roster;
    PointS[9] pk;
    PointS[9] bpk;
    PointS J;
    bytes32 deckChain;
    bytes32[9] escrowHash;
    PointS[52] deck;
}

/// @notice A table (docs/PROTOCOL.md section 4).
struct Table {
    TableParams params;
    address host; // the creator, every table
    uint64 createdBlock; // section 4.6: packs with `host`
    address hostOperator; // the caller of `createTable`
    address inviteSigner;
    uint64 handId;
    bool hasHistory;
    uint8 lastBBSeat;
    uint8 lastSBSeat;
    uint8 seated; // occupied seats
    Seat[9] seats;
    /// @dev Seat index + 1 per address, 0 = none. Holds both the owner and the operator of every
    ///      seat, so an address is tied to at most one seat per table in either role (section 4.5).
    mapping(address account => uint8) seatOf;
    /// @dev Strikes an owner had when its seat was vacated, at most `strikeLimit - 1`; restored on
    ///      its next join at this table, so leaving and rejoining does not clear them (section 8.9).
    mapping(address owner => uint8) strikesOf;
    Hand hand;
    Prep prep;
}

/// @notice Terms and usage of a session grant (docs/PROTOCOL.md section 4.5), recorded on
///         first use. `spent` never decreases.
struct GrantState {
    address owner;
    uint64 expiry;
    uint128 maxLock;
    uint128 spent;
}

/// @notice Core-wide session-grant state (grants may span tables).
struct Sessions {
    mapping(bytes32 grantId => GrantState) grants;
    mapping(address owner => mapping(bytes32 grantId => bool)) revoked;
}

/// @notice Arguments of `join` (bundled to keep the library call within the stack limit).
struct JoinArgs {
    uint8 seat;
    uint128 buyIn;
    BotKind botKind;
    Point encPk;
    KeyProof keyProof;
    bytes inviteSig;
    SessionGrant grant;
    bytes grantSig;
}

/// @notice Constructor immutables of the core, handed to the linked libraries.
struct Deps {
    bytes32 domainSeparator; // EIP-712 domain of the core
    address bank;
    address cardTable;
    address sigma; // SigmaVerifier (§2.2, §2.3, §2.5, §2.8)
    address shuffle; // ShuffleVerifier (§2.4)
}
