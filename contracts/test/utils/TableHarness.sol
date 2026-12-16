// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test, Vm} from "forge-std/Test.sol";
import {TrustPoker} from "../../src/TrustPoker.sol";
import {PlayChipsBank} from "../../src/PlayChipsBank.sol";
import {TokenBank} from "../../src/TokenBank.sol";
import {TestDollar} from "../../src/dev/TestDollar.sol";
import {CardTable} from "../../src/CardTable.sol";
import {SigmaVerifier} from "../../src/verifiers/SigmaVerifier.sol";
import {ShuffleVerifier} from "../../src/verifiers/ShuffleVerifier.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    KeyEscrow,
    HandKeys,
    DleqProof,
    TableParams,
    TableMode,
    HandState,
    Action,
    ShareBatch,
    ReencProof,
    BlindProof,
    RedealStep,
    RedealView,
    SessionGrant,
    Obligation,
    ObligationKind,
    TableView,
    HandView,
    SeatView,
    SeatStatus,
    BotKind
} from "../../src/interfaces/ITrustPokerTypes.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {D0} from "../../src/core/Types.sol";
import {Lagrange} from "../../src/core/Lagrange.sol";
import {AcceptAllShuffle} from "./AcceptAllVerifier.sol";
import {TestG1} from "./TestG1.sol";
import {SigmaProver} from "./SigmaProver.sol";
import {ShuffleProver} from "./ShuffleProver.sol";
import {DeckRigger} from "./DeckRigger.sol";
import {LobbyRecords} from "./LobbyRecords.sol";

/// @notice TEST ONLY. Deploys the core with the real verifiers (or an accepting shuffle verifier,
///         `_useAcceptingShuffle`), seats simulated players and drives hands through their
///         obligations (docs/ARCHITECTURE.md section 9). Every key, share, shuffle, re-encryption,
///         blind, opening, escrow and recovery share carries a real proof (`SigmaProver`,
///         `ShuffleProver`); in a resilient hand every key carries a correct escrow; the harness
///         tracks the card order through the shuffle rounds, so a deal fixes the final deck (and a
///         new deck, §9) with a chosen permutation in the last round.
///
///         `_checkInvariants()` asserts protocol section 13 invariants 1 and 18 (no penalty pool in
///         `Idle`), 2, 3, 8 and 19 on the current state; invariants 4, 5, 6, 10 and 18 are checked
///         on the `OffenderPenalized`, `PotAwarded`, `CardRevealed`, `PenaltiesShared` and
///         `PenaltiesReturned` events
///         when logs are drained (after each settle, share submission and at the end), invariant 9
///         after the last key of every hand, and invariant 20 on the recovery obligations.
abstract contract TableHarness is Test {
    uint256 internal constant R = TestG1.R;

    /// @notice A simulated player: owner, operator and seat key (`encSk`, protocol §4.2). Hand
    ///         keys derive from (table, handId, seat, owner) like protocol section 11.
    struct Player {
        address owner;
        address op;
        uint256 encSk;
    }

    TrustPoker internal core;
    /// @notice The core's bank. A `TokenBank` suite (`tokenBank`) keeps this type: the harness
    ///         calls only `balanceOf`, `totalLocked` and `totalBurned`, which both banks share.
    PlayChipsBank internal bank;
    /// @notice Set in a suite's constructor to run it on a `TokenBank` core (test/bank/TokenBank.t.sol).
    bool internal tokenBank;
    /// @notice The dollar token of a `TokenBank` core.
    TestDollar internal dollar;
    CardTable internal cardTable;
    SigmaVerifier internal sigma;
    ShuffleVerifier internal shuffleVerifier;
    ShuffleProver internal shuffleProver;
    /// @notice Set by `_useAcceptingShuffle`: shuffle proofs are not checked (DeckRigger decks).
    bool internal acceptingShuffle;

    uint256 internal tid;
    uint256[] internal tableIds;
    address[] internal claimers;
    uint256 internal claimed;
    mapping(uint256 tableId => mapping(uint8 seat => Player)) internal seated;
    address internal stranger = makeAddr("stranger");

    /// @notice The deck chain of the current hand (and of a preparation): the last accepted deck
    ///         and the card id at each position (0 = unknown, accepting-shuffle decks).
    bytes internal chainDeckB; // abi.encode(Point[104]) (legacy codegen cannot copy struct arrays to storage)
    uint8[52] internal chainOrder;
    bytes internal prepDeckB;
    uint8[52] internal prepOrder;

    function _chain() internal view returns (Point[104] memory) {
        return abi.decode(chainDeckB, (Point[104]));
    }

    function _prep() internal view returns (Point[104] memory) {
        return abi.decode(prepDeckB, (Point[104]));
    }

    function _resetChain() internal {
        (Point[104] memory d, uint8[52] memory o) = _initialDeck();
        chainDeckB = abi.encode(d);
        chainOrder = o;
    }

    function _resetPrep() internal {
        (Point[104] memory d, uint8[52] memory o) = _initialDeck();
        prepDeckB = abi.encode(d);
        prepOrder = o;
    }
    /// @notice The hand `prepDeck` belongs to (0 = none).
    uint64 internal prepFor;

    // ------------------------------------------------------------------ deployment

    function setUp() public virtual {
        _deploy();
    }

    /// @notice Real verifiers.
    function _deploy() internal {
        sigma = new SigmaVerifier();
        shuffleVerifier = new ShuffleVerifier();
        shuffleProver = new ShuffleProver(shuffleVerifier.commitmentKey());
        _deployWith(address(sigma), address(shuffleVerifier));
    }

    /// @notice Redeploys with a shuffle verifier that accepts any proof: rounds then carry
    ///         DeckRigger decks with any plaintexts (e.g. a point that is not a card, D17).
    function _useAcceptingShuffle() internal {
        acceptingShuffle = true;
        _deployWith(address(sigma), address(new AcceptAllShuffle()));
    }

    function _deployWith(address sigmaAddr, address shuffleAddr) internal {
        cardTable = new CardTable();
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        if (tokenBank) {
            dollar = new TestDollar();
            predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
            bank = PlayChipsBank(address(new TokenBank(predicted, address(dollar))));
        } else {
            bank = new PlayChipsBank(predicted);
        }
        core = new TrustPoker(address(bank), address(cardTable), sigmaAddr, shuffleAddr);
        assertEq(address(core), predicted, "core address prediction");
        vm.recordLogs();
    }

    /// @notice Proof context as the core computes it (protocol section 1).
    function _ctx(bytes32 domain, uint64 handId, uint8 seat) internal view returns (bytes32) {
        return keccak256(
            abi.encode(domain, block.chainid, address(core), tid, handId, seat, seated[tid][seat].owner)
        );
    }

    /// @notice A proof nonce for the harness's own proofs, derived from the statement
    ///         (deterministic; a real client draws it from a CSPRNG).
    function _nonce(bytes memory statement) internal pure returns (uint256) {
        return TestG1.scalar(abi.encode("nonce", statement));
    }

    // ------------------------------------------------------------------ tables and players

    /// @notice SB 5, BB 10, buy-in 100..2000, 6 seats, every other value default (zero).
    function _params() internal pure returns (TableParams memory p) {
        p.maxSeats = 6;
        p.smallBlind = 5;
        p.bigBlind = 10;
        p.minBuyIn = 100;
        p.maxBuyIn = 2000;
    }

    /// @notice Tables created from now on are strict (protocol §4.1): scenarios of the new deck
    ///         after a community failure (§9), which a resilient table reaches only when recovery
    ///         is not available.
    bool internal strictTables;

    function _createTable(TableParams memory p) internal returns (uint256 id) {
        if (strictTables) p.mode = TableMode.Strict;
        id = core.createTable(p, _noGrant(), "");
        tableIds.push(id);
        tid = id;
    }

    function _player(string memory name) internal returns (Player memory p) {
        p.owner = makeAddr(name);
        p.op = p.owner;
        p.encSk = TestG1.scalar(abi.encode("enc", name));
        claimers.push(p.owner);
        claimed += _fund(p.owner);
    }

    /// @notice Free chips for `owner`: a `claim` (1,000,000 play chips), or with `tokenBank` a
    ///         deposit of the same number of chips in the dollar token. Returns the chips credited.
    function _fund(address owner) internal returns (uint256 chips) {
        chips = 1_000_000;
        if (tokenBank) {
            uint256 value = chips * TokenBank(address(bank)).UNIT();
            dollar.mint(owner, value);
            vm.startPrank(owner);
            dollar.approve(address(bank), value);
            TokenBank(address(bank)).deposit(chips);
            vm.stopPrank();
        } else {
            vm.prank(owner);
            bank.claim();
            assertEq(bank.CLAIM_AMOUNT(), chips, "claim amount");
        }
    }

    function _noGrant() internal pure returns (SessionGrant memory g) {}

    function _join(Player memory p, uint8 seat, uint128 buyIn) internal {
        _joinAs(p, seat, buyIn, BotKind.None, "");
    }

    /// @notice `join` declaring `kind` (protocol §4.2), with `invite` for a private table.
    function _joinAs(Player memory p, uint8 seat, uint128 buyIn, BotKind kind, bytes memory invite) internal {
        Point memory encPk = TestG1.mulG(p.encSk); // before the prank: precompile calls consume it
        KeyProof memory kp = _seatProof(p, seat);
        vm.prank(p.op);
        core.join(tid, seat, buyIn, kind, encPk, kp, invite, _noGrant(), "");
        seated[tid][seat] = p;
    }

    /// @notice Seat key proof (protocol §2.2, `seat` domain, handId 0) of `p` at `seat`.
    function _seatProof(Player memory p, uint8 seat) internal view returns (KeyProof memory) {
        bytes32 ctx = keccak256(
            abi.encode(Ctx.DOMAIN_SEAT, block.chainid, address(core), tid, uint64(0), seat, p.owner)
        );
        return SigmaProver.proveKey(ctx, p.encSk, _nonce(abi.encode(ctx, p.encSk)));
    }

    /// @notice Heads-up table: "alice" at `seatA`, "bob" at `seatB`.
    function _headsUp(uint8 seatA, uint128 stackA, uint8 seatB, uint128 stackB) internal {
        _createTable(_params());
        _join(_player("alice"), seatA, stackA);
        _join(_player("bob"), seatB, stackB);
    }

    // ------------------------------------------------------------------ views

    function _hv() internal view returns (HandView memory) {
        return core.handView(tid);
    }

    function _tv() internal view returns (TableView memory) {
        return core.tableView(tid);
    }

    function _seatView(uint8 seat) internal view returns (SeatView memory) {
        return core.tableView(tid).seats[seat];
    }

    function _state() internal view returns (HandState) {
        return core.handView(tid).state;
    }

    function _stack(uint8 seat) internal view returns (uint128) {
        return _seatView(seat).stack;
    }

    function _rosterSeat(uint256 i) internal view returns (uint8) {
        return core.handView(tid).players[i].seat;
    }

    function _rosterIndexOf(uint8 seat) internal view returns (uint256) {
        HandView memory h = core.handView(tid);
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].seat == seat) return i;
        }
        revert("seat not in roster");
    }

    function _toActSeat() internal view returns (uint8) {
        HandView memory h = core.handView(tid);
        require(h.toAct != type(uint8).max, "nobody to act");
        return h.players[h.toAct].seat;
    }

    /// @notice Fingerprint (§6.10) of the current hand's roster as seated now: keccak chain of
    ///         `(seat, owner, encPk)`, as the core computes it.
    function _fp() internal view returns (bytes32 f) {
        HandView memory h = core.handView(tid);
        TableView memory t = core.tableView(tid);
        for (uint256 i; i < h.n; ++i) {
            uint8 s = h.players[i].seat;
            f = keccak256(abi.encode(f, s, t.seats[s].owner, t.seats[s].encPk));
        }
    }

    function _handSk(uint8 seat) internal view returns (uint256) {
        return _handSkAt(seat, core.handView(tid).handId);
    }

    /// @notice Hand key of `seat` in hand `handId` (a prepared next hand, section 6.10).
    function _handSkAt(uint8 seat, uint64 handId) internal view returns (uint256) {
        return TestG1.scalar(abi.encode("hand", tid, handId, seat, seated[tid][seat].owner));
    }

    /// @notice Board key `bk` of `seat` in the current hand (a resilient hand, section 6.1).
    function _boardSk(uint8 seat) internal view returns (uint256) {
        return _boardSkAt(seat, core.handView(tid).handId);
    }

    /// @notice Board key of `seat` in hand `handId` (a prepared next hand, section 6.10).
    function _boardSkAt(uint8 seat, uint64 handId) internal view returns (uint256) {
        return TestG1.scalar(abi.encode("board", tid, handId, seat, seated[tid][seat].owner));
    }

    /// @notice Full key `q = sk + bk` of `seat` in the current hand (`sk` in a strict hand, §1):
    ///         the key of its hole cards, of a new deck's cards and of the exclusion's openings.
    function _fullSk(uint8 seat) internal view returns (uint256) {
        HandView memory h = core.handView(tid);
        uint256 sk = _handSkAt(seat, h.handId);
        return h.resilient ? addmod(sk, _boardSkAt(seat, h.handId), R) : sk;
    }

    /// @notice The key of `seat`'s community-card shares now (sections 6.4, 6.6): in a resilient
    ///         hand's `DealHole` the hand key (the parts), on its first deck after that the board
    ///         key; otherwise the full key.
    function _boardShareSk(uint8 seat) internal view returns (uint256) {
        HandView memory h = core.handView(tid);
        if (!h.resilient || h.deckGen != 0) return _fullSk(seat);
        if (h.state == HandState.DealHole) return _handSk(seat);
        return _boardSk(seat);
    }

    // ------------------------------------------------------------------ cards

    /// @notice Card id from text: rank `23456789TJQKA`, suit `cdhs` (protocol section 1).
    function _c(string memory s) internal pure returns (uint8) {
        bytes memory b = bytes(s);
        require(b.length == 2, "card");
        return _parse(b[0], b[1]);
    }

    function _parse(bytes1 r, bytes1 s) private pure returns (uint8) {
        bytes memory ranks = "23456789TJQKA";
        bytes memory suits = "cdhs";
        uint8 ri = 255;
        uint8 si = 255;
        for (uint8 k; k < 13; ++k) {
            if (ranks[k] == r) ri = k;
        }
        for (uint8 k; k < 4; ++k) {
            if (suits[k] == s) si = k;
        }
        require(ri != 255 && si != 255, "card text");
        return si * 13 + ri + 1;
    }

    /// @notice Concatenated cards, e.g. "AsKd2c" -> [52, 38, 1].
    function _cards(string memory s) internal pure returns (uint8[] memory out) {
        bytes memory b = bytes(s);
        require(b.length % 2 == 0, "cards");
        out = new uint8[](b.length / 2);
        for (uint256 i; i < out.length; ++i) {
            out[i] = _parse(b[2 * i], b[2 * i + 1]);
        }
    }

    /// @notice A deal: `holes[i]` = two cards of roster index i, `board` = five cards.
    struct Deal {
        string[] holes;
        string board;
    }

    function _deal2(string memory h0, string memory h1, string memory board)
        internal
        pure
        returns (Deal memory d)
    {
        d.holes = new string[](2);
        d.holes[0] = h0;
        d.holes[1] = h1;
        d.board = board;
    }

    function _defaultDeal() internal pure returns (Deal memory) {
        return _deal2("AsKd", "QhQc", "2c7d9hJs3d");
    }

    /// @notice Card ids of the final deck of deal `d` for `n` players: hole cards at `i` and `i + n`,
    ///         the board at `2n+1..2n+3, 2n+5, 2n+7` (protocol section 6.3), every other position
    ///         filled with the remaining cards in ascending order.
    function _targetOrder(Deal memory d, uint256 n) internal pure returns (uint8[52] memory order) {
        require(d.holes.length == n, "deal size");
        bool[53] memory used;
        for (uint256 i; i < n; ++i) {
            uint8[] memory two = _cards(d.holes[i]);
            (order[i], order[i + n]) = (two[0], two[1]);
            (used[two[0]], used[two[1]]) = (true, true);
        }
        uint8[] memory b = _cards(d.board);
        uint256[5] memory idx = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
        for (uint256 k; k < 5; ++k) {
            order[idx[k]] = b[k];
            used[b[k]] = true;
        }
        uint8 next = 1;
        for (uint256 p; p < 52; ++p) {
            if (order[p] != 0) continue;
            while (used[next]) ++next;
            order[p] = next;
            used[next] = true;
        }
    }

    /// @notice deck_0: card k−1 is (O, k·G) (protocol section 1).
    function _initialDeck() internal view returns (Point[104] memory deck, uint8[52] memory order) {
        for (uint256 k = 1; k <= 52; ++k) {
            deck[2 * k - 1] = TestG1.mulG(k);
            order[k - 1] = uint8(k);
        }
    }

    /// @notice The permutation that turns `from` (card ids by position) into `to`: output `l`
    ///         re-encrypts input `perm[l]`.
    function _permFor(uint8[52] memory from, uint8[52] memory to)
        internal
        pure
        returns (uint256[52] memory perm)
    {
        uint256[53] memory pos;
        for (uint256 p; p < 52; ++p) {
            pos[from[p]] = p;
        }
        for (uint256 l; l < 52; ++l) {
            perm[l] = pos[to[l]];
        }
    }

    /// @notice A fixed non-trivial permutation for the rounds before the last.
    function _rotation(uint256 r) internal pure returns (uint256[52] memory perm) {
        for (uint256 l; l < 52; ++l) {
            perm[l] = (l + 7 * (r + 1)) % 52;
        }
    }

    // ------------------------------------------------------------------ hand flow

    function _startHand() internal {
        _drainLogs();
        core.startHand(tid);
        _syncAdopted();
    }

    /// @notice After a `startHand` that adopted prepared rounds, the hand's chain is the
    ///         preparation's (protocol §6.10).
    function _syncAdopted() internal {
        HandView memory h = _hv();
        if (prepFor == h.handId && h.state != HandState.KeyGen) {
            (chainDeckB, chainOrder) = (prepDeckB, prepOrder);
        }
    }

    // ------------------------------------------------------------------ preparing the next hand (§6.10)

    /// @notice Prepared key of roster index `i` for hand `next` (made for fingerprint `fp`).
    function _nextKey(uint256 i, uint64 next, bytes32 fp) internal {
        uint8 seat = _rosterSeat(i);
        HandKeys memory k = _keysAt(i, next, _preparesResilient());
        vm.prank(seated[tid][seat].op);
        core.submitNextKey(tid, next, fp, k);
    }

    /// @notice Keys of roster index `i` for hand `handId` (§6.1): the hand key with a `hand`-domain
    ///         proof; if `res`, the board key with an `escrow`-domain proof and its escrow.
    function _keysAt(uint256 i, uint64 handId, bool res) internal view returns (HandKeys memory k) {
        uint8 seat = _rosterSeat(i);
        uint256 sk = _handSkAt(seat, handId);
        k.pk = TestG1.mulG(sk);
        k.pkProof = _keyProof(Ctx.DOMAIN_HAND, handId, seat, sk);
        if (!res) return k;
        uint256 bk = _boardSkAt(seat, handId);
        k.bpk = TestG1.mulG(bk);
        k.bpkProof = _keyProof(Ctx.DOMAIN_ESCROW, handId, seat, bk);
        k.escrow = _escrowForAt(i, handId);
    }

    /// @notice A preparation of the current roster is resilient (protocol §6.10).
    function _preparesResilient() internal view returns (bool) {
        return _tv().params.mode == TableMode.Resilient && _hv().n >= 3;
    }

    /// @notice Prepared shuffle round `r` of hand `next` with permutation `perm` (real proof).
    function _nextRound(uint8 r, uint64 next, uint256[52] memory perm) internal {
        if (r == 0) _resetPrep();
        prepFor = next;
        uint8 seat = _rosterSeat(r);
        Point memory J = core.nextHand(tid).J;
        (Point[104] memory out, bytes memory proof) = shuffleProver.prove(
            _ctx(Ctx.DOMAIN_SHUFFLE, next, seat),
            J,
            _prep(),
            perm,
            keccak256(abi.encode("next", tid, next, r))
        );
        Point[104] memory input = _prep();
        bool last = r + 1 == _hv().n; // views before the prank
        vm.prank(seated[tid][seat].op);
        if (last) core.submitNextShuffleLast(tid, next, input, out, proof);
        else core.submitNextShuffle(tid, next, input, out, proof);
        uint8[52] memory order;
        for (uint256 l; l < 52; ++l) {
            order[l] = prepOrder[perm[l]];
        }
        (prepDeckB, prepOrder) = (abi.encode(out), order);
    }

    /// @notice Prepared rounds `from .. to−1` of hand `next`; the last round of the hand yields deal `d`.
    function _nextRounds(uint8 from, uint8 to, uint64 next, Deal memory d) internal {
        uint256 n = _hv().n;
        for (uint8 r = from; r < to; ++r) {
            _nextRound(r, next, r + 1 == n ? _permFor(prepOrder, _targetOrder(d, n)) : _rotation(r));
        }
    }

    function _submitKey(uint256 i) internal {
        uint8 seat = _rosterSeat(i);
        HandView memory h = _hv();
        HandKeys memory k = _keysAt(i, h.handId, h.resilient);
        vm.prank(seated[tid][seat].op);
        core.submitKey(tid, k);
    }

    /// @notice Key proof (§2.2) of `sk` for `seat` in hand `handId` with `domain`.
    function _keyProof(bytes32 domain, uint64 handId, uint8 seat, uint256 sk)
        internal
        view
        returns (KeyProof memory)
    {
        bytes32 ctx = _ctx(domain, handId, seat);
        return SigmaProver.proveKey(ctx, sk, _nonce(abi.encode(ctx, sk)));
    }

    // ------------------------------------------------------------------ key escrow (§6.13) and recovery (§8.11)

    /// @notice Coefficient `a_m` (m = 1 .. n−2) of the escrow polynomial of `seat` in hand `handId`.
    function _coefAt(uint8 seat, uint256 m, uint64 handId) internal view returns (uint256) {
        return TestG1.scalar(abi.encode("escrow", tid, handId, seat, m));
    }

    /// @notice `s_ij = f_i(x_j)` with `f_i(0) = bk_i`, `x_j = j + 1`, in the current hand.
    function _escrowShare(uint8 seat, uint256 j) internal view returns (uint256) {
        return _escrowShareAt(seat, j, _hv().handId);
    }

    /// @notice `_escrowShare` in hand `handId` with the participants of the current hand.
    function _escrowShareAt(uint8 seat, uint256 j, uint64 handId) internal view returns (uint256 s) {
        uint256 n = _hv().n;
        uint256 x = j + 1;
        uint256 xp = 1;
        s = _boardSkAt(seat, handId);
        for (uint256 m = 1; m + 2 <= n; ++m) {
            xp = mulmod(xp, x, R);
            s = addmod(s, mulmod(_coefAt(seat, m, handId), xp, R), R);
        }
    }

    /// @notice Escrow of roster index `i` in the current hand: Feldman commitments and, for every
    ///         recipient in roster order without `i`, `ct = s + Pad(bk_i·encPk_j)` (§6.13).
    function _escrowFor(uint256 i) internal view returns (KeyEscrow memory) {
        return _escrowForAt(i, _hv().handId);
    }

    /// @notice `_escrowFor` in hand `handId` with the participants of the current hand (a prepared
    ///         next hand, §6.10).
    function _escrowForAt(uint256 i, uint64 handId) internal view returns (KeyEscrow memory e) {
        uint256 n = _hv().n;
        uint8 seat = _rosterSeat(i);
        e.A = new Point[](n - 2);
        for (uint256 m = 1; m + 2 <= n; ++m) {
            e.A[m - 1] = TestG1.mulG(_coefAt(seat, m, handId));
        }
        e.ct = new uint256[](n - 1);
        bytes32 aHash = keccak256(abi.encode(e.A));
        for (uint256 k; k + 1 < n; ++k) {
            e.ct[k] = _escrowCt(seat, handId, k < i ? k : k + 1, aHash);
        }
    }

    /// @notice `ct_ij = s_ij + Pad(ctx_i, x_j, bpk_i, bk_i·encPk_j, H(A))` (§6.13).
    function _escrowCt(uint8 seat, uint64 handId, uint256 j, bytes32 aHash) internal view returns (uint256) {
        uint256 bk = _boardSkAt(seat, handId);
        Point memory K = TestG1.mul(TestG1.mulG(seated[tid][_rosterSeat(j)].encSk), bk);
        bytes32 ctxD = _ctx(Ctx.DOMAIN_ESCROW, handId, seat);
        uint256 pad = SigmaProver.escrowPad(ctxD, uint8(j + 1), TestG1.mulG(bk), K, aHash);
        return addmod(_escrowShareAt(seat, j, handId), pad, R);
    }

    function _noEscrow() internal pure returns (KeyEscrow memory e) {}

    /// @notice Keys of a strict hand (§6.1): the hand key `pk` with `proof`, no board key or escrow.
    function _plainKeys(Point memory pk, KeyProof memory proof) internal pure returns (HandKeys memory k) {
        k.pk = pk;
        k.pkProof = proof;
    }

    /// @notice Recovery shares of `seat` for the recovered seat (§8.11): `d = λ_j·s_dj·c1` with a
    ///         share proof for `P = λ_j·P_dj`.
    function _recover(uint8 seat) internal {
        _passDesignationBlock();
        Obligation[] memory obs = core.obligations(tid);
        HandView memory h = _hv();
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat != seat || obs[k].kind != ObligationKind.Recovery) continue;
            require(!obs[k].fulfilled && obs[k].cardMask != 0, "no recovery owed");
            uint256 d = _rosterIndexOf(h.recoveredSeat);
            uint256 j = _rosterIndexOf(seat);
            uint256 w = mulmod(Lagrange.coefficient(h.n, d, j), _escrowShare(h.recoveredSeat, j), R);
            ShareBatch[] memory b = _batchesFor(TestG1.mulG(w), w, obs[k].cardMask);
            KeyEscrow memory e = _escrowFor(d);
            vm.prank(seated[tid][seat].op);
            core.submitRecoveryShares(tid, e, b);
            _drainLogs();
            return;
        }
        revert("seat owes no recovery");
    }

    /// @notice Late shares of the recovered seat (§8.11): its own board-key shares of every card of
    ///         the running recovery, in one `submitShares` transaction.
    function _lateShares() internal {
        _lateSharesFor(_lateMask());
    }

    /// @notice The cards of the running recovery: the unrevealed community cards whose accumulator
    ///         lacks the recovered seat's share.
    function _lateMask() internal view returns (uint64 mask) {
        HandView memory h = _hv();
        uint256 d = _rosterIndexOf(h.recoveredSeat);
        uint64 u = _unrevealedMask();
        for (uint256 idx; idx < 64; ++idx) {
            if ((u >> idx) & 1 == 0) continue;
            (,,, uint16 m,) = core.card(tid, uint8(idx));
            if ((m >> d) & 1 == 0) mask |= uint64(1 << idx);
        }
    }

    /// @notice Board-key shares of the recovered seat for the deck indices in `mask`.
    function _lateSharesFor(uint64 mask) internal {
        uint8 seat = _hv().recoveredSeat;
        uint256 bk = _boardSk(seat);
        ShareBatch[] memory b = _batchesFor(TestG1.mulG(bk), bk, mask);
        vm.prank(seated[tid][seat].op);
        core.submitShares(tid, b);
        _drainLogs();
    }

    /// @notice Fulfils obligation `ob`: own shares or recovery shares.
    function _fulfilOb(Obligation memory ob) internal {
        if (ob.kind == ObligationKind.Recovery) _recover(ob.seat);
        else _fulfil(ob.seat);
    }

    /// @notice Inv. 20 on the current obligations: recovery obligations only in a resilient hand
    ///         with a recovered seat, never for that seat itself, and only in `Reveal` or `Runout`
    ///         step 1 of the first deck.
    function _assertRecoveryObligations() internal view {
        Obligation[] memory obs = core.obligations(tid);
        HandView memory h = _hv();
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].kind != ObligationKind.Recovery) continue;
            assertTrue(h.resilient, "inv 20: recovery in a strict hand");
            assertTrue(h.recoveredSeat != type(uint8).max, "inv 20: recovery without a recovered seat");
            assertTrue(obs[k].seat != h.recoveredSeat, "inv 20: the recovered seat recovers itself");
            assertEq(h.deckGen, 0, "inv 20: recovery on a new deck");
            assertTrue(
                h.state == HandState.Reveal || (h.state == HandState.Runout && h.runoutStep == 1),
                "inv 20: recovery outside the community states"
            );
        }
        if (h.n == 2 || _tv().params.mode == TableMode.Strict) {
            assertFalse(h.resilient, "inv 20: escrow in a two-player or strict hand");
        }
    }

    function _submitKeys() internal {
        uint256 n = _hv().n;
        for (uint256 i; i < n; ++i) {
            _submitKey(i);
        }
        // Invariant 9: the deck chain starts at D0. Invariant 8: unique keys, J = sum != O.
        HandView memory h = _hv();
        assertEq(uint8(h.state), uint8(HandState.Shuffle), "keys -> Shuffle");
        assertEq(h.deckChain, D0, "inv 9: chain starts at D0");
        _assertKeys();
    }

    /// @notice Every shuffle round of the hand (from `shuffleRound`), the last one with the
    ///         permutation that yields deal `d` (real proofs, `ShuffleProver`).
    function _shuffle(Deal memory d) internal {
        if (acceptingShuffle) {
            _shuffleDeck(_riggedDeck(d));
            return;
        }
        HandView memory h = _hv();
        if (h.shuffleRound == 0) _resetChain();
        uint8[52] memory target = _targetOrder(d, h.n);
        for (uint8 r = h.shuffleRound; r < h.n; ++r) {
            uint256[52] memory perm = r + 1 == h.n ? _permFor(chainOrder, target) : _rotation(r);
            _shuffleRound(r, perm);
        }
    }

    /// @notice Shuffle round `r` of the current hand with permutation `perm` and a real proof.
    function _shuffleRound(uint8 r, uint256[52] memory perm) internal {
        HandView memory h = _hv();
        uint8 seat = _rosterSeat(r);
        bytes32 ctx = _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, seat);
        Point[104] memory input = _chain();
        (Point[104] memory out, bytes memory proof) =
            shuffleProver.prove(ctx, h.J, input, perm, keccak256(abi.encode("shuffle", tid, h.handId, r)));
        vm.prank(seated[tid][seat].op);
        if (r + 1 == h.n) core.submitShuffleLast(tid, input, out, proof);
        else core.submitShuffle(tid, input, out, proof);
        uint8[52] memory order;
        for (uint256 l; l < 52; ++l) {
            order[l] = chainOrder[perm[l]];
        }
        (chainDeckB, chainOrder) = (abi.encode(out), order);
    }

    /// @notice With the accepting shuffle verifier: the DeckRigger final deck of deal `d` (any cards,
    ///         also repeated ones).
    function _riggedDeck(Deal memory d) internal view returns (Point[104] memory) {
        HandView memory h = _hv();
        uint256 n = h.n;
        uint8[] memory holeIds = new uint8[](2 * n);
        for (uint256 i; i < n; ++i) {
            uint8[] memory two = _cards(d.holes[i]);
            (holeIds[i], holeIds[i + n]) = (two[0], two[1]);
        }
        uint8[] memory b = _cards(d.board);
        return DeckRigger.buildCards(h.J, n, holeIds, [b[0], b[1], b[2], b[3], b[4]], h.handId);
    }

    /// @notice A deep copy of a deck (memory arrays and structs are references).
    function _copy(Point[104] memory d) internal pure returns (Point[104] memory c) {
        for (uint256 i; i < 104; ++i) {
            c[i] = Point(d[i].xHi, d[i].xLo, d[i].yHi, d[i].yLo);
        }
    }

    /// @notice With the accepting shuffle verifier only: every round outputs a DeckRigger deck with
    ///         arbitrary plaintexts at the used indices (e.g. a point that is not a card).
    function _shufflePoints(Point[] memory holes, Point[5] memory board) internal {
        require(acceptingShuffle, "_shufflePoints needs _useAcceptingShuffle");
        HandView memory h = _hv();
        _shuffleDeck(DeckRigger.build(h.J, h.n, holes, board, h.handId));
    }

    /// @notice With the accepting shuffle verifier: every remaining round outputs `deck`.
    function _shuffleDeck(Point[104] memory deck) internal {
        HandView memory h = _hv();
        if (h.shuffleRound == 0) _resetChain();
        for (uint8 r = h.shuffleRound; r < h.n; ++r) {
            Point[104] memory input = _chain();
            vm.prank(seated[tid][_rosterSeat(r)].op);
            if (r + 1 == h.n) core.submitShuffleLast(tid, input, deck, "");
            else core.submitShuffle(tid, input, deck, "");
            chainDeckB = abi.encode(deck);
        }
    }

    /// @notice Start, keys, shuffle, hole shares: the hand leaves `DealHole` (normally to
    ///         `Bet[Preflop]`; to `Runout` if betting is closed by all-in blinds).
    function _dealHand(Deal memory d) internal {
        _startHand();
        _submitKeys();
        _shuffle(d);
        _fulfilCurrent();
    }

    // ------------------------------------------------------------------ new deck (section 9)

    /// @notice Card ids the next new deck puts first (its candidates, §9.2), in order; the other
    ///         cards follow in ascending order. Empty: ascending from the first card.
    uint8[] internal redealTop;

    function _setRedealTop(string memory cards) internal {
        redealTop = _cards(cards);
    }

    function _redealOrder() internal view returns (uint8[52] memory order) {
        bool[53] memory used;
        uint256 p;
        for (uint256 k; k < redealTop.length; ++k) {
            order[p++] = redealTop[k];
            used[redealTop[k]] = true;
        }
        for (uint8 id = 1; id <= 52; ++id) {
            if (!used[id]) order[p++] = id;
        }
    }

    /// @notice Roster indices of the holders of the current deck, in roster order.
    function _holders() internal view returns (uint256[] memory out) {
        HandView memory h = _hv();
        uint256 m;
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].holder) ++m;
        }
        out = new uint256[](m);
        m = 0;
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].holder) out[m++] = i;
        }
    }

    /// @notice The new deck: the re-encryption step, every shuffle round, then the exclusion
    ///         (§9.2, §9.3).
    function _redeal() internal {
        _reencryptAll();
        _redealRounds();
        _exclude();
    }

    /// @notice What remains of the new deck from any of its steps.
    function _redealAll() internal {
        if (_hv().redealStep == RedealStep.Reencrypt) _reencryptAll();
        if (_hv().redealStep == RedealStep.Shuffle) _redealRounds();
        _exclude();
    }

    /// @notice Every open re-encryption of the new deck's first step (§9.2 step 1).
    function _reencryptAll() internal {
        _reencryptAllBut(type(uint8).max);
    }

    /// @notice As `_reencryptAll`, leaving `skip`'s re-encryption open.
    function _reencryptAllBut(uint8 skip) internal {
        HandView memory h = _hv();
        require(
            h.state == HandState.Redeal && h.redealStep == RedealStep.Reencrypt, "not in the re-encryption"
        );
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].fulfilled || obs[k].seat == skip) continue;
            _submitReencrypt(obs[k].seat);
        }
    }

    /// @notice `seat`'s hole re-encryption with a real proof.
    function _submitReencrypt(uint8 seat) internal {
        (Point[2] memory H1, Point[2] memory H2, ReencProof memory rp) = _reencrypt(seat);
        vm.prank(seated[tid][seat].op);
        core.submitReencrypt(tid, H1, H2, rp);
        _drainLogs();
    }

    /// @notice Every remaining round of the new deck with real proofs; the last puts
    ///         `_redealOrder()` on top. With the accepting shuffle verifier see `_redealRigged`.
    function _redealRounds() internal {
        HandView memory h = _hv();
        require(h.state == HandState.Redeal && h.redealStep == RedealStep.Shuffle, "not in a redeal round");
        if (h.redealRound == 0) _resetChain();
        uint256 m = _holders().length;
        for (uint8 r = h.redealRound; r < m; ++r) {
            _redealRound(r, r + 1 == m ? _permFor(chainOrder, _redealOrder()) : _rotation(r + 11));
        }
    }

    /// @notice Round `r` of the new deck with permutation `perm` and a real proof.
    function _redealRound(uint8 r, uint256[52] memory perm) internal {
        HandView memory h = _hv();
        uint8 seat = h.players[_holders()[r]].seat;
        Point[104] memory input = _chain();
        (Point[104] memory out, bytes memory proof) = shuffleProver.prove(
            _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, seat),
            h.J,
            input,
            perm,
            keccak256(abi.encode("redeal", tid, h.handId, h.deckGen, r))
        );
        vm.prank(seated[tid][seat].op);
        core.submitRedeal(tid, input, out, proof);
        _drainLogs();
        uint8[52] memory order;
        for (uint256 l; l < 52; ++l) {
            order[l] = chainOrder[perm[l]];
        }
        (chainDeckB, chainOrder) = (abi.encode(out), order);
    }

    /// @notice With the accepting shuffle verifier: every remaining round outputs a deck whose first
    ///         cards encrypt `tops` (any points) under the new key.
    function _redealRigged(Point[] memory tops) internal {
        require(acceptingShuffle, "_redealRigged needs _useAcceptingShuffle");
        if (_hv().redealStep == RedealStep.Reencrypt) _reencryptAll();
        HandView memory h = _hv();
        if (h.redealRound == 0) _resetChain();
        Point[104] memory deck =
            DeckRigger.buildTop(h.J, tops, uint256(keccak256(abi.encode(h.handId, h.deckGen))));
        uint256 m = _holders().length;
        for (uint8 r = h.redealRound; r < m; ++r) {
            uint8 seat = _hv().players[_holders()[r]].seat;
            Point[104] memory input = _chain();
            vm.prank(seated[tid][seat].op);
            core.submitRedeal(tid, input, deck, "");
            chainDeckB = abi.encode(deck);
        }
        _drainLogs();
    }

    /// @notice Statement and witness of `seat`'s hole re-encryption (§2.5) under the current key.
    function _reencStatement(uint8 seat) internal view returns (SigmaProver.Reenc memory s) {
        HandView memory h = _hv();
        uint256 i = _rosterIndexOf(seat);
        s.sk = _fullSk(seat);
        s.pk = TestG1.mulG(s.sk);
        s.J = h.J;
        for (uint256 k; k < 2; ++k) {
            (Point memory c1, Point memory c2, Point memory acc,,) = core.card(tid, uint8(i + k * h.n));
            s.c1[k] = c1;
            s.R[k] = TestG1.sub(c2, acc);
            s.rho[k] = TestG1.scalar(abi.encode("rho", tid, h.handId, h.deckGen, seat, k));
        }
    }

    function _reencrypt(uint8 seat)
        internal
        view
        returns (Point[2] memory H1, Point[2] memory H2, ReencProof memory p)
    {
        SigmaProver.Reenc memory s = _reencStatement(seat);
        uint256 t = _nonce(abi.encode("reenc", s.sk, s.J));
        return SigmaProver.proveReencrypt(s, t, _nonce(abi.encode(t, 1)), _nonce(abi.encode(t, 2)));
    }

    /// @notice Drives the exclusion (blind and open steps, every pass) until the hand leaves
    ///         `Redeal`.
    function _exclude() internal {
        _excludeBut(type(uint8).max);
    }

    /// @notice As `_exclude`, leaving `skip`'s obligations open: stops when only `skip` owes.
    function _excludeBut(uint8 skip) internal {
        for (uint256 guard; guard < 60; ++guard) {
            HandView memory h = _hv();
            if (h.state != HandState.Redeal) return;
            if (h.redealStep != RedealStep.Blind && h.redealStep != RedealStep.Open) return;
            Obligation[] memory obs = core.obligations(tid);
            bool any;
            for (uint256 k; k < obs.length; ++k) {
                if (obs[k].fulfilled || obs[k].seat == skip) continue;
                if (obs[k].kind == ObligationKind.Blind) _blind(obs[k].seat, obs[k].cardMask);
                else _open(obs[k].seat, obs[k].cardMask);
                any = true;
                break;
            }
            if (!any) return;
        }
    }

    /// @notice Candidate indices of a candidate bitmask.
    function _candidates(uint64 mask) internal pure returns (uint8[] memory out) {
        uint256 cnt;
        for (uint256 k; k < 64; ++k) {
            if ((mask >> k) & 1 == 1) ++cnt;
        }
        out = new uint8[](cnt);
        cnt = 0;
        for (uint256 k; k < 64; ++k) {
            if ((mask >> k) & 1 == 1) out[cnt++] = uint8(k);
        }
    }

    /// @notice The targets of the exclusion (§9.3): the holders' re-encrypted hole cards, then
    ///         `(O, M_b)` for the board cards (card `k` of deck_0 is `k·G`).
    function _targets(RedealView memory v) internal view returns (Point[] memory T1, Point[] memory T2) {
        uint8[5] memory board = _hv().board;
        T1 = new Point[](v.targets);
        T2 = new Point[](v.targets);
        uint256 x;
        for (; x < v.holeH1.length; ++x) {
            (T1[x], T2[x]) = (v.holeH1[x], v.holeH2[x]);
        }
        for (uint256 p; p < 5; ++p) {
            if (board[p] != 0) T2[x++] = TestG1.mulG(board[p]);
        }
    }

    /// @notice Blinded differences of a submission: candidates, statement `Δ` and witness `a`, `u`.
    struct BlindData {
        uint8[] cands;
        Point[] D1;
        Point[] D2;
        uint256[] a;
        uint256[] u;
    }

    /// @notice Blinded differences, statement and witness, of `seat` for candidates `mask`.
    function _blindData(uint8 seat, uint64 mask) internal view returns (BlindData memory b) {
        RedealView memory v = core.redealView(tid);
        b.cands = _candidates(mask);
        (Point[] memory T1, Point[] memory T2) = _targets(v);
        uint256 nt = v.targets;
        uint256 q = b.cands.length * nt;
        (b.D1, b.D2, b.a, b.u) = (new Point[](q), new Point[](q), new uint256[](q), new uint256[](q));
        bytes32 tag = keccak256(abi.encode("blind", tid, _hv().handId, v.deckGen, v.passStart, seat));
        for (uint256 j; j < b.cands.length; ++j) {
            uint8 k = b.cands[j];
            for (uint256 x; x < nt; ++x) {
                uint256 e = j * nt + x;
                b.D1[e] = TestG1.sub(v.candC1[k], T1[x]);
                b.D2[e] = TestG1.sub(v.candC2[k], T2[x]);
                b.a[e] = TestG1.scalar(abi.encode(tag, k, x));
                b.u[e] = _nonce(abi.encode(b.a[e]));
            }
        }
    }

    /// @notice `seat`'s blinds for candidates `mask` with a real proof.
    function _blind(uint8 seat, uint64 mask) internal {
        BlindData memory b = _blindData(seat, mask);
        (Point[] memory B1, Point[] memory B2, BlindProof memory p) =
            SigmaProver.proveBlinds(b.D1, b.D2, b.a, b.u);
        vm.prank(seated[tid][seat].op);
        core.submitBlinds(tid, b.cands, B1, B2, p);
        _drainLogs();
    }

    /// @notice Openings of `seat` (`e = q·S1`, its full key) for candidates `mask`, statement and
    ///         proof.
    function _openData(uint8 seat, uint64 mask)
        internal
        view
        returns (uint8[] memory cands, Point[] memory e, DleqProof memory p)
    {
        RedealView memory v = core.redealView(tid);
        cands = _candidates(mask);
        uint256 nt = v.targets;
        Point[] memory s1 = new Point[](cands.length * nt);
        e = new Point[](s1.length);
        uint256 sk = _fullSk(seat);
        for (uint256 j; j < cands.length; ++j) {
            for (uint256 x; x < nt; ++x) {
                s1[j * nt + x] = v.pairS1[(cands[j] - v.passStart) * nt + x];
                e[j * nt + x] = TestG1.mul(s1[j * nt + x], sk);
            }
        }
        p = SigmaProver.proveSharesFor(
            TestG1.mulG(sk), sk, s1, e, _nonce(abi.encode("open", sk, mask, v.passStart))
        );
    }

    function _open(uint8 seat, uint64 mask) internal {
        (uint8[] memory cands, Point[] memory e, DleqProof memory p) = _openData(seat, mask);
        vm.prank(seated[tid][seat].op);
        core.submitOpenings(tid, cands, e, p);
        _drainLogs();
    }

    /// @notice State, `Runout` step: a share state together with its step (both phases of a
    ///         phased state count as one).
    function _stateKey() internal view returns (uint256) {
        HandView memory h = _hv();
        return uint256(h.state) * 4 + h.runoutStep;
    }

    /// @notice Fulfils the open share obligations of the current state (and `Runout` step) only,
    ///         through both phases (protocol section 6.6).
    function _fulfilCurrent() internal {
        _fulfilAllBut(type(uint8).max);
    }

    /// @notice A designated contender is drawn from the hash of the block that opened the phases
    ///         (§6.11): while that block is the current one, a contender's share is rejected, so the
    ///         harness moves to the next block first.
    function _passDesignationBlock() internal {
        HandView memory h = _hv();
        uint256 bn = vm.getBlockNumber();
        if (h.designating && bn <= h.phaseBlock) vm.roll(bn + 1);
    }

    /// @notice Shares of `seat` for the deck indices in `mask` with real proofs: one batch of hole
    ///         cards (full key) and one of community cards (`_boardShareSk`), each if not empty.
    function _batches(uint8 seat, uint64 mask) internal view returns (ShareBatch[] memory out) {
        uint64 holes = mask & _holesMask();
        uint256 q = _fullSk(seat);
        uint256 w = _boardShareSk(seat);
        ShareBatch[] memory a = _batchesFor(TestG1.mulG(q), q, holes);
        ShareBatch[] memory b = _batchesFor(TestG1.mulG(w), w, mask & ~holes);
        out = new ShareBatch[](a.length + b.length);
        for (uint256 k; k < a.length; ++k) {
            out[k] = a[k];
        }
        for (uint256 k; k < b.length; ++k) {
            out[a.length + k] = b[k];
        }
    }

    /// @notice Deck indices of the hole cards (protocol section 6.3).
    function _holesMask() internal view returns (uint64) {
        return uint64((1 << (2 * uint256(_hv().n))) - 1);
    }

    /// @notice Shares `scalar · c1` with a proof for `P = scalar·G`: valid only if `scalar` is the
    ///         seat's key (tests of wrong shares).
    function _batchesWith(uint256 scalar, uint64 mask) internal view returns (ShareBatch[] memory) {
        return _batchesFor(TestG1.mulG(scalar), scalar, mask);
    }

    /// @notice One batch: `d = w · c1` for the deck indices in `mask` with a share proof (§2.3) for
    ///         the statement `P`.
    function _batchesFor(Point memory P, uint256 w, uint64 mask)
        internal
        view
        returns (ShareBatch[] memory out)
    {
        uint256 cnt;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 1) ++cnt;
        }
        if (cnt == 0) return new ShareBatch[](0);
        out = new ShareBatch[](1);
        out[0].cards = new uint8[](cnt);
        Point[] memory c1s = new Point[](cnt);
        uint256 k;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 0) continue;
            (Point memory c1,,,,) = core.card(tid, uint8(idx));
            out[0].cards[k] = uint8(idx);
            c1s[k] = c1;
            ++k;
        }
        (out[0].d, out[0].proof) = SigmaProver.proveShares(P, w, c1s, _nonce(abi.encode(P, w, mask)));
    }

    function _submitShares(uint8 seat, uint64 mask) internal {
        ShareBatch[] memory b = _batches(seat, mask);
        vm.prank(seated[tid][seat].op);
        core.submitShares(tid, b);
    }

    /// @notice Fulfils the own (not recovery) share obligation of `seat` in the current state.
    function _fulfil(uint8 seat) internal {
        _passDesignationBlock();
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat != seat || obs[k].kind == ObligationKind.Recovery) continue;
            require(!obs[k].fulfilled && obs[k].cardMask != 0, "nothing owed");
            _submitShares(seat, obs[k].cardMask);
            _drainLogs();
            return;
        }
        revert("seat not obligated");
    }

    /// @notice Fulfils every open share obligation (not betting) until none is left or the
    ///         state changes to one without share obligations.
    function _fulfilAll() internal {
        for (uint256 guard; guard < 40; ++guard) {
            HandState s = _state();
            if (s == HandState.Redeal) {
                _redealAll();
                continue;
            }
            if (
                s != HandState.DealHole && s != HandState.Reveal && s != HandState.Runout
                    && s != HandState.Showdown
            ) {
                return;
            }
            _passDesignationBlock();
            Obligation[] memory obs = core.obligations(tid);
            bool any;
            for (uint256 k; k < obs.length; ++k) {
                if (obs[k].fulfilled) continue;
                _fulfilOb(obs[k]);
                any = true;
                break;
            }
            if (!any) return;
        }
    }

    /// @notice Fulfils open share obligations of every seat except `skip`, through both phases of
    ///         the current state (and `Runout` step): stops when only `skip` owes, nothing is
    ///         owed, or the state moves on.
    function _fulfilAllBut(uint8 skip) internal {
        uint256 key = _stateKey();
        for (uint256 guard; guard < 40; ++guard) {
            if (_stateKey() != key) return;
            HandState s = _state();
            if (
                s != HandState.Reveal && s != HandState.Runout && s != HandState.Showdown
                    && s != HandState.DealHole
            ) {
                return;
            }
            _passDesignationBlock();
            Obligation[] memory obs = core.obligations(tid);
            bool any;
            for (uint256 k; k < obs.length; ++k) {
                if (obs[k].fulfilled || obs[k].seat == skip) continue;
                _fulfilOb(obs[k]);
                any = true;
                break;
            }
            if (!any) return;
        }
    }

    /// @notice Every action; a fold carries the release shares the protocol requires (section
    ///         6.5): every unrevealed community card.
    function _act(uint8 seat, Action a, uint128 raiseTo) internal {
        ShareBatch[] memory release = a == Action.Fold ? _releaseOf(seat) : new ShareBatch[](0);
        _actAs(seated[tid][seat].op, a, raiseTo, release);
    }

    /// @notice `act` by `op` in the current turn (protocol section 7.2: hand, street and current
    ///         bet are read before the prank, which a view call would consume).
    function _actAs(address op, Action a, uint128 raiseTo, ShareBatch[] memory release) internal {
        HandView memory h = _hv();
        vm.prank(op);
        core.act(tid, h.handId, h.street, h.currentBet, a, raiseTo, release);
    }

    /// @notice `act` by `op` in the current turn that must revert with `err`.
    function _actReverts(address op, bytes4 err, Action a, uint128 raiseTo, ShareBatch[] memory release)
        internal
    {
        HandView memory h = _hv();
        vm.prank(op);
        vm.expectRevert(err);
        core.act(tid, h.handId, h.street, h.currentBet, a, raiseTo, release);
    }

    /// @notice `muck` by `op` in the current hand.
    function _muckAs(address op) internal {
        uint64 handId = _hv().handId;
        vm.prank(op);
        core.muck(tid, handId);
    }

    /// @notice Release shares of `seat` for every unrevealed community card.
    function _releaseOf(uint8 seat) internal view returns (ShareBatch[] memory) {
        return _batches(seat, _unrevealedMask());
    }

    /// @notice Deck indices of the unrevealed community cards (protocol section 6.3).
    function _unrevealedMask() internal view returns (uint64 mask) {
        HandView memory h = _hv();
        uint256 n = h.n;
        uint256[5] memory idx = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
        for (uint256 k; k < 5; ++k) {
            if (h.board[k] == 0) mask |= uint64(1 << idx[k]);
        }
    }

    /// @notice EIP-712 `OperatorConsent(tableId, owner, operator)` signature of `operatorKey`.
    function _consent(uint256 tableId, address owner, uint256 operatorKey)
        internal
        view
        returns (bytes memory)
    {
        (, string memory name, string memory version, uint256 chainId, address verifying,,) =
            core.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("OperatorConsent(uint256 tableId,address owner,address operator)"),
                tableId,
                owner,
                vm.addr(operatorKey)
            )
        );
        (uint8 v, bytes32 r, bytes32 sg) =
            vm.sign(operatorKey, keccak256(abi.encodePacked(hex"1901", domain, structHash)));
        return abi.encodePacked(r, sg, v);
    }

    function _call() internal {
        _act(_toActSeat(), Action.Call, 0);
    }

    function _check() internal {
        _act(_toActSeat(), Action.Check, 0);
    }

    /// @notice Checks (or calls) the current betting round down.
    function _checkDown() internal {
        while (_state() == HandState.Bet) {
            HandView memory h = _hv();
            uint8 seat = h.players[h.toAct].seat;
            Action a = h.players[h.toAct].streetAmount == h.currentBet ? Action.Check : Action.Call;
            _act(seat, a, 0);
        }
    }

    /// @notice Checks (or calls) the current betting round down; if that leads to `Reveal`,
    ///         reveals the street (stops in `Bet` of the next street, or wherever the hand went).
    function _checkDownAndReveal() internal {
        _checkDown();
        if (_state() == HandState.Reveal) _fulfilAll();
    }

    function _settle() internal {
        core.settle(tid);
        _drainLogs();
    }

    /// @notice The deadline passes, in a later block, as on a chain: a deadline never passes in
    ///         the block that armed it (the designation of §6.11 is drawn from that block's hash).
    function _warpPastDeadline() internal {
        vm.warp(uint256(_hv().deadline) + 1);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _timeout() internal {
        _warpPastDeadline();
        vm.prank(stranger);
        core.timeout(tid);
        _drainLogs();
    }

    /// @notice Card of `seat` at hole position `k` as its owner computes it: M = c2 - acc - q*c1.
    function _peekHole(uint8 seat, uint256 k) internal view returns (uint8) {
        uint256 i = _rosterIndexOf(seat);
        uint256 n = _hv().n;
        (Point memory c1, Point memory c2, Point memory acc,,) = core.card(tid, uint8(i + k * n));
        Point memory own = TestG1.mul(c1, _fullSk(seat));
        Point memory m = TestG1.sub(TestG1.sub(c2, acc), own);
        return cardTable.idOf(m);
    }

    function _board() internal view returns (uint8[5] memory) {
        return _hv().board;
    }

    // ------------------------------------------------------------------ invariants (protocol section 13)

    function _checkInvariants() internal {
        _drainLogs();
        _assertConservation();
        _assertKeys();
        _assertNoDeadlock();
        _assertDeadlineNotArmable();
        _assertOpenTables();
        _assertRecoveryObligations();
    }

    /// @notice Invariant 19: `openTables` lists exactly the tables with a seat taken, each
    ///         once, and every record is the table's state (section 4.6). A table nobody sits at
    ///         is `Idle`.
    function _assertOpenTables() internal view {
        (uint256 blockNumber, uint256 total, bytes memory entries) = core.openTables(0, type(uint256).max);
        assertEq(blockNumber, block.number, "4.6: block number");
        LobbyRecords.Record[] memory recs = LobbyRecords.decode(entries);
        assertEq(recs.length, total, "4.6: one record per open table");
        uint256 open;
        for (uint256 id = 1; id < core.nextTableId(); ++id) {
            TableView memory t = core.tableView(id);
            HandView memory h = core.handView(id);
            uint256 found;
            uint256 idx;
            for (uint256 r; r < recs.length; ++r) {
                if (recs[r].tableId == id) (found, idx) = (found + 1, r);
            }
            bool taken;
            for (uint256 s; s < 9; ++s) {
                if (t.seats[s].status != SeatStatus.Empty) taken = true;
            }
            if (!taken) {
                assertEq(found, 0, "inv 19: a table nobody sits at is listed");
                assertEq(uint8(h.state), uint8(HandState.Idle), "4.6: a table nobody sits at is Idle");
                continue;
            }
            ++open;
            assertEq(found, 1, "inv 19: an open table is listed once");
            _assertRecord(recs[idx], t, h);
        }
        assertEq(open, total, "inv 19: only open tables are listed");
    }

    /// @notice A record of `openTables` against the table's views (section 4.6).
    function _assertRecord(LobbyRecords.Record memory r, TableView memory t, HandView memory h)
        internal
        pure
    {
        assertEq(r.handId, t.handId, "4.6: handId");
        assertEq(r.state, uint8(h.state), "4.6: hand state");
        assertEq(r.street, uint8(h.street), "4.6: street");
        assertEq(r.maxMediumBots, t.params.maxMediumBots, "4.6: maxMediumBots");
        assertEq(r.maxStrongBots, t.params.maxStrongBots, "4.6: maxStrongBots");
        assertEq(r.flags & 1 != 0, t.params.chat, "4.6: chat flag");
        assertEq(r.flags & 2 != 0, t.inviteSigner != address(0), "4.6: private flag");
        assertEq(r.flags >> 2, 0, "4.6: unused flag bits");
        uint256 k;
        for (uint256 s; s < 9; ++s) {
            SeatView memory seat = t.seats[s];
            bool on = seat.status != SeatStatus.Empty;
            assertEq((r.occupied >> s) & 1 == 1, on, "4.6: occupied bit");
            assertEq(
                (r.sittingOut >> s) & 1 == 1, seat.status == SeatStatus.SittingOut, "4.6: sitting-out bit"
            );
            if (on) assertEq(r.owners[k++], seat.owner, "4.6: owners in seat order");
        }
        assertEq(k, r.owners.length, "4.6: one owner per occupied seat");
    }

    /// @notice Invariant 1: Σ stack + Σ bond + Σ contributions + penalty pools + frozen amounts
    ///         over all tables equals the bank's custody; the players' free balances plus custody
    ///         plus the burned lost frozen amounts (protocol §10.4) equal all chips ever claimed:
    ///         nothing minted, and no chip credited to anyone but a player.
    function _assertConservation() internal view {
        uint256 total;
        for (uint256 k; k < tableIds.length; ++k) {
            TableView memory t = core.tableView(tableIds[k]);
            HandView memory h = core.handView(tableIds[k]);
            total += uint256(h.pot) + h.penaltyPool;
            if (h.state == HandState.Idle) assertEq(h.penaltyPool, 0, "inv 18: penalty pool in Idle");
            for (uint256 i; i < h.n; ++i) {
                total += h.players[i].frozen;
                if (h.state == HandState.Idle) assertEq(h.players[i].frozen, 0, "inv 23: frozen in Idle");
            }
            for (uint256 s; s < 9; ++s) {
                total += uint256(t.seats[s].stack) + t.seats[s].bond;
            }
        }
        assertEq(total, bank.totalLocked(), "inv 1: chips at tables == bank custody");
        uint256 free;
        for (uint256 k; k < claimers.length; ++k) {
            free += bank.balanceOf(claimers[k]);
        }
        assertEq(
            free + bank.totalLocked() + bank.totalBurned(),
            claimed,
            "inv 1: balances + custody + burned == claimed"
        );
        if (tokenBank) {
            TokenBank tb = TokenBank(address(bank));
            assertEq(tb.totalChips(), free + bank.totalLocked(), "3.1: totalChips == balances + custody");
            assertEq(
                dollar.balanceOf(address(bank)),
                (free + bank.totalLocked() + bank.totalBurned()) * tb.UNIT(),
                "inv 1: the token balance backs every chip; burned chips' tokens stay in the bank"
            );
        }
    }

    /// @notice Invariant 8 for the hand in progress (after KeyGen): hand and board keys distinct
    ///         (each kind against both), J = Σ Q over the holders of the current deck (every
    ///         participant for the first deck, §9.1), J != O, and Σ bpk != O in a resilient hand;
    ///         a strict hand has no board keys.
    function _assertKeys() internal view {
        HandView memory h = _hv();
        if (h.state == HandState.Idle || h.state == HandState.KeyGen) return;
        Point memory sum = TestG1.O();
        Point memory boards = TestG1.O();
        for (uint256 i; i < h.n; ++i) {
            Point memory pk = h.players[i].pk;
            Point memory bpk = h.players[i].bpk;
            if (!h.resilient) assertTrue(TestG1.eq(bpk, TestG1.O()), "inv 8: board key in a strict hand");
            else assertFalse(TestG1.eq(pk, bpk), "inv 8: hand key == board key");
            for (uint256 j; j < i; ++j) {
                assertFalse(TestG1.eq(pk, h.players[j].pk), "inv 8: duplicate hand key");
                if (!h.resilient) continue;
                assertFalse(TestG1.eq(pk, h.players[j].bpk), "inv 8: hand key == another board key");
                assertFalse(TestG1.eq(bpk, h.players[j].pk), "inv 8: board key == another hand key");
                assertFalse(TestG1.eq(bpk, h.players[j].bpk), "inv 8: duplicate board key");
            }
            boards = TestG1.add(boards, bpk);
            if (h.players[i].holder) sum = TestG1.add(TestG1.add(sum, pk), bpk);
        }
        assertTrue(TestG1.eq(sum, h.J), "inv 8: J == sum of the holders' full keys");
        assertFalse(TestG1.eq(h.J, TestG1.O()), "inv 8: J != O");
        if (h.resilient) assertFalse(TestG1.eq(boards, TestG1.O()), "inv 8: sum of board keys != O");
    }

    /// @notice Invariant 2: from the current state, `timeout()` and `settle()` alone reach `Idle`
    ///         (checked on a snapshot, then rolled back).
    function _assertNoDeadlock() internal {
        uint256 ts = block.timestamp;
        uint256 bn = vm.getBlockNumber();
        uint256 snap = vm.snapshotState();
        for (uint256 guard; guard < 40; ++guard) {
            HandView memory h = _hv();
            if (h.state == HandState.Idle) break;
            if (h.state == HandState.Settle) {
                vm.prank(stranger);
                core.settle(tid);
            } else {
                if (block.timestamp <= h.deadline) vm.warp(uint256(h.deadline) + 1);
                vm.roll(vm.getBlockNumber() + 1); // a deadline passes in a later block
                vm.prank(stranger);
                core.timeout(tid);
            }
        }
        assertEq(uint8(_state()), uint8(HandState.Idle), "inv 2: no deadlock");
        _assertConservation();
        vm.getRecordedLogs(); // discard logs of the rolled-back drive
        vm.revertToState(snap);
        vm.warp(ts);
        vm.roll(bn);
    }

    /// @notice Invariant 3: no external call by a non-obligated address moves the deadline.
    function _assertDeadlineNotArmable() internal {
        HandView memory h = _hv();
        if (h.state == HandState.Idle || h.state == HandState.Settle) return;
        uint64 dl = h.deadline;
        uint256 snap = vm.snapshotState();
        vm.startPrank(stranger);
        if (block.timestamp <= dl) {
            vm.expectRevert(ITrustPoker.DeadlineNotReached.selector);
            core.timeout(tid);
        }
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.startHand(tid);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.settle(tid);
        vm.expectRevert();
        core.submitShares(tid, new ShareBatch[](0));
        vm.expectRevert();
        core.act(tid, h.handId, h.street, h.currentBet, Action.Check, 0, new ShareBatch[](0));
        HandKeys memory noKeys;
        noKeys.pk = TestG1.G();
        vm.expectRevert();
        core.submitKey(tid, noKeys);
        vm.expectRevert();
        core.submitRecoveryShares(tid, _noEscrow(), new ShareBatch[](0));
        {
            DleqProof memory noComplaint;
            vm.expectRevert();
            core.complainEscrow(tid, h.handId, 0, _noEscrow(), TestG1.G(), noComplaint);
            vm.expectRevert();
            core.complainEscrow(tid, h.handId + 1, 0, _noEscrow(), TestG1.G(), noComplaint);
        }
        // Section 6.10: preparation calls never arm anything, and a stranger's are rejected.
        vm.expectRevert();
        core.submitNextKey(tid, h.handId + 1, bytes32(0), noKeys);
        Point[104] memory zero;
        vm.expectRevert();
        core.submitNextShuffle(tid, h.handId + 1, zero, zero, "");
        vm.expectRevert();
        core.submitNextShuffleLast(tid, h.handId + 1, zero, zero, "");
        // Section 9: a stranger's new-deck submissions are rejected.
        {
            Point[2] memory two;
            ReencProof memory noReenc;
            vm.expectRevert();
            core.submitReencrypt(tid, two, two, noReenc);
            vm.expectRevert();
            core.submitRedeal(tid, zero, zero, "");
            BlindProof memory noBlind;
            vm.expectRevert();
            core.submitBlinds(tid, new uint8[](1), new Point[](1), new Point[](1), noBlind);
            DleqProof memory noDleq;
            vm.expectRevert();
            core.submitOpenings(tid, new uint8[](1), new Point[](1), noDleq);
        }
        vm.stopPrank();
        assertEq(_hv().deadline, dl, "inv 3: deadline moved by an outsider");
        vm.getRecordedLogs();
        vm.revertToState(snap);
    }

    /// @notice Drains recorded logs and checks invariants 4, 5 and 6 on them.
    function _drainLogs() internal view {
        _checkLogs(vm.getRecordedLogs());
    }

    /// @notice The checks of `_drainLogs` on logs a test drained itself.
    function _checkLogs(Vm.Log[] memory logs) internal view {
        for (uint256 k; k < logs.length; ++k) {
            Vm.Log memory lg = logs[k];
            if (lg.emitter != address(core)) continue;
            bytes32 sig = lg.topics[0];
            if (sig == ITrustPoker.OffenderPenalized.selector) _checkPenalty(lg);
            else if (sig == ITrustPoker.PotAwarded.selector) _checkAward(lg);
            else if (sig == ITrustPoker.PenaltiesShared.selector) _checkShare(lg);
            else if (sig == ITrustPoker.PenaltiesReturned.selector) _checkReturn(lg);
            else if (sig == ITrustPoker.CardRevealed.selector) _checkReveal(lg);
            else if (sig == ITrustPoker.Frozen.selector) _checkFrozen(lg);
        }
    }

    /// @notice Invariant 23: an amount is frozen only at a table with dynamic penalties, only from a
    ///         seat that folded with the failure (a contender until then), at most `L − P_mid`.
    function _checkFrozen(Vm.Log memory lg) private view {
        uint256 tableId = uint256(lg.topics[1]);
        HandView memory h = core.handView(tableId);
        if (uint64(uint256(lg.topics[2])) != h.handId || h.state == HandState.Idle) return;
        TableView memory t = core.tableView(tableId);
        assertGt(t.params.dynamicPenalty, 0, "inv 23: frozen at a table without dynamic penalties");
        (uint128 fromBond, uint128 fromStack,) = abi.decode(lg.data, (uint128, uint128, uint32));
        assertGt(uint256(fromBond) + fromStack, 0, "inv 23: an empty freeze");
        assertLe(
            uint256(fromBond) + fromStack,
            uint256(h.liability) - t.params.penalties.mid,
            "inv 23: frozen more than L - P_mid"
        );
        uint8 seat = uint8(uint256(lg.topics[3]));
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].seat != seat) continue;
            assertTrue(
                h.players[i].folded && h.players[i].penalized, "inv 23: frozen from a seat that did not fail"
            );
        }
    }

    /// @notice Invariant 4: every offender loses at least P_pre (or everything it holds).
    function _checkPenalty(Vm.Log memory lg) private view {
        uint256 tableId = uint256(lg.topics[1]);
        uint8 seat = uint8(uint256(lg.topics[3]));
        (uint128 penalty,,) = abi.decode(lg.data, (uint128, uint8, bool));
        TableView memory t = core.tableView(tableId);
        if (penalty >= t.params.penalties.pre) return;
        SeatView memory s = t.seats[seat];
        assertTrue(s.status != SeatStatus.Ready, "inv 4: offender kept chips and paid < P_pre");
    }

    /// @notice Invariant 5: only non-folded roster seats win chips.
    function _checkAward(Vm.Log memory lg) private view {
        uint256 tableId = uint256(lg.topics[1]);
        HandView memory h = core.handView(tableId);
        if (uint64(uint256(lg.topics[2])) != h.handId) return;
        (,, uint8[] memory winners) = abi.decode(lg.data, (uint8, uint128, uint8[]));
        for (uint256 w; w < winners.length; ++w) {
            bool found;
            for (uint256 i; i < h.n; ++i) {
                if (h.players[i].seat != winners[w]) continue;
                found = true;
                assertFalse(h.players[i].folded, "inv 5: folded player won chips");
            }
            assertTrue(found, "inv 5: non-roster seat won chips");
        }
    }

    /// @notice Invariant 18: a penalty pool goes to exactly the participants not penalized in the
    ///         hand (section 10.4); with none of them it goes back to its payers (`_checkReturn`).
    function _checkShare(Vm.Log memory lg) private view {
        uint256 tableId = uint256(lg.topics[1]);
        HandView memory h = core.handView(tableId);
        if (uint64(uint256(lg.topics[2])) != h.handId) return;
        (uint128 amount, uint8[] memory seats) = abi.decode(lg.data, (uint128, uint8[]));
        assertGt(amount, 0, "inv 18: an empty pool shared");
        assertGt(seats.length, 0, "inv 18: a pool shared among nobody");
        uint256 clean;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].penalized) ++clean;
        }
        assertEq(seats.length, clean, "inv 18: recipients are the participants without a penalty");
        for (uint256 w; w < seats.length; ++w) {
            bool ok;
            for (uint256 i; i < h.n; ++i) {
                if (h.players[i].seat == seats[w] && !h.players[i].penalized) ok = true;
            }
            assertTrue(ok, "inv 18: a penalized or non-roster seat received a penalty share");
        }
    }

    /// @notice Invariant 18: a pool goes back to its payers only when every participant was
    ///         penalized in the hand, and then to each of them (section 10.4).
    function _checkReturn(Vm.Log memory lg) private view {
        uint256 tableId = uint256(lg.topics[1]);
        HandView memory h = core.handView(tableId);
        if (uint64(uint256(lg.topics[2])) != h.handId) return;
        (uint128 amount, uint8[] memory seats) = abi.decode(lg.data, (uint128, uint8[]));
        assertGt(amount, 0, "inv 18: an empty pool returned");
        assertEq(seats.length, h.n, "inv 18: a pool returned while a participant was not penalized");
        for (uint256 i; i < h.n; ++i) {
            assertTrue(
                h.players[i].penalized, "inv 18: a pool returned while a participant was not penalized"
            );
            assertEq(seats[i], h.players[i].seat, "inv 18: returned to the payers in seat order");
        }
    }

    /// @notice Invariant 6: a revealed card's accumulator includes every holder of its deck: all n
    ///         participants for a hole card; for a community card the holders of the current deck
    ///         (checked while the hand still holds that deck).
    function _checkReveal(Vm.Log memory lg) private view {
        uint256 tableId = uint256(lg.topics[1]);
        HandView memory h = core.handView(tableId);
        if (uint64(uint256(lg.topics[2])) != h.handId) return;
        (uint8 deckIndex, uint8 cardId) = abi.decode(lg.data, (uint8, uint8));
        (,,, uint16 mask, uint8 id) = core.card(tableId, deckIndex);
        uint16 full = uint16((1 << h.n) - 1);
        if (deckIndex > 2 * h.n) {
            full = 0;
            for (uint256 i; i < h.n; ++i) {
                if (h.players[i].holder) full |= uint16(1 << i);
            }
        }
        if (deckIndex < 2 * h.n || h.state != HandState.Idle) {
            assertEq(mask, full, "inv 6: card revealed without all shares");
        }
        assertEq(id, cardId, "revealed card id");
        if (deckIndex > 2 * h.n && h.deckGen > 0 && h.state != HandState.Idle) _checkNewDeckCard(h, cardId);
    }

    /// @notice Invariant 10: a new deck's community card is on the board once and is no hole card
    ///         of a holder of that deck.
    function _checkNewDeckCard(HandView memory h, uint8 cardId) private view {
        uint256 same;
        for (uint256 p; p < 5; ++p) {
            if (h.board[p] == cardId) ++same;
        }
        assertEq(same, 1, "inv 10: a card twice on the board");
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].holder) continue;
            uint8 seat = h.players[i].seat;
            assertTrue(
                _peekHole(seat, 0) != cardId && _peekHole(seat, 1) != cardId, "inv 10: a holder's hole card"
            );
        }
    }

    // ------------------------------------------------------------------ assertions

    function _assertState(HandState s) internal view {
        assertEq(uint8(_state()), uint8(s), "hand state");
    }
}
