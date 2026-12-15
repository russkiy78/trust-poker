// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {AcceptAllSigma, AcceptAllShuffle} from "../utils/AcceptAllVerifier.sol";
import {MockWallet} from "../scenarios/Sessions.t.sol";
import {TrustPoker} from "../../src/TrustPoker.sol";
import {CardTable} from "../../src/CardTable.sol";
import {IBank} from "../../src/interfaces/IBank.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    HandState,
    Action,
    HandView,
    TableParams,
    SeatStatus,
    SessionGrant,
    ShareBatch,
    Obligation,
    BotKind
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Regression tests for the second independent review. Each reviewer PoC (R2-1 .. R2-5)
///         is kept with its assertions inverted: it asserts that the attack fails.
contract Review2FindingsRegression is TableHarness {
    function _deal3(string memory h0, string memory h1, string memory h2, string memory board)
        internal
        pure
        returns (Deal memory d)
    {
        d.holes = new string[](3);
        (d.holes[0], d.holes[1], d.holes[2]) = (h0, h1, h2);
        d.board = board;
    }

    function _table3(uint128[3] memory stacks) internal {
        TableParams memory p = _params();
        p.minBuyIn = 10;
        _createTable(p);
        string[3] memory names = ["p0", "p1", "p2"];
        for (uint256 i; i < 3; ++i) {
            _join(_player(names[i]), uint8(i), stacks[i]);
        }
    }

    /// @dev What `seat` decodes for deck index `idx` from the public accumulator and its own key:
    ///      c2 - acc - sk*c1 (a card only if every other share is already in).
    function _decodeAs(uint8 seat, uint8 idx) internal view returns (uint8) {
        (Point memory c1, Point memory c2, Point memory acc,,) = core.card(tid, idx);
        Point memory own = TestG1.mul(c1, _handSk(seat));
        Point memory m = TestG1.sub(TestG1.sub(c2, acc), own);
        return cardTable.idOf(m);
    }

    function _obligationCount(uint8 seat) internal view returns (uint256 c) {
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].seat == seat) ++c;
        }
    }

    // ------------------------------------------------------------------ M-1 (R2-5)

    /// R2-5 inverted. n = 3: X (p1) and the folded colluder H (p0) against V (p2).
    /// (a) A voluntary fold must carry the release, so H cannot keep its shares back.
    /// (b) Only a timeout fold leaves H unreleased, and then H must release in phase A, before the
    ///     contenders' shares exist: H cannot decode any board card when it decides.
    function test_review2_M1_foldedColluderDecidesBlind() public {
        _table3([uint128(500), 500, 500]);
        _dealHand(_deal3("2c3d", "7h2s", "AsAd", "Ah7c9d4sJh"));
        // (a) H's fold without its release is rejected.
        _actReverts(seated[tid][0].op, ITrustPoker.BadCardSet.selector, Action.Fold, 0, new ShareBatch[](0));
        // (b) H stays silent instead: the automatic fold leaves it unreleased.
        _timeout();
        assertFalse(_hv().players[0].released);
        _act(1, Action.RaiseTo, 500); // X shoves 7-2
        _act(2, Action.Call, 0); // V calls with aces
        _assertState(HandState.Runout);
        HandView memory h = _hv();
        assertEq(h.runoutStep, 1);
        assertEq(h.sharePhase, 1, "phase A first");
        assertEq(_obligationCount(1) + _obligationCount(2), 0, "the contenders wait");
        uint64 board = (1 << 7) | (1 << 8) | (1 << 9) | (1 << 11) | (1 << 13);
        ShareBatch[] memory early = _batches(1, board);
        vm.prank(seated[tid][1].op);
        vm.expectRevert(ITrustPoker.NotObligated.selector);
        core.submitShares(tid, early);
        // When H must decide, no board card is decodable for it.
        uint8[5] memory idx = [7, 8, 9, 11, 13];
        for (uint256 k; k < 5; ++k) {
            assertEq(_decodeAs(0, idx[k]), 0, "H cannot see the board before deciding");
        }
        _fulfil(0); // H releases blind
        assertEq(_hv().sharePhase, 2, "then the contenders");
        _fulfilAll();
        _settle();
        assertEq(_stack(2), 1000, "V's aces win X's stack (H folded with nothing in)");
        assertEq(_stack(1), 0);
        _checkInvariants();
    }

    /// H may still withhold blind: H pays P_mid and a strike, and X and V go on with a new deck
    /// (section 9). The withhold refunds nobody.
    function test_review2_M1_blindWithholdRefundsNobody() public {
        strictTables = true; // a new deck after the community failure (section 15)
        _table3([uint128(500), 500, 500]);
        _dealHand(_deal3("2c3d", "7h2s", "AsAd", "Ah7c9d4sJh"));
        _timeout(); // H: automatic fold, unreleased
        _act(1, Action.RaiseTo, 500);
        _act(2, Action.Call, 0);
        _timeout(); // H withholds in phase A, before any share of the contenders
        _assertState(HandState.Redeal);
        HandView memory h = _hv();
        assertTrue(h.players[0].penalized, "H pays P_mid");
        assertFalse(h.players[0].holder, "H holds no share of the new deck");
        assertTrue(h.players[1].holder && h.players[2].holder);
        _setRedealTop("Kh8c5d4sJc");
        _redeal();
        _fulfilAll();
        _settle();
        assertEq(_stack(2), 1000 + 25, "V's aces win the pot, plus half of H's P_mid");
        assertEq(_stack(1), 25, "X gets only half of H's P_mid");
        assertEq(_seatView(0).bond, 50, "H pays P_mid");
        assertEq(_seatView(0).strikes, 1);
        assertEq(bank.totalForfeited(), 0, "nothing forfeited");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ L-1 (R2-1)

    /// R2-1 inverted: sitIn + sitOut does not restart the eviction clock; it is cleared only
    /// when the seat is dealt into a hand.
    function test_review2_L1_evictionClockSurvivesSitIn() public {
        _headsUp(0, 500, 1, 500);
        address bob = seated[tid][1].op;
        vm.prank(bob);
        core.sitOut(tid);
        uint64 since = _seatView(1).sitOutSince;
        vm.warp(block.timestamp + 800);
        vm.startPrank(bob);
        core.sitIn(tid);
        core.sitOut(tid); // same block: never dealt in
        vm.stopPrank();
        assertEq(_seatView(1).sitOutSince, since, "the clock keeps running");
        vm.warp(block.timestamp + 200); // 1000 s since the first sit-out
        core.evict(tid, 1);
        assertEq(uint8(_seatView(1).status), uint8(SeatStatus.Empty), "evicted");
        _checkInvariants();
    }

    /// The clock is cleared when the seat is dealt in, and starts again at its next sit-out.
    function test_review2_L1_clockClearedWhenDealtIn() public {
        _headsUp(0, 500, 1, 500);
        address bob = seated[tid][1].op;
        vm.prank(bob);
        core.sitOut(tid);
        vm.warp(block.timestamp + 800);
        vm.prank(bob);
        core.sitIn(tid);
        _dealHand(_defaultDeal());
        assertEq(_seatView(1).sitOutSince, 0, "dealt in: clock cleared");
        _act(_toActSeat(), Action.Fold, 0);
        _settle();
        vm.prank(bob);
        core.sitOut(tid);
        assertEq(_seatView(1).sitOutSince, block.timestamp, "a new clock");
        vm.warp(block.timestamp + 900);
        vm.expectRevert(ITrustPoker.EvictTooEarly.selector);
        core.evict(tid, 1);
    }

    // ------------------------------------------------------------------ L-2 (R2-2)

    /// R2-2 inverted: an owner cannot bind a third party as operator without its consent, so the
    /// third party can still join.
    function test_review2_L2_setOperatorNeedsConsent() public {
        _headsUp(0, 500, 1, 500);
        Player memory victim = _player("victim");
        address owner = seated[tid][0].owner;
        vm.prank(owner);
        vm.expectRevert(ITrustPoker.InvalidConsent.selector);
        core.setOperator(tid, victim.owner, "");
        // A consent signed by someone else, or for another table, is rejected too.
        (, uint256 otherKey) = makeAddrAndKey("other");
        bytes memory wrong = _consent(tid, owner, otherKey);
        vm.prank(owner);
        vm.expectRevert(ITrustPoker.InvalidConsent.selector);
        core.setOperator(tid, victim.owner, wrong);
        Point memory victimEnc = TestG1.mulG(victim.encSk);
        KeyProof memory victimKp = _seatProof(victim, 2);
        vm.prank(victim.owner);
        core.join(tid, 2, 500, BotKind.None, victimEnc, victimKp, "", _noGrant(), "");
        assertEq(_seatView(2).owner, victim.owner, "the victim joined");
        // With consent the change goes through.
        (address session, uint256 sessionKey) = makeAddrAndKey("session");
        bytes memory other = _consent(tid + 1, owner, sessionKey);
        vm.prank(owner);
        vm.expectRevert(ITrustPoker.InvalidConsent.selector);
        core.setOperator(tid, session, other);
        bytes memory ok = _consent(tid, owner, sessionKey);
        vm.prank(owner);
        core.setOperator(tid, session, ok);
        assertEq(_seatView(0).operator, session);
        // Back to the owner needs no consent.
        vm.prank(owner);
        core.setOperator(tid, owner, "");
        assertEq(_seatView(0).operator, owner);
        _checkInvariants();
    }

    /// An ERC-1271 contract wallet consents through `isValidSignature`.
    function test_review2_L2_erc1271Consent() public {
        _headsUp(0, 500, 1, 500);
        (address eoa, uint256 key) = makeAddrAndKey("walletKey");
        MockWallet wallet = new MockWallet(eoa);
        bytes memory sig = _consent(tid, seated[tid][0].owner, key);
        // `_consent` signs for `vm.addr(key)`; the wallet signs the same struct with its own address.
        (, string memory nm, string memory ver, uint256 chainId, address verifying,,) = core.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256(bytes(nm)),
                keccak256(bytes(ver)),
                chainId,
                verifying
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("OperatorConsent(uint256 tableId,address owner,address operator)"),
                tid,
                seated[tid][0].owner,
                address(wallet)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(key, keccak256(abi.encodePacked(hex"1901", domain, structHash)));
        vm.prank(seated[tid][0].owner);
        vm.expectRevert(ITrustPoker.InvalidConsent.selector);
        core.setOperator(tid, address(wallet), sig); // signed for the EOA, not the wallet
        vm.prank(seated[tid][0].owner);
        core.setOperator(tid, address(wallet), abi.encodePacked(r, s, v));
        assertEq(_seatView(0).operator, address(wallet));
    }

    // ------------------------------------------------------------------ L-3 (R2-4)

    /// R2-4 inverted: n = 3, Runout step 2, the all-in player AND the covering player both fail to
    /// show: every remaining player failed at its hole cards, so the pot is split as equal hands
    /// (section 8.5); the all-in offender does not take it.
    function test_review2_L3_allInOffenderNoLongerTakesPot() public {
        _table3([uint128(50), 500, 500]);
        _dealHand(_deal3("2c3d", "AsAd", "KsKd", "Ah7c9d4sJh"));
        _act(0, Action.RaiseTo, 50); // all-in with 3-high
        _act(1, Action.Call, 0);
        _act(2, Action.Fold, 0); // BB folds, 10 dead
        _assertState(HandState.Runout);
        _fulfilCurrent(); // step 1: board
        assertEq(_hv().runoutStep, 2);
        _timeout(); // nobody shows
        HandView memory h = _hv();
        assertFalse(h.players[0].folded, "split: not force-mucked");
        assertFalse(h.players[1].folded, "split: not force-mucked");
        _assertState(HandState.Settle);
        _settle();
        assertEq(_stack(0), 55, "equal hands: own 50 plus half of the dead blind");
        assertEq(_stack(1), 505);
        _checkInvariants();
    }

    /// When the covering player showed, the all-in player that does not show is mucked by force
    /// (section 8.5): the covering player wins.
    function test_review2_L3_silentAllInMuckedWhenAnotherShowed() public {
        _table3([uint128(50), 500, 500]);
        _dealHand(_deal3("AsAd", "KsKd", "QsQd", "Ah7c2d9h3c"));
        _act(0, Action.RaiseTo, 50);
        _act(1, Action.Call, 0);
        _act(2, Action.Fold, 0);
        _fulfilCurrent();
        assertEq(_hv().runoutStep, 2);
        _fulfil(1); // the covering player shows
        _timeout(); // the all-in player does not
        assertTrue(_hv().players[0].folded, "forced muck");
        assertFalse(_hv().players[0].penalized, "no penalty");
        _settle();
        assertEq(_stack(0), 0, "the mucked aces win nothing");
        assertEq(_stack(1), 560, "the covering player takes the pot");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ L-4 (R2-3)

    /// R2-3 inverted: a penalty is shared at the end of the hand in which it was charged (section
    /// 10.4), among that hand's participants, so a second account of the opponent that joins later
    /// cannot collect it in the next hand.
    function test_review2_L4_sybilCannotHarvestPenalty() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKey(_rosterIndexOf(0));
        _timeout(); // bob misses KeyGen: P_pre = 10 to alice at the end of the hand, bob sits out
        assertEq(_stack(0), 510, "alice was in the hand: her share");
        assertEq(bank.totalForfeited(), 0);
        _join(_player("aliceSybil"), 2, 500);
        _dealHand(_deal2("AsKd", "QhQc", "2c7d9hJs3d"));
        assertEq(_hv().pot, 15, "blinds only");
        assertEq(_hv().penaltyPool, 0, "nothing carried into the next hand");
        _act(_toActSeat(), Action.Fold, 0);
        _settle();
        assertEq(uint256(_stack(0)) + _stack(2), 1010, "alice's share and their own chips, nothing more");
        _checkInvariants();
    }

    // ------------------------------------------------------------------ L-5

    /// `createTable` requires BB <= P_pre <= P_deal <= P_mid <= bond (scenario F8 covers the
    /// rejected orders); the defaults satisfy it.
    function test_review2_L5_defaultsSatisfyOrder() public {
        _createTable(_params());
        TableParams memory p = _tv().params;
        assertTrue(p.bigBlind <= p.penalties.pre);
        assertTrue(p.penalties.pre <= p.penalties.deal);
        assertTrue(p.penalties.deal <= p.penalties.mid);
        assertTrue(p.penalties.mid <= p.bond);
    }
}

/// @notice TEST ONLY. A bank that records the core's hand state whenever the core moves chips,
///         to check checks-effects-interactions at the end of a hand (review 2, I-2).
contract ProbeBank is IBank {
    address public immutable override core;
    uint256 public probedTable;
    HandState[] public statesAtRelease;
    HandState[] public statesAtForfeit;
    mapping(address => uint256) public override balanceOf;
    uint256 public override totalLocked;
    uint256 public override totalForfeited;
    address public constant override treasury = address(0x7EA5);

    constructor(address core_) {
        core = core_;
    }

    function setProbe(uint256 tableId) external {
        probedTable = tableId;
    }

    function claim() external {
        balanceOf[msg.sender] += 1_000_000;
    }

    function lock(address player, uint256 amount) external {
        balanceOf[player] -= amount;
        totalLocked += amount;
    }

    function release(address player, uint256 amount) external {
        statesAtRelease.push(ITrustPoker(core).handView(probedTable).state);
        totalLocked -= amount;
        balanceOf[player] += amount;
    }

    function forfeit(uint256 amount) external {
        statesAtForfeit.push(ITrustPoker(core).handView(probedTable).state);
        totalLocked -= amount;
        balanceOf[treasury] += amount;
        totalForfeited += amount;
    }

    function withdraw(address, uint256) external {}

    function releases() external view returns (uint256) {
        return statesAtRelease.length;
    }

    function forfeits() external view returns (uint256) {
        return statesAtForfeit.length;
    }
}

/// @notice I-2: at the end of a hand every state change, `Idle` included, precedes the bank calls.
contract Review2EndOfHandOrder is Test {
    function test_review2_I2_bankCallsAfterIdle() public {
        address sig = address(new AcceptAllSigma());
        address shf = address(new AcceptAllShuffle());
        CardTable cardTable = new CardTable();
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        ProbeBank bank = new ProbeBank(predicted);
        TrustPoker core = new TrustPoker(address(bank), address(cardTable), sig, shf);
        TableParams memory p;
        p.maxSeats = 2;
        p.smallBlind = 5;
        p.bigBlind = 10;
        p.minBuyIn = 100;
        p.maxBuyIn = 2000;
        SessionGrant memory noGrant;
        uint256 tid = core.createTable(p, noGrant, "");
        bank.setProbe(tid);
        address alice = makeAddr("alice");
        address bob = makeAddr("bob");
        vm.prank(alice);
        bank.claim();
        vm.prank(bob);
        bank.claim();
        // The accepting Σ verifier takes any seat key proof.
        KeyProof memory anyProof;
        Point memory g = TestG1.G();
        vm.prank(alice);
        core.join(tid, 0, 500, BotKind.None, g, anyProof, "", noGrant, "");
        vm.prank(bob);
        core.join(tid, 1, 500, BotKind.None, g, anyProof, "", noGrant, "");
        core.startHand(tid);
        vm.prank(bob);
        core.leaveTable(tid); // in a hand: deferred to its end
        vm.warp(block.timestamp + 61);
        // Both miss KeyGen: cancel; both pay P_pre and nobody is left to share it with, so it is
        // forfeited (section 10.4); bob's deferred leave is released.
        core.timeout(tid);
        assertEq(bank.releases(), 1, "bob's stack and bond released");
        assertEq(bank.balanceOf(bob), 1_000_000 - 600 + 590, "stack 500 and bond 100 - P_pre");
        assertEq(bank.forfeits(), 1, "the penalties forfeited");
        assertEq(bank.totalForfeited(), 20, "two P_pre, nobody to share them with");
        assertEq(uint8(bank.statesAtRelease(0)), uint8(HandState.Idle), "release after Idle");
        assertEq(uint8(bank.statesAtForfeit(0)), uint8(HandState.Idle), "forfeit after Idle");
    }
}
