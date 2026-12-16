// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {
    Point,
    KeyProof,
    DleqProof,
    TableParams,
    HandState,
    Street,
    Action,
    HandOutcome,
    ShareBatch,
    KeyEscrow,
    HandKeys,
    ReencProof,
    BlindProof,
    SessionGrant,
    Obligation,
    TableView,
    HandView,
    NextHandView,
    RedealView,
    BotKind,
    TableInfo
} from "./ITrustPokerTypes.sol";

/// @title Trust Poker core interface.
/// @notice One singleton contract hosts all tables, addressed by `tableId`.
///         Normative rules: docs/PROTOCOL.md (§ references). Design: docs/ARCHITECTURE.md.
///         Every state-changing call either fulfils an obligation of the caller's seat,
///         manages the caller's own seat, or is a permissionless trigger (`startHand`,
///         `timeout`, `settle`, `evict`, `designate`) whose effect depends only on state. An
///         escrow complaint (`complainEscrow`) is the recipient seat's own call; its effect
///         depends only on state and on the evidence it carries (§6.13).
///         A seat has an owner (funds, proof-context identity) and an operator (sender of all
///         game calls), see §4.5. Without a session grant both are the caller of `join`.
interface ITrustPoker {
    // ------------------------------------------------------------------ events

    /// @dev `host`: the creator (§4.1), the grant owner when sent through a session grant.
    event TableCreated(uint256 indexed tableId, address indexed host, TableParams params);
    event InviteSignerChanged(uint256 indexed tableId, address inviteSigner);
    /// @dev A private table's host changed its bot limits or chat switch (§4.3).
    event TableRulesChanged(uint256 indexed tableId, uint8 maxMediumBots, uint8 maxStrongBots, bool chat);

    event SeatJoined(
        uint256 indexed tableId,
        uint8 indexed seat,
        address indexed owner,
        address operator,
        bytes32 grantId,
        uint128 buyIn,
        BotKind botKind,
        Point encPk
    );
    /// @dev `released` (stack and bond) went to `owner`.
    event SeatLeft(uint256 indexed tableId, uint8 indexed seat, address indexed owner, uint128 released);
    event OperatorChanged(
        uint256 indexed tableId, uint8 indexed seat, address oldOperator, address newOperator
    );
    event GrantRevoked(address indexed owner, bytes32 indexed grantId);
    event SeatStatusChanged(uint256 indexed tableId, uint8 indexed seat, uint8 status);
    event ToppedUp(uint256 indexed tableId, uint8 indexed seat, uint128 stackAdded, uint128 bondAdded);

    /// @dev `posters`: roster bits (bit i = `roster[i]`) of the players who posted to enter (§5
    ///      rule 5a): each posted the big blind live and the small blind dead. `resilient`: the
    ///      hand's keys carry escrows (§6.1).
    event HandStarted(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8[] roster,
        uint8 buttonSeat,
        uint8 sbSeat,
        uint8 bbSeat,
        uint16 posters,
        bool resilient
    );
    event StateChanged(
        uint256 indexed tableId, uint64 indexed handId, HandState state, Street street, uint64 deadline
    );

    /// @dev `pk` is the hand key, `bpk` the board key of a resilient hand (`O` in a strict hand),
    ///      `escrow` the escrow of the board key (empty in a strict hand); clients read `A` and `ct`
    ///      from here (§6.1, §6.13).
    event KeySubmitted(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        Point pk,
        Point bpk,
        KeyEscrow escrow
    );
    /// @dev An accepted escrow complaint (§6.13). `prepared`: about a prepared key; the preparation
    ///      of `handId` was discarded and nobody was penalized.
    event EscrowComplaint(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed dealerSeat,
        uint8 complainerSeat,
        bool prepared
    );
    event JointKeyReady(uint256 indexed tableId, uint64 indexed handId, Point J);

    /// @dev Output deck of an intermediate shuffle round (§6.2), the next round's input: card `i`
    ///      has `c1` at `deck[2i]` and `c2` at `deck[2i+1]`.
    event ShuffleRound(uint256 indexed tableId, uint64 indexed handId, uint8 indexed round, Point[104] deck);
    event DeckFinal(uint256 indexed tableId, uint64 indexed handId);

    /// @dev A new deck after a community failure (§9.1): generation `deckGen`, its holders (seats,
    ///      ascending) and their joint key.
    event RedealStarted(
        uint256 indexed tableId, uint64 indexed handId, uint8 deckGen, uint8[] holders, Point J
    );
    /// @dev A holder's two hole cards (deck indices `i`, `i + n`) re-encrypted under the new deck's
    ///      key (§9.2 step 1).
    event HolesReencrypted(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        uint8 deckGen,
        Point[2] holeH1,
        Point[2] holeH2
    );
    /// @dev Round `round` of the new deck (§9.2 step 2): its output deck, the next round's input.
    event RedealRound(
        uint256 indexed tableId, uint64 indexed handId, uint8 indexed round, uint8 deckGen, Point[104] deck
    );
    /// @dev Blinded differences of `seat` for `candidates` (§9.3 step 1), candidate-major over the
    ///      targets.
    event Blinded(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        uint8[] candidates,
        Point[] b1,
        Point[] b2
    );
    /// @dev Openings of `seat` for `candidates` (§9.3 step 2), candidate-major over the targets.
    event Opened(
        uint256 indexed tableId, uint64 indexed handId, uint8 indexed seat, uint8[] candidates, Point[] e
    );
    /// @dev A pass of the exclusion ended (§9.3 step 3): candidates `[passStart, passEnd)` tested,
    ///      `cleanMask` = every clean candidate so far.
    event PassTested(
        uint256 indexed tableId, uint64 indexed handId, uint8 passStart, uint8 passEnd, uint32 cleanMask
    );
    /// @dev The designated contender of the current phases (§6.11).
    event Designated(uint256 indexed tableId, uint64 indexed handId, uint8 indexed seat);
    /// @dev A recovery started (§8.11): the other participants owe recovery shares of
    ///      `recoveredSeat` for the deck indices of `cardMask`.
    event RecoveryStarted(
        uint256 indexed tableId, uint64 indexed handId, uint8 indexed recoveredSeat, uint64 cardMask
    );
    /// @dev Recovery shares of `seat` for the recovered seat (§8.11).
    event RecoverySharesSubmitted(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        uint8 recoveredSeat,
        uint8[] cards,
        Point[] d
    );

    event SharesSubmitted(
        uint256 indexed tableId, uint64 indexed handId, uint8 indexed seat, uint8[] cards, Point[] d
    );
    /// @dev Community cards when revealed (§6.6); hole cards of the live players at settlement
    ///      (§10.1).
    event CardRevealed(uint256 indexed tableId, uint64 indexed handId, uint8 deckIndex, uint8 cardId);

    event ActionTaken(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        Action action,
        uint128 streetTotal,
        bool timedOut
    );
    /// @dev `forced`: a hole failure at the deadline (§8.5), which costs a strike.
    event Mucked(uint256 indexed tableId, uint64 indexed handId, uint8 indexed seat, bool forced);

    /// @dev `penalty` goes into the hand's penalty pool (`HandView.penaltyPool`), shared at the end
    ///      of the hand (`PenaltiesShared`), or returned to its payers if nobody can receive it
    ///      (`PenaltiesReturned`, §10.4).
    event OffenderPenalized(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        uint128 penalty,
        uint8 strikes,
        bool folded
    );

    event PotAwarded(
        uint256 indexed tableId, uint64 indexed handId, uint8 level, uint128 amount, uint8[] winners
    );
    /// @dev End of a hand with a non-empty penalty pool (§10.4), emitted before `HandEnded`: `amount`
    ///      is shared equally among `seats` (the participants not penalized in the hand), odd chips
    ///      one each to the first `amount % seats.length` of them; `seats` are in clockwise order
    ///      from the first seat after the button.
    event PenaltiesShared(uint256 indexed tableId, uint64 indexed handId, uint128 amount, uint8[] seats);
    /// @dev End of a hand in which every participant was penalized (§10.4), before `HandEnded`:
    ///      nobody can receive the pool `amount`, so each of `seats` (in seat order) got back what
    ///      it paid (its `OffenderPenalized.penalty`), to its bond and stack as taken.
    event PenaltiesReturned(uint256 indexed tableId, uint64 indexed handId, uint128 amount, uint8[] seats);
    /// @dev A failing contender's frozen amount (§8.12): `fromBond` and `fromStack` were taken from its
    ///      bond and stack and are held apart from the penalty pool until the end of the hand.
    ///      `withheld`: the deck indices of the community cards it owed shares for.
    event Frozen(
        uint256 indexed tableId,
        uint64 indexed handId,
        uint8 indexed seat,
        uint128 fromBond,
        uint128 fromStack,
        uint32 withheld
    );
    /// @dev End of a hand with a frozen amount (§8.12), before `HandEnded`: `burned` = a new deck
    ///      replaced one of its withheld cards and `amount` was burned (`IBank.burn`, no address
    ///      receives it); otherwise it was returned to the seat's bond and stack as taken.
    event FrozenSettled(
        uint256 indexed tableId, uint64 indexed handId, uint8 indexed seat, uint128 amount, bool burned
    );
    event HandEnded(uint256 indexed tableId, uint64 indexed handId, HandOutcome outcome);

    // ------------------------------------------------------------------ errors

    error TableNotFound();
    error InvalidParams();
    error NotHost();
    error ZeroInviteSigner();
    /// @notice A table name above 20 characters or 80 bytes (§4.1).
    error NameTooLong();
    /// @notice A declared bot when the table's limit for its kind is reached (§4.2).
    error BotLimitReached();

    error SeatOutOfRange();
    error SeatTaken();
    error AlreadySeated();
    error NotSeated();
    error BuyInOutOfRange();
    error BadInvite();
    error InHand();
    error NotOwner();
    error NotOperator();
    error InvalidGrant();
    error InvalidConsent();
    error ExpiredGrant();
    error RevokedGrant();
    error GrantBudgetExceeded();
    error NotSittingOut();
    error SitInNotAllowed();
    error PostNotAllowed();
    error EvictTooEarly();

    error WrongState();
    error NotEnoughReadySeats();
    error DeadlineNotReached();
    error NotObligated();
    error AlreadyFulfilled();

    error InvalidProof();
    error IdentityKey();
    error DuplicateKey();
    error IdentityJointKey();
    /// @notice An escrow of the wrong shape (§6.13), a board key or an escrow given in a strict hand,
    ///         one missing in a resilient hand, or an escrow that does not match the stored hash.
    error InvalidEscrow();
    /// @notice An escrow complaint whose decrypted share matches the dealer's commitment (§6.13).
    error InvalidComplaint();
    error CommitmentMismatch();
    error BadCardSet();
    error BatchTooLarge();
    /// @notice A contender's share in the block that opened a phase with a designated contender,
    ///         whose draw needs that block's hash (§6.11).
    error DesignationPending();

    error NotYourTurn();
    error IllegalAction();
    error RaiseTooSmall();
    error RaiseClosed();
    error InsufficientStack();
    error MuckNotAllowed();
    /// @notice A betting action or muck names another hand, street or current bet than the turn it
    ///         would act in (§7.2): a delayed transaction never acts in a later turn.
    error StaleAction();

    // ------------------------------------------------------------------ tables (§4.1, §4.3)

    /// @notice Direct mode (`grant.session == address(0)` and `grantSig` empty): the caller is the
    ///         host. Grant mode: the caller must be `grant.session` and the host is `grant.owner`
    ///         (§4.1); nothing is locked. The caller is the host operator in both modes.
    function createTable(TableParams calldata params, SessionGrant calldata grant, bytes calldata grantSig)
        external
        returns (uint256 tableId);

    /// @notice Host or host operator of a private table; `newSigner != 0`. Revokes all earlier
    ///         invites.
    function setInviteSigner(uint256 tableId, address newSigner) external;

    /// @notice Host or host operator of a private table (§4.3): bot limits
    ///         (`maxMediumBots + maxStrongBots <= maxSeats - 1`) and chat switch. The limits bind
    ///         later joins only.
    function setTableRules(uint256 tableId, uint8 maxMediumBots, uint8 maxStrongBots, bool chat) external;

    // ------------------------------------------------------------------ seats (§4.2, §4.5)

    /// @notice Direct mode (`grant.session == address(0)` and `grantSig` empty): the caller is
    ///         owner and operator. Grant mode: the caller must be `grant.session`; the seat owner
    ///         is `grant.owner`, whose funds are locked within the grant budget.
    /// @param inviteSig EIP-712 `Invite(uint256 tableId,address player)` signature for the owner;
    ///        empty for public tables.
    /// @param grantSig Owner's EIP-712 signature (ECDSA or ERC-1271) over `grant`.
    /// @param botKind The seat's self-declaration (§4.2); a declared bot is rejected
    ///        (`BotLimitReached`) when the table's limit for its kind is reached.
    /// @param encPk The seat key (§4.2, §6.13), not `O`.
    /// @param keyProof Schnorr proof (§2.2) for `encPk` with a `seat`-domain context (handId = 0,
    ///        the seat and its owner).
    function join(
        uint256 tableId,
        uint8 seat,
        uint128 buyIn,
        BotKind botKind,
        Point calldata encPk,
        KeyProof calldata keyProof,
        bytes calldata inviteSig,
        SessionGrant calldata grant,
        bytes calldata grantSig
    ) external;

    /// @notice Owner or operator. A grant operator's lock counts against the grant budget.
    function topUp(uint256 tableId, uint128 amount) external;
    /// @notice Owner or operator. A grant operator's lock counts against the grant budget.
    function topUpBond(uint256 tableId) external;
    /// @notice Owner or operator.
    function sitOut(uint256 tableId) external;
    /// @notice Owner or operator.
    function sitIn(uint256 tableId) external;
    /// @notice Owner or operator (§4.2, §5 rule 5a). `on`: the seat posts the big blind live and
    ///         the small blind dead to be dealt in at the next hand instead of waiting for the big
    ///         blind. Turning it on requires no strikes (`PostNotAllowed`).
    function postToEnter(uint256 tableId, bool on) external;
    /// @notice Owner or operator. Funds go to the owner.
    /// @dev Named `leaveTable` because `leave` is reserved in future Solidity versions.
    function leaveTable(uint256 tableId) external;
    /// @notice Anyone, after `maxSitOutTime` of sitting out. Funds go to the owner.
    function evict(uint256 tableId, uint8 seat) external;

    /// @notice Owner only. Replaces the operator of the caller's seat at once, also mid-hand.
    /// @param consentSig EIP-712 `OperatorConsent(uint256 tableId,address owner,address operator)`
    ///        signature by `newOperator` (ECDSA or ERC-1271) in the core's domain; not needed when
    ///        `newOperator` is the owner (§4.5).
    function setOperator(uint256 tableId, address newOperator, bytes calldata consentSig) external;

    /// @notice Blocks further locks through grant `grantId` of the caller (the grant owner).
    function revokeGrant(bytes32 grantId) external;

    // ------------------------------------------------------------------ hand (§5, §6)

    function startHand(uint256 tableId) external;

    /// @notice The caller's keys (§6.1): its hand key with a `hand`-domain proof; in a resilient hand
    ///         also its board key with an `escrow`-domain proof and the board key's escrow (§6.13).
    ///         Strict hand: `bpk = O` and an empty escrow.
    function submitKey(uint256 tableId, HandKeys calldata keys) external;

    /// @notice A recipient's complaint about the escrow share of `dealerSeat` encrypted to it
    ///         (§6.13), in hand `handId` (the current hand, or the open preparation's). `escrow` is
    ///         the dealer's escrow as in its `KeySubmitted` event; `K = sk_enc·bpk_dealer` with a
    ///         complaint proof (§2.9). Reverts `InvalidComplaint` if the share is correct.
    function complainEscrow(
        uint256 tableId,
        uint64 handId,
        uint8 dealerSeat,
        KeyEscrow calldata escrow,
        Point calldata K,
        DleqProof calldata proof
    ) external;

    /// @notice Rounds 0..n-2 (§6.2): `deckIn` must hash to the hand's deck chain; `proof` is a
    ///         shuffle proof (§2.4, 6,080 bytes) of `deckOut` from `deckIn` under the hand's `J`.
    function submitShuffle(
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external;

    /// @notice Round n-1: as `submitShuffle`; the used cards of `deckOut` are stored (§6.3).
    function submitShuffleLast(
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external;

    /// @notice The caller's hole cards re-encrypted under the new deck's key (§9.2 step 1, every
    ///         holder, folded or not): `(holeH1[k], holeH2[k])` for deck indices `i` and `i + n`,
    ///         with a re-encryption proof (§2.5). The last one opens the shuffle.
    function submitReencrypt(
        uint256 tableId,
        Point[2] calldata holeH1,
        Point[2] calldata holeH2,
        ReencProof calldata holeProof
    ) external;

    /// @notice The caller's shuffle round of a new deck (§9.2 step 2, every holder, folded or not,
    ///         in roster order): `deckOut` from `deckIn` under the new deck's key (deck chain from
    ///         `D0`). The last round stores the candidates.
    function submitRedeal(
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external;

    /// @notice Blinded differences of the caller (§9.3 step 1) for `candidates` of the current pass
    ///         that it has not covered yet, each with every target: `b1`, `b2` candidate-major
    ///         (entry `j · targets + t`), one blinding proof (§2.8) for all of them.
    function submitBlinds(
        uint256 tableId,
        uint8[] calldata candidates,
        Point[] calldata b1,
        Point[] calldata b2,
        BlindProof calldata proof
    ) external;

    /// @notice Openings of the caller (§9.3 step 2): `e = q·S1` for every target of `candidates`,
    ///         candidate-major, with one share proof (§2.3, `P = Q`, the full key) over the pairs'
    ///         `S1` from `redealView`.
    function submitOpenings(
        uint256 tableId,
        uint8[] calldata candidates,
        Point[] calldata e,
        DleqProof calldata proof
    ) external;

    // ------------------------------------------------------------------ next hand (§6.10)

    /// @notice The keys of the next hand `handId` (= current hand + 1), prepared while the current
    ///         hand is past its deal (§6.10). As `submitKey` for that hand and the roster of the
    ///         current hand; the first one opens the preparation. `participants` is the fingerprint F
    ///         the keys were made for (§11 prepared keys); another current F reverts `StaleAction`.
    ///         No obligation, deadline or penalty; `startHand` adopts or discards it.
    function submitNextKey(uint256 tableId, uint64 handId, bytes32 participants, HandKeys calldata keys)
        external;

    /// @notice A prepared shuffle round 0..n-2 of hand `handId` (§6.10), as `submitShuffle` with
    ///         the preparation's `J` and deck chain.
    function submitNextShuffle(
        uint256 tableId,
        uint64 handId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external;

    /// @notice The last prepared shuffle round of hand `handId` (§6.10): stores its final deck.
    function submitNextShuffleLast(
        uint256 tableId,
        uint64 handId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external;

    /// @notice Decryption shares of the caller. Valid in `DealHole`, `Reveal`, `Runout`,
    ///         `Showdown`; the card sets must match the caller's obligations, and every batch holds
    ///         hole cards only or community cards only. In a resilient hand the `DealHole`
    ///         transaction carries, besides the other players' hole cards (`P = Q`), the hand-key
    ///         parts of the five community cards (`P = pk`, §6.4), and the first deck's community
    ///         cards then take board-key shares (`P = bpk`, §6.6); every other share is made with
    ///         the full key `Q`. In the phased states (§6) only obligations of the current phase or
    ///         tier are open; a contender's share while the draw of a designated contender still
    ///         needs the hash of the block that opened it reverts `DesignationPending` (§6.11).
    ///         The recovered seat of a running recovery may deliver its own shares of every card of
    ///         the recovery here, which ends the recovery (§8.11).
    function submitShares(uint256 tableId, ShareBatch[] calldata batches) external;

    /// @notice Recovery shares of the caller for the recovered seat (§8.11): for each owed card
    ///         `λ_j·s_ij·c1` with share proofs for `P = λ_j·P_ij` (`P_ij` from the board key
    ///         `bpk_i`). `escrow` is the recovered seat's escrow from its `KeySubmitted` event (the
    ///         core keeps only its hash).
    function submitRecoveryShares(uint256 tableId, KeyEscrow calldata escrow, ShareBatch[] calldata batches)
        external;

    /// @notice Betting action (§7). `handId`, `street` and `currentBet` name the turn the action
    ///         answers, as read from `handView`; any difference reverts `StaleAction` (§7.2).
    ///         `release` is accepted only with `Action.Fold` (§6.5); a fold while community cards
    ///         are unrevealed must carry release shares for exactly those cards (`BadCardSet`
    ///         otherwise).
    function act(
        uint256 tableId,
        uint64 handId,
        Street street,
        uint128 currentBet,
        Action action,
        uint128 raiseTo,
        ShareBatch[] calldata release
    ) external;

    /// @notice Give up the pot at showdown of hand `handId` (§6.8), in the caller's step; another hand
    ///         reverts `StaleAction`.
    function muck(uint256 tableId, uint64 handId) external;

    /// @notice Anyone, in a later block than the one that opened the current phases: fixes a pending
    ///         draw of the designated contender (§6.11) and does nothing else. Reverts
    ///         `DesignationPending` in that block; changes nothing without a pending draw.
    function designate(uint256 tableId) external;

    /// @notice Anyone, after the deadline (§8).
    function timeout(uint256 tableId) external;

    /// @notice Anyone, in `Settle` (§6.9, §10).
    function settle(uint256 tableId) external;

    // ------------------------------------------------------------------ views

    function tableView(uint256 tableId) external view returns (TableView memory);
    /// @notice The seat `account` is tied to as owner or operator (§4.5), and its owner;
    ///         `seated = false` if none.
    function seatOf(uint256 tableId, address account)
        external
        view
        returns (bool seated, uint8 seat, address owner);
    /// @notice The table's current bot limits and chat switch (§4.1).
    function tableRules(uint256 tableId)
        external
        view
        returns (uint8 maxMediumBots, uint8 maxStrongBots, bool chat);
    function handView(uint256 tableId) external view returns (HandView memory);
    function obligations(uint256 tableId) external view returns (Obligation[] memory);
    /// @notice The preparation of the next hand (§6.10), if one is open.
    function nextHand(uint256 tableId) external view returns (NextHandView memory);

    /// @notice Ciphertext and accumulator of a used card of the current hand.
    /// @return c1 First component of the final-deck ciphertext.
    /// @return c2 Second component of the final-deck ciphertext.
    /// @return acc Affine sum of the included shares; for a first-deck community card of a
    ///         resilient hand also of the hand-key parts delivered in `DealHole` (§6.4), which
    ///         `mask` does not count.
    /// @return mask Roster bitmask of the included shares.
    /// @return cardId Card id 1..52, or 0 if not revealed.
    function card(uint256 tableId, uint8 deckIndex)
        external
        view
        returns (Point memory c1, Point memory c2, Point memory acc, uint16 mask, uint8 cardId);

    /// @notice The exclusion of the current hand's new deck (§9.3); empty arrays outside `Redeal`.
    function redealView(uint256 tableId) external view returns (RedealView memory);

    /// @notice Total locked so far through grant `grantId` (never decreases).
    function grantSpent(bytes32 grantId) external view returns (uint128);
    function grantRevoked(address owner, bytes32 grantId) external view returns (bool);
    /// @notice EIP-712 hash of `grant` in the core's domain: the grant id.
    function grantId(SessionGrant calldata grant) external view returns (bytes32);

    /// @notice The verifier contracts (§3): Σ-protocol proofs and shuffle proofs.
    function sigmaVerifier() external view returns (address);
    function shuffleVerifier() external view returns (address);
    function cardTable() external view returns (address);

    function bank() external view returns (address);
    function nextTableId() external view returns (uint256);

    // ------------------------------------------------------------------ lobby views (§4.6)

    /// @notice The tables where at least one seat is taken: the current block number, their
    ///         number, and the records of positions `start` to `min(start + count, total) - 1` of
    ///         the set (none past the end). The order is unspecified and changes when a table
    ///         leaves the set: read every page at the block the first one returned.
    /// @return blockNumber The block the view was computed at.
    /// @return total The number of open tables.
    /// @return entries Concatenated records, big-endian: tableId (8 bytes), handId (8), hand state
    ///         (1), street (1), maxMediumBots (1), maxStrongBots (1), flags (1: bit 0 chat, bit 1
    ///         private), occupied seats (2, bit i = seat i), seats sitting out (2), then the owner
    ///         (20) of each occupied seat in increasing seat order.
    function openTables(uint256 start, uint256 count)
        external
        view
        returns (uint256 blockNumber, uint256 total, bytes memory entries);

    /// @notice Summaries of the given tables (§4.6); reverts `TableNotFound` for an id of no table.
    function tableInfos(uint256[] calldata ids) external view returns (TableInfo[] memory);
}
