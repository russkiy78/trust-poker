// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test, Vm} from "forge-std/Test.sol";
import {TrustPoker} from "../../src/TrustPoker.sol";
import {PlayChipsBank} from "../../src/PlayChipsBank.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    KeyEscrow,
    HandKeys,
    TableMode,
    HandState,
    Action,
    ShareBatch,
    SessionGrant,
    Obligation,
    ObligationKind,
    TableView,
    HandView,
    NextHandView,
    HandPlayerView,
    SeatView,
    SeatStatus,
    BotKind,
    RedealView,
    ReencProof,
    BlindProof,
    DleqProof
} from "../../src/interfaces/ITrustPokerTypes.sol";
import {TestG1} from "../utils/TestG1.sol";
import {D0} from "../../src/core/Types.sol";
import {Lagrange} from "../../src/core/Lagrange.sol";

/// @notice TEST ONLY. Invariant-test handler (docs/ARCHITECTURE.md section 9): drives one
///         9-seat table through random joins (direct and through session grants), leaves,
///         top-ups, sit-outs, posting to enter, evictions, operator changes, revocations, hands
///         with random legal actions, owed obligations (recoveries and new decks after community
///         failures included), preparations of the next hand, skipped obligations (time warps and
///         timeouts), settlement, and invalid share submissions.
///
///         Scalars are small (hand keys < 2^40, deck randomness < 2^12) so a run stays fast;
///         the curve arithmetic is real. Ghost counters record unexpected reverts and violations
///         of protocol section 13 invariants 3 to 7, 9, 10, 12, 13, 15, 16, 18 and 20 observed during
///         the calls; the invariant test asserts them and checks 1, 2, 8, 9, 12, 13, 16, 18 and 19
///         on the state.
contract Handler is Test {
    uint256 internal constant ACTORS = 12;
    /// @notice The last deck the handler submitted in the current hand and in a preparation.
    bytes internal lastDeck; // abi.encode(Point[104])
    bytes internal prepDeck;

    TrustPoker public immutable core;
    PlayChipsBank public immutable bank;
    uint256 public immutable tid;

    address[ACTORS] public owners;
    uint256[ACTORS] internal ownerKeys;
    address[ACTORS] public sessions;
    uint256[ACTORS] internal sessionKeys;

    // ---- ghosts
    uint256 public claimedTotal;
    uint256 public unexpected;
    string public lastUnexpected;
    uint256 public violations;
    string public lastViolation;
    bytes32[] public grantIds;
    mapping(bytes32 grantId => uint128) public maxLockOf;
    mapping(bytes32 grantId => uint256) public operatorLocked;

    constructor(TrustPoker core_, PlayChipsBank bank_, uint256 tid_) {
        core = core_;
        bank = bank_;
        tid = tid_;
        for (uint256 i; i < ACTORS; ++i) {
            (owners[i], ownerKeys[i]) = makeAddrAndKey(string.concat("owner", vm.toString(i)));
            (sessions[i], sessionKeys[i]) = makeAddrAndKey(string.concat("session", vm.toString(i)));
        }
        vm.recordLogs();
    }

    // ------------------------------------------------------------------ helpers

    function grantCount() external view returns (uint256) {
        return grantIds.length;
    }

    function _proof() internal pure returns (KeyProof memory p) {}

    function _noGrant() internal pure returns (SessionGrant memory g) {}

    function _tv() internal view returns (TableView memory) {
        return core.tableView(tid);
    }

    function _hv() internal view returns (HandView memory) {
        return core.handView(tid);
    }

    function _unexpected(string memory where, bytes memory err) internal {
        ++unexpected;
        lastUnexpected = string.concat(where, ": ", vm.toString(err));
    }

    function _violation(string memory what) internal {
        ++violations;
        lastViolation = what;
    }

    function _actorOf(address owner) internal view returns (uint256) {
        for (uint256 i; i < ACTORS; ++i) {
            if (owners[i] == owner) return i;
        }
        return type(uint256).max;
    }

    /// @notice Seat of the first occupied seat at or after `seed` (mod 9), or 255.
    function _occupied(uint256 seed) internal view returns (uint8) {
        TableView memory t = _tv();
        for (uint256 k; k < 9; ++k) {
            uint256 s = (seed % 9 + k) % 9;
            if (t.seats[s].owner != address(0)) return uint8(s);
        }
        return 255;
    }

    function _claimFor(address who, uint256 need) internal {
        while (bank.balanceOf(who) < need) {
            vm.prank(who);
            bank.claim();
            claimedTotal += bank.CLAIM_AMOUNT();
        }
    }

    /// @notice Hand key: small, unique per (hand, seat), never zero.
    function _sk(uint64 handId, uint8 seat) internal pure returns (uint256) {
        return (uint256(handId) * 16 + seat + 1) * 1_000_003;
    }

    /// @notice Board key of a resilient hand (§6.1): small, unique, never a hand key.
    function _bk(uint64 handId, uint8 seat) internal pure returns (uint256) {
        return (uint256(handId) * 16 + seat + 1) * 1_000_033;
    }

    /// @notice Full key `q = sk + bk` of `seat` in hand `h` (`sk` in a strict hand, §1).
    function _q(HandView memory h, uint8 seat) internal pure returns (uint256) {
        uint256 sk = _sk(h.handId, seat);
        return h.resilient ? sk + _bk(h.handId, seat) : sk;
    }

    /// @notice Keys of roster index `i` (`seat`) for hand `handId` of `n` players (§6.1): the hand
    ///         key, and if `res` the board key with its escrow (accepting Σ verifier: no proofs).
    function _keys(uint64 handId, uint8 seat, uint256 n, uint256 i, bool res)
        internal
        view
        returns (HandKeys memory k)
    {
        k.pk = TestG1.mulG(_sk(handId, seat));
        if (!res) return k;
        k.bpk = TestG1.mulG(_bk(handId, seat));
        k.escrow = _escrow(handId, seat, n, i);
    }

    function _rosterOf(HandView memory h, uint8 seat) internal pure returns (uint256 i) {
        while (h.players[i].seat != seat) ++i;
    }

    /// @notice Escrow share `s_ij = f_i(x_j)` of `seat` in hand `handId` of `n` players for roster
    ///         index `j`: `f_i(x) = bk_i + Σ a_m x^m`, degree n − 2, small coefficients.
    function _escrowShare(uint64 handId, uint8 seat, uint256 n, uint256 j) internal pure returns (uint256 s) {
        uint256 x = j + 1;
        uint256 xp = 1;
        s = _bk(handId, seat);
        for (uint256 m = 1; m + 2 <= n; ++m) {
            xp *= x;
            s += _coef(handId, seat, m) * xp;
        }
    }

    function _coef(uint64 handId, uint8 seat, uint256 m) internal pure returns (uint256) {
        return (uint256(handId) * 256 + uint256(seat) * 16 + m) * 7919;
    }

    /// @notice Escrow of roster index `i` (`seat`) in hand `handId` of `n` players with real
    ///         Feldman commitments; `ct` are placeholders (the accepting Σ verifier does not check
    ///         them, and the handler files no complaints).
    function _escrow(uint64 handId, uint8 seat, uint256 n, uint256 i)
        internal
        view
        returns (KeyEscrow memory e)
    {
        e.A = new Point[](n - 2);
        for (uint256 m = 1; m + 2 <= n; ++m) {
            e.A[m - 1] = TestG1.mulG(_coef(handId, seat, m));
        }
        e.ct = new uint256[](n - 1);
        for (uint256 k; k + 1 < n; ++k) {
            e.ct[k] = _escrowShare(handId, seat, n, k < i ? k : k + 1);
        }
    }

    /// @notice Seat key of `actor` (the accepting Σ verifier takes any seat key proof).
    function _encPk(uint256 actor) internal view returns (Point memory) {
        return TestG1.mulG(1000 + actor);
    }

    /// @notice Recovery shares of helper `ob.seat` for the recovered seat: `λ_j·s_dj·c1` (§8.11).
    ///         Inv. 20: only in a resilient hand, for its recovered seat, on the first deck, in the
    ///         community states.
    function _recover(HandView memory h, Obligation memory ob) internal {
        bool community = h.state == HandState.Reveal || (h.state == HandState.Runout && h.runoutStep == 1);
        if (!h.resilient || h.recoveredSeat == type(uint8).max || h.deckGen != 0 || !community) {
            _violation("inv 20: a recovery obligation outside a resilient hand's first-deck recovery");
            return;
        }
        if (ob.seat == h.recoveredSeat) _violation("inv 20: the recovered seat owes its own recovery");
        uint256 d = _rosterOf(h, h.recoveredSeat);
        uint256 j = _rosterOf(h, ob.seat);
        uint256 scalar = mulmod(
            Lagrange.coefficient(h.n, d, j), _escrowShare(h.handId, h.recoveredSeat, h.n, j), Lagrange.R
        );
        ShareBatch[] memory b = _sharesWith(scalar, ob.cardMask, 16);
        KeyEscrow memory e = _escrow(h.handId, h.recoveredSeat, h.n, d);
        vm.prank(_tv().seats[ob.seat].operator);
        try core.submitRecoveryShares(tid, e, b) {}
        catch (bytes memory err) {
            _unexpected("submitRecoveryShares", err);
        }
    }

    // ------------------------------------------------------------------ seat actions

    function join(uint256 actorSeed, uint256 seatSeed, uint256 buyInSeed, bool viaGrant, uint256 budgetSeed)
        external
    {
        TableView memory t = _tv();
        uint256 actor = type(uint256).max;
        for (uint256 k; k < ACTORS; ++k) {
            uint256 a = (actorSeed % ACTORS + k) % ACTORS;
            if (!_tiedToTable(t, owners[a]) && !_tiedToTable(t, sessions[a])) {
                actor = a;
                break;
            }
        }
        uint8 seat = 255;
        for (uint256 k; k < 9; ++k) {
            uint256 s = (seatSeed % 9 + k) % 9;
            if (t.seats[s].owner == address(0)) {
                seat = uint8(s);
                break;
            }
        }
        if (actor == type(uint256).max || seat == 255) return;
        uint128 buyIn = uint128(bound(buyInSeed, t.params.minBuyIn, t.params.maxBuyIn));
        _claimFor(owners[actor], uint256(buyIn) + t.params.bond);
        _checkDeadlineUnchanged(true);
        if (viaGrant) _joinWithGrant(actor, seat, buyIn, uint256(buyIn) + t.params.bond, budgetSeed);
        else _joinDirect(actor, seat, buyIn);
        // Every other newcomer posts to enter (section 5 rule 5a) instead of waiting.
        SeatView memory joined = _tv().seats[seat];
        if (buyInSeed % 2 == 1 && joined.owner != address(0) && joined.strikes == 0) {
            vm.prank(joined.operator);
            try core.postToEnter(tid, true) {}
            catch (bytes memory err) {
                _unexpected("postToEnter after join", err);
            }
        }
        _checkDeadlineUnchanged(false);
        _drain();
    }

    function _joinDirect(uint256 actor, uint8 seat, uint128 buyIn) internal {
        Point memory encPk = _encPk(actor);
        vm.prank(owners[actor]);
        try core.join(tid, seat, buyIn, BotKind.None, encPk, _proof(), "", _noGrant(), "") {}
        catch (bytes memory err) {
            _unexpected("join", err);
        }
    }

    function _joinWithGrant(uint256 actor, uint8 seat, uint128 buyIn, uint256 cost, uint256 budgetSeed)
        internal
    {
        uint128 maxLock = uint128(bound(budgetSeed, cost, 3 * cost));
        SessionGrant memory g = SessionGrant(
            owners[actor],
            sessions[actor],
            budgetSeed % 2 == 0 ? 0 : tid,
            maxLock,
            uint64(block.timestamp + 7 days),
            budgetSeed
        );
        bytes32 gid = core.grantId(g);
        bytes memory sig;
        {
            (uint8 v, bytes32 r, bytes32 sg) = vm.sign(ownerKeys[actor], gid);
            sig = abi.encodePacked(r, sg, v);
        }
        bool expectFail = core.grantRevoked(owners[actor], gid) || core.grantSpent(gid) + cost > maxLock;
        uint256 lockedBefore = bank.totalLocked();
        Point memory encPk = _encPk(actor);
        vm.prank(sessions[actor]);
        try core.join(tid, seat, buyIn, BotKind.None, encPk, _proof(), "", g, sig) {
            if (expectFail) _violation("join through a revoked or exhausted grant");
            if (maxLockOf[gid] == 0) grantIds.push(gid);
            maxLockOf[gid] = maxLock;
            operatorLocked[gid] += bank.totalLocked() - lockedBefore;
        } catch (bytes memory err) {
            if (!expectFail) _unexpected("join(grant)", err);
        }
    }

    function _tiedToTable(TableView memory t, address a) internal pure returns (bool) {
        for (uint256 s; s < 9; ++s) {
            if (t.seats[s].owner == a || t.seats[s].operator == a) return true;
        }
        return false;
    }

    function _manager(uint8 seat, bool byOperator) internal view returns (address) {
        SeatView memory s = _tv().seats[seat];
        return byOperator ? s.operator : s.owner;
    }

    function leaveSeat(uint256 seed, bool byOperator) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        TableView memory t = _tv();
        SeatView memory sv = t.seats[seat];
        uint256 before = bank.balanceOf(sv.owner);
        uint256 seatedCount;
        for (uint256 k; k < 9; ++k) {
            if (t.seats[k].owner != address(0)) ++seatedCount;
        }
        // Stack and bond go to the owner; leaving burns nothing (protocol section 10.4).
        uint256 expected = uint256(sv.stack) + sv.bond;
        uint256 burnedBefore = bank.totalBurned();
        bool inHand = _inHand(seat);
        _checkDeadlineUnchanged(true);
        vm.prank(_manager(seat, byOperator));
        try core.leaveTable(tid) {}
        catch (bytes memory err) {
            _unexpected("leaveTable", err);
        }
        _checkDeadlineUnchanged(false);
        if (!inHand && bank.balanceOf(sv.owner) != before + expected) {
            _violation("inv 12: leave did not release stack and bond to the owner");
        }
        if (!inHand && bank.totalBurned() != burnedBefore) _violation("10.4: a leave burned chips");
        _drain();
    }

    function _inHand(uint8 seat) internal view returns (bool) {
        HandView memory h = _hv();
        if (h.state == HandState.Idle) return false;
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].seat == seat) return true;
        }
        return false;
    }

    function topUp(uint256 seed, uint256 amountSeed, bool byOperator) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        SeatView memory s = _tv().seats[seat];
        address sender = byOperator ? s.operator : s.owner;
        uint128 amount = uint128(bound(amountSeed, 1, 500));
        _claimFor(s.owner, amount);
        uint256 lockedBefore = bank.totalLocked();
        _checkDeadlineUnchanged(true);
        vm.prank(sender);
        try core.topUp(tid, amount) {
            if (sender != s.owner) {
                if (s.grantId == bytes32(0)) _violation("inv 13: operator without grant locked funds");
                operatorLocked[s.grantId] += bank.totalLocked() - lockedBefore;
            }
        } catch {}
        _checkDeadlineUnchanged(false);
        _drain();
    }

    function topUpBond(uint256 seed, bool byOperator) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        SeatView memory s = _tv().seats[seat];
        address sender = byOperator ? s.operator : s.owner;
        _claimFor(s.owner, 1000);
        uint256 lockedBefore = bank.totalLocked();
        _checkDeadlineUnchanged(true);
        vm.prank(sender);
        try core.topUpBond(tid) {
            if (sender != s.owner) operatorLocked[s.grantId] += bank.totalLocked() - lockedBefore;
        } catch {}
        _checkDeadlineUnchanged(false);
        _drain();
    }

    function sitOut(uint256 seed, bool byOperator) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        _checkDeadlineUnchanged(true);
        vm.prank(_manager(seat, byOperator));
        try core.sitOut(tid) {}
        catch (bytes memory err) {
            _unexpected("sitOut", err);
        }
        _checkDeadlineUnchanged(false);
        _drain();
    }

    function sitIn(uint256 seed, bool byOperator) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        SeatView memory s = _tv().seats[seat];
        bool allowed = s.status == SeatStatus.SittingOut && s.stack > 0 && s.bond >= _tv().params.bond;
        vm.prank(_manager(seat, byOperator));
        try core.sitIn(tid) {
            if (!allowed) _violation("sitIn accepted against the rules");
        } catch (bytes memory err) {
            if (allowed) _unexpected("sitIn", err);
        }
        _drain();
    }

    /// @notice Protocol section 4.2: sets or clears a seat's `postToEnter` flag. Turning it on
    ///         is rejected exactly for a seat with strikes; no deadline moves.
    function postToEnter(uint256 seed, bool on, bool byOperator) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        bool allowed = !on || _tv().seats[seat].strikes == 0;
        _checkDeadlineUnchanged(true);
        vm.prank(_manager(seat, byOperator));
        try core.postToEnter(tid, on) {
            if (!allowed) _violation("postToEnter accepted with strikes");
            if (_tv().seats[seat].postToEnter != on) _violation("postToEnter flag not stored");
        } catch (bytes memory err) {
            if (allowed) _unexpected("postToEnter", err);
        }
        _checkDeadlineUnchanged(false);
        _drain();
    }

    /// @notice Section 5 rule 5a after a `startHand`: every poster had the flag, was not
    ///         established, had no strikes and chips for both blinds, and holds no position (the
    ///         view shows the small blind only when one was posted); every participant's flag is
    ///         cleared.
    function _checkPosters(TableView memory before) internal {
        HandView memory h = _hv();
        TableView memory t = _tv();
        uint128 need = before.params.bigBlind + before.params.smallBlind;
        for (uint256 i; i < h.n; ++i) {
            uint8 s = h.players[i].seat;
            if (t.seats[s].postToEnter) _violation("5a: flag kept by a seat dealt in");
            if (!h.players[i].posted) continue;
            ++posters;
            SeatView memory v = before.seats[s];
            if (!v.postToEnter || v.established || v.strikes != 0 || v.stack < need) {
                _violation("5a: poster against the rules");
            }
            if (s == h.bbSeat || s == h.sbSeat || s == h.buttonSeat) _violation("5a: poster on a position");
        }
    }

    function evict(uint256 seed) external {
        TableView memory t = _tv();
        for (uint256 k; k < 9; ++k) {
            uint8 seat = uint8((seed % 9 + k) % 9);
            SeatView memory s = t.seats[seat];
            if (s.owner == address(0) || s.status != SeatStatus.SittingOut) continue;
            uint256 due = uint256(s.sitOutSince) + t.params.maxSitOutTime + 1;
            if (block.timestamp < due) vm.warp(due);
            uint256 before = bank.balanceOf(s.owner);
            vm.prank(owners[seed % ACTORS]);
            try core.evict(tid, seat) {
                if (bank.balanceOf(s.owner) < before + s.stack + s.bond) {
                    _violation("inv 12: evicted funds not released to the owner");
                }
            } catch (bytes memory err) {
                _unexpected("evict", err);
            }
            _drain();
            return;
        }
    }

    /// @notice The owner toggles the operator between itself and its session address.
    function setOperator(uint256 seed) external {
        uint8 seat = _occupied(seed);
        if (seat == 255) return;
        SeatView memory s = _tv().seats[seat];
        uint256 a = _actorOf(s.owner);
        if (a == type(uint256).max) return;
        address next = s.operator == s.owner ? sessions[a] : s.owner;
        // The new operator consents (section 4.5); none is needed to return to the owner.
        bytes memory consent = next == s.owner ? bytes("") : _consent(s.owner, a);
        _checkDeadlineUnchanged(true);
        vm.prank(s.owner);
        try core.setOperator(tid, next, consent) {}
        catch (bytes memory err) {
            _unexpected("setOperator", err);
        }
        _checkDeadlineUnchanged(false);
        _drain();
    }

    function revokeGrant(uint256 seed) external {
        if (grantIds.length == 0) return;
        bytes32 gid = grantIds[seed % grantIds.length];
        uint256 a = seed % ACTORS;
        vm.prank(owners[a]);
        try core.revokeGrant(gid) {} catch {}
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 400));
    }

    // ------------------------------------------------------------------ hand actions

    function startHand() external {
        if (_hv().state != HandState.Idle) return;
        _drain();
        TableView memory t = _tv();
        uint256 ready;
        for (uint256 s; s < 9; ++s) {
            SeatView memory v = t.seats[s];
            if (v.status == SeatStatus.Ready && v.stack > 0 && v.bond >= t.params.bond) ++ready;
        }
        try core.startHand(tid) {
            if (ready < 2) _violation("startHand with fewer than two ready seats");
            _checkPosters(t);
            _countAdoption();
        } catch (bytes memory err) {
            if (ready >= 2) _unexpected("startHand", err);
        }
        _drain();
    }

    /// @notice Advances the table by 1 to 24 honest steps: start a hand, a key, a shuffle
    ///         round, a share submission (or a muck), a random legal betting action, or settle.
    function progress(uint256 seed) external {
        uint256 steps = 1 + seed % 24;
        for (uint256 k; k < steps; ++k) {
            uint256 sd = uint256(keccak256(abi.encode(seed, k)));
            if (_hv().state == HandState.Idle) {
                if (!_tryStart()) return;
            } else {
                _step(sd);
            }
        }
    }

    function _tryStart() internal returns (bool) {
        TableView memory t = _tv();
        uint256 ready;
        for (uint256 s; s < 9; ++s) {
            SeatView memory v = t.seats[s];
            if (v.status == SeatStatus.Ready && v.stack > 0 && v.bond >= t.params.bond) ++ready;
        }
        if (ready < 2) return false;
        _drain();
        try core.startHand(tid) {
            uint8 n = _hv().n;
            if (n > maxN) maxN = n;
            _checkPosters(t);
            _countAdoption();
        } catch (bytes memory err) {
            _unexpected("startHand", err);
            return false;
        }
        _drain();
        return true;
    }

    function _step(uint256 seed) internal {
        HandView memory h = _hv();
        HandState s = h.state;
        if (s == HandState.Settle) {
            try core.settle(tid) {}
            catch (bytes memory err) {
                _unexpected("settle", err);
            }
        } else if (s == HandState.Bet) {
            _bet(h, seed);
        } else if (s == HandState.Shuffle) {
            _shuffle(h, seed);
        } else {
            _obligation(h, seed);
        }
        _drain();
    }

    function _obligation(HandView memory h, uint256 seed) internal {
        Obligation[] memory obs = core.obligations(tid);
        uint256 open;
        for (uint256 k; k < obs.length; ++k) {
            if (!obs[k].fulfilled) ++open;
        }
        if (open == 0) return;
        uint256 pick = seed % open;
        Obligation memory ob;
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].fulfilled) continue;
            if (pick == 0) {
                ob = obs[k];
                break;
            }
            --pick;
        }
        address op = _tv().seats[ob.seat].operator;
        if (_designationPending(h, ob, op, seed)) return;
        if (ob.kind == ObligationKind.Reencrypt) {
            _reencryptHoles(h, ob.seat, op, seed);
            return;
        }
        if (ob.kind == ObligationKind.RedealShuffle) {
            _redealRound(h, op, seed);
            return;
        }
        if (ob.kind == ObligationKind.Blind) {
            _blind(h, ob, op, seed);
            return;
        }
        if (ob.kind == ObligationKind.Open) {
            _open(h, ob, op, seed);
            return;
        }
        if (ob.kind == ObligationKind.Recovery) {
            _recover(h, ob);
            return;
        }
        if (ob.kind == ObligationKind.Key) {
            HandKeys memory keys = _keys(h.handId, ob.seat, h.n, _rosterOf(h, ob.seat), h.resilient);
            vm.prank(op);
            try core.submitKey(tid, keys) {}
            catch (bytes memory err) {
                _unexpected("submitKey", err);
            }
            if (_hv().state == HandState.Shuffle) {
                HandView memory after_ = _hv();
                if (after_.deckChain != D0) _violation("inv 9: chain does not start at D0");
            }
            return;
        }
        if (ob.kind == ObligationKind.ShowdownReveal && (seed >> 8) % 4 == 0) {
            uint256 nonFolded;
            for (uint256 i; i < h.n; ++i) {
                if (!h.players[i].folded) ++nonFolded;
            }
            vm.prank(op);
            try core.muck(tid, h.handId) {
                if (nonFolded < 2) _violation("muck by the last non-folded player");
            } catch (bytes memory err) {
                if (nonFolded >= 2) _unexpected("muck", err);
            }
            return;
        }
        ShareBatch[] memory b = _shares(h, ob.seat, ob.cardMask, seed);
        vm.prank(op);
        try core.submitShares(tid, b) {}
        catch (bytes memory err) {
            _unexpected("submitShares", err);
        }
    }

    /// @notice Shares of `seat` for `mask` in hand `h`, split into random batches of at most 16:
    ///         hole cards with the full key, community cards with the key of their class (§6.4,
    ///         §6.6: the hand-key parts in a resilient hand's `DealHole`, the board key on its
    ///         first deck after that, the full key otherwise), never both in one batch.
    function _shares(HandView memory h, uint8 seat, uint64 mask, uint256 seed)
        internal
        view
        returns (ShareBatch[] memory out)
    {
        uint64 holes = mask & uint64((1 << (2 * uint256(h.n))) - 1);
        uint256 size = 1 + (seed >> 16) % 16;
        uint256 w = _q(h, seat);
        if (h.resilient && h.deckGen == 0) {
            w = h.state == HandState.DealHole ? _sk(h.handId, seat) : _bk(h.handId, seat);
        }
        ShareBatch[] memory a = _sharesWith(_q(h, seat), holes, size);
        ShareBatch[] memory b = _sharesWith(w, mask & ~holes, size);
        out = new ShareBatch[](a.length + b.length);
        for (uint256 k; k < a.length; ++k) {
            out[k] = a[k];
        }
        for (uint256 k; k < b.length; ++k) {
            out[a.length + k] = b[k];
        }
    }

    /// @notice Shares `scalar · c1` for the deck indices in `mask`, in batches of `size`.
    function _sharesWith(uint256 scalar, uint64 mask, uint256 size)
        internal
        view
        returns (ShareBatch[] memory out)
    {
        uint256 cnt;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 1) ++cnt;
        }
        uint256 nb = (cnt + size - 1) / size;
        out = new ShareBatch[](nb);
        uint256 k;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 0) continue;
            uint256 b = k / size;
            uint256 j = k % size;
            if (j == 0) {
                uint256 left = cnt - b * size;
                uint256 len = left < size ? left : size;
                out[b].cards = new uint8[](len);
                out[b].d = new Point[](len);
            }
            (Point memory c1,,,,) = core.card(tid, uint8(idx));
            out[b].cards[j] = uint8(idx);
            out[b].d[j] = TestG1.mul(c1, scalar);
            ++k;
        }
    }

    /// @notice deck_0 (protocol section 1).
    function _deck0() internal view returns (Point[104] memory d) {
        for (uint256 k = 1; k <= 52; ++k) {
            d[2 * k - 1] = TestG1.mulG(k);
        }
    }

    /// @notice The input of the next round of a chain at `chain`: deck_0 (round 0), the handler's
    ///         last deck of this hand, or its prepared deck (a hand that adopted prepared rounds).
    function _input(uint8 r, bytes32 chain) internal view returns (Point[104] memory) {
        if (r == 0) return _deck0();
        if (keccak256(lastDeck) == chain) return abi.decode(lastDeck, (Point[104]));
        return abi.decode(prepDeck, (Point[104]));
    }

    /// @notice A shuffle round with the accepting shuffle verifier: every round outputs the
    ///         final deck of `seed`.
    function _shuffle(HandView memory h, uint256 seed) internal {
        uint8 r = h.shuffleRound;
        address op = _tv().seats[h.players[r].seat].operator;
        Point[104] memory input = _input(r, h.deckChain);
        Point[104] memory deck = _deck(h, seed);
        vm.prank(op);
        if (r + 1 < h.n) {
            try core.submitShuffle(tid, input, deck, "") {
                lastDeck = abi.encode(deck);
            } catch (bytes memory err) {
                _unexpected("submitShuffle", err);
            }
            return;
        }
        try core.submitShuffleLast(tid, input, deck, "") {
            lastDeck = abi.encode(deck);
        } catch (bytes memory err) {
            _unexpected("submitShuffleLast", err);
        }
    }

    /// @notice Final deck: a random permutation of the 52 cards at the used indices,
    ///         encrypted under J with small randomness; 1 in 32 decks carries a non-card point
    ///         (protocol fault path).
    function _deck(HandView memory h, uint256 seed) internal view returns (Point[104] memory deck) {
        uint8[52] memory perm;
        for (uint8 i; i < 52; ++i) {
            perm[i] = i + 1;
        }
        for (uint256 i = 51; i > 0; --i) {
            uint256 j = uint256(keccak256(abi.encode(seed, i))) % (i + 1);
            (perm[i], perm[j]) = (perm[j], perm[i]);
        }
        uint256 n = h.n;
        bool fault = (seed >> 32) % 32 == 0;
        for (uint256 idx; idx < 2 * n + 8; ++idx) {
            if (idx == 2 * n || idx == 2 * n + 4 || idx == 2 * n + 6) continue;
            uint256 r = 2 + (uint256(keccak256(abi.encode(seed, "r", idx))) % 4000);
            Point memory m = TestG1.mulG(fault && idx == 2 * n + 1 ? 53 : perm[idx]);
            deck[2 * idx] = TestG1.mulG(r);
            deck[2 * idx + 1] = TestG1.add(m, TestG1.mul(h.J, r));
        }
    }

    // ------------------------------------------------------------------ new deck (section 9)

    /// @notice A holder's hole cards re-encrypted under the new deck's key (section 9.2 step 1;
    ///         folded holders too, accepting verifier).
    function _reencryptHoles(HandView memory h, uint8 seat, address op, uint256 seed) internal {
        (Point[2] memory H1, Point[2] memory H2) = _reencrypt(h, _rosterOf(h, seat), seed);
        ReencProof memory rp;
        vm.prank(op);
        try core.submitReencrypt(tid, H1, H2, rp) {}
        catch (bytes memory err) {
            _unexpected("submitReencrypt", err);
        }
    }

    /// @notice The current round of a new deck (section 9.2 step 2): a shuffle round under the
    ///         holders' key (accepting verifier, `_redealDeck`).
    function _redealRound(HandView memory h, address op, uint256 seed) internal {
        Point[104] memory input = _input(h.redealRound, h.deckChain);
        Point[104] memory deck = _redealDeck(h, seed);
        vm.prank(op);
        try core.submitRedeal(tid, input, deck, "") {
            lastDeck = abi.encode(deck);
        } catch (bytes memory err) {
            _unexpected("submitRedeal", err);
        }
    }

    /// @notice A new deck: its candidates (the first `5 + 2m` cards) are distinct cards in random
    ///         order, encrypted under the holders' key; they repeat holes and board cards at random.
    function _redealDeck(HandView memory h, uint256 seed) internal view returns (Point[104] memory deck) {
        uint8[52] memory perm;
        for (uint8 i; i < 52; ++i) {
            perm[i] = i + 1;
        }
        for (uint256 i = 51; i > 0; --i) {
            uint256 j = uint256(keccak256(abi.encode(seed, "redeal", i))) % (i + 1);
            (perm[i], perm[j]) = (perm[j], perm[i]);
        }
        uint256 m;
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].holder) ++m;
        }
        for (uint256 k; k < 5 + 2 * m; ++k) {
            uint256 r = 2 + (uint256(keccak256(abi.encode(seed, "rr", k))) % 4000);
            deck[2 * k] = TestG1.mulG(r);
            deck[2 * k + 1] = TestG1.add(TestG1.mulG(perm[k]), TestG1.mul(h.J, r));
        }
    }

    /// @notice Roster index `i`'s hole cards under the new key: `(ρ·G, c2 − acc − q·c1 + ρ·J)`.
    function _reencrypt(HandView memory h, uint256 i, uint256 seed)
        internal
        view
        returns (Point[2] memory H1, Point[2] memory H2)
    {
        uint256 sk = _q(h, h.players[i].seat);
        for (uint256 k; k < 2; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            (Point memory c1, Point memory c2, Point memory acc,,) = core.card(tid, uint8(i + k * h.n));
            uint256 rho = 2 + (uint256(keccak256(abi.encode(seed, "rho", k))) % 4000);
            H1[k] = TestG1.mulG(rho);
            H2[k] = TestG1.add(TestG1.sub(TestG1.sub(c2, acc), TestG1.mul(c1, sk)), TestG1.mul(h.J, rho));
        }
    }

    /// @notice The candidates of a pass the seat submits now: all it owes, or (sometimes) the first.
    function _subset(uint64 mask, uint256 seed) internal pure returns (uint8[] memory out) {
        uint256 cnt;
        for (uint256 k; k < 64; ++k) {
            if (mask >> k & 1 == 1) ++cnt;
        }
        if (cnt > 1 && (seed >> 24) % 3 == 0) cnt = 1;
        out = new uint8[](cnt);
        uint256 j;
        for (uint256 k; j < cnt; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            if (mask >> k & 1 == 1) out[j++] = uint8(k);
        }
    }

    /// @notice The targets of the exclusion (section 9.3): the holders' re-encrypted hole cards,
    ///         then `(O, M_b)` for the board cards.
    function _targetPoints(HandView memory h, RedealView memory v)
        internal
        view
        returns (Point[] memory T1, Point[] memory T2)
    {
        uint256 nt = v.targets;
        T1 = new Point[](nt);
        T2 = new Point[](nt);
        uint256 x = v.holeH1.length;
        for (uint256 j; j < x; ++j) {
            T1[j] = v.holeH1[j];
            T2[j] = v.holeH2[j];
        }
        for (uint256 pos; pos < 5; ++pos) {
            if (h.board[pos] == 0) continue;
            T1[x] = TestG1.O();
            T2[x++] = TestG1.mulG(h.board[pos]);
        }
    }

    /// @notice Honest blinds `a·Δ` of the seat for some of the candidates it owes (section 9.3).
    function _blind(HandView memory h, Obligation memory ob, address op, uint256 seed) internal {
        RedealView memory v = core.redealView(tid);
        uint8[] memory cand = _subset(ob.cardMask, seed);
        uint256 nt = v.targets;
        (Point[] memory T1, Point[] memory T2) = _targetPoints(h, v);
        Point[] memory b1 = new Point[](cand.length * nt);
        Point[] memory b2 = new Point[](cand.length * nt);
        for (uint256 j; j < cand.length; ++j) {
            for (uint256 x; x < nt; ++x) {
                uint256 a = 1 + uint256(keccak256(abi.encode(seed, ob.seat, cand[j], x))) % 4000;
                b1[j * nt + x] = TestG1.mul(TestG1.sub(v.candC1[cand[j]], T1[x]), a);
                b2[j * nt + x] = TestG1.mul(TestG1.sub(v.candC2[cand[j]], T2[x]), a);
            }
        }
        BlindProof memory bp;
        vm.prank(op);
        try core.submitBlinds(tid, cand, b1, b2, bp) {}
        catch (bytes memory err) {
            _unexpected("submitBlinds", err);
        }
    }

    /// @notice Honest openings `q·S1` of the seat for some of the candidates it owes (section 9.3).
    function _open(HandView memory h, Obligation memory ob, address op, uint256 seed) internal {
        RedealView memory v = core.redealView(tid);
        uint8[] memory cand = _subset(ob.cardMask, seed);
        uint256 nt = v.targets;
        uint256 sk = _q(h, ob.seat);
        Point[] memory e = new Point[](cand.length * nt);
        for (uint256 j; j < cand.length; ++j) {
            for (uint256 x; x < nt; ++x) {
                e[j * nt + x] = TestG1.mul(v.pairS1[(cand[j] - v.passStart) * nt + x], sk);
            }
        }
        DleqProof memory dp;
        vm.prank(op);
        try core.submitOpenings(tid, cand, e, dp) {}
        catch (bytes memory err) {
            _unexpected("submitOpenings", err);
        }
    }

    // ------------------------------------------------------------------ designation (section 6.11)

    /// @notice In the block that opened the phase a contender's share is rejected
    ///         (`DesignationPending`): sometimes tried, then the chain moves to the next block (the
    ///         step ends there). Later the drawn contender is checked (inv. 16).
    function _designationPending(HandView memory h, Obligation memory ob, address op, uint256 seed)
        internal
        returns (bool)
    {
        if (!h.designating) return false;
        if (block.number > h.phaseBlock) {
            _checkDesignated(h);
            return false;
        }
        if (h.players[_rosterOf(h, ob.seat)].folded) return false; // releases are accepted
        if ((seed >> 40) % 2 == 0 && ob.kind != ObligationKind.Recovery) {
            ShareBatch[] memory b = _shares(h, ob.seat, ob.cardMask, seed);
            vm.prank(op);
            try core.submitShares(tid, b) {
                _violation("6.11: a contender's share accepted in the block of the draw");
            } catch (bytes memory err) {
                if (bytes4(err) != ITrustPoker.DesignationPending.selector) {
                    _unexpected("submitShares in b", err);
                }
            }
        }
        vm.roll(block.number + 1);
        return true;
    }

    /// @dev The last tier of phase B: the designated contender alone (section 6.11).
    uint8 internal constant TIER_LAST = 6;

    /// @notice Inv. 16: the designated contender is the one drawn from block `b`'s hash and the
    ///         hand's data among the candidates (at a table with dynamic penalties the contenders
    ///         with the highest cover); no tier but the last holds an obligation of it, the last
    ///         only its own; folded seats owe only in phase A; with dynamic penalties the tiers
    ///         before the last hold one cover each.
    function _checkDesignated(HandView memory h) internal {
        uint256 draw = uint256(
            keccak256(abi.encode(blockhash(h.phaseBlock), tid, h.handId, h.deckGen, h.state, h.street))
        );
        (uint8 drawn, uint256 c) = _drawAmong(h, draw, type(uint8).max);
        if (c < 3) _violation("inv 16: a designation with fewer than three contenders");
        // A designation that stays when a recovery starts (section 6.11) was drawn among the
        // candidates of its block, the recovered seat included if it was one then (with what it held
        // before its penalty and frozen amount).
        bool kept = h.recoveredSeat != type(uint8).max && recoveryBlock[h.handId] > h.phaseBlock;
        if (kept && h.designatedSeat != drawn) (drawn,) = _drawAmong(h, draw, h.recoveredSeat);
        if (h.designatedSeat != drawn) {
            _violation("inv 16: the designated contender was not drawn");
        }
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].fulfilled) continue;
            bool own = obs[k].seat == h.designatedSeat;
            if (h.tier != TIER_LAST && own) {
                _violation("inv 16: the designated contender owes before the last tier");
            }
            if (h.tier == TIER_LAST && !own) _violation("inv 16: the last tier holds another obligation");
            bool folded = h.players[_rosterOf(h, obs[k].seat)].folded;
            if (folded != (h.tier == 0)) {
                _violation("inv 16: a folded seat owes in phase B, or a contender in A");
            }
            uint256 held = uint256(_tv().seats[obs[k].seat].bond) + _tv().seats[obs[k].seat].stack;
            uint256 cv = h.liability == 0 ? 0 : 4 * held / h.liability;
            if (!folded && !own && h.liability != 0 && h.tier != 1 + (cv > 4 ? 4 : cv)) {
                _violation("inv 16: a contender outside the tier of its cover");
            }
        }
        ++designationChecks;
    }

    /// @notice The draw `draw` among the candidates of `h`: its non-folded seats and `also`, at a
    ///         table with dynamic penalties those of them with the highest cover (roster order).
    function _drawAmong(HandView memory h, uint256 draw, uint8 also)
        internal
        view
        returns (uint8, uint256 c)
    {
        uint8[9] memory seats;
        uint8[9] memory covers;
        uint8 best;
        uint256 l = h.liability;
        TableView memory t = _tv();
        for (uint256 i; i < h.n; ++i) {
            uint8 seat = h.players[i].seat;
            if (h.players[i].folded && seat != also) continue;
            uint256 held = uint256(t.seats[seat].bond) + t.seats[seat].stack;
            if (seat == also) held += h.players[i].frozen + paidIn[h.handId][seat];
            uint8 cv;
            if (l != 0) cv = 4 * held / l >= 4 ? 4 : uint8(4 * held / l);
            if (cv > best) best = cv;
            (seats[c], covers[c]) = (seat, cv);
            ++c;
        }
        uint8[9] memory cand;
        uint256 m;
        for (uint256 k; k < c; ++k) {
            if (covers[k] == best) cand[m++] = seats[k];
        }
        return (m == 0 ? type(uint8).max : cand[draw % m], c);
    }

    /// @notice A random legal action of the player to act (sections 7.2, 7.3).
    function _bet(HandView memory h, uint256 seed) internal {
        uint8 i = h.toAct;
        uint8 seat = h.players[i].seat;
        SeatView memory sv = _tv().seats[seat];
        uint128 street = h.players[i].streetAmount;
        uint128 cur = h.currentBet;
        uint256 choice = seed % 8;
        Action a;
        uint128 to;
        bool canRaise = h.players[i].raiseOpen && sv.stack > cur - street;
        if (choice == 0) {
            a = Action.Fold;
        } else if (choice <= 3 || !canRaise) {
            a = street == cur ? Action.Check : Action.Call;
        } else {
            a = Action.RaiseTo;
            uint128 max = street + sv.stack;
            uint128 min = cur + h.raiseIncrement;
            if (min >= max) {
                to = max; // all-in (possibly a short raise)
            } else {
                to = uint128(bound(seed >> 8, min, choice == 7 ? max : (min + max) / 2));
            }
        }
        // A fold releases every unrevealed community card (section 6.5).
        ShareBatch[] memory release =
            a == Action.Fold ? _shares(h, seat, _unrevealed(h), seed) : new ShareBatch[](0);
        _tryAct(sv.operator, h, a, to, release);
        _checkRound();
    }

    /// @notice `act` in the turn of `h` (section 7.2); every revert is unexpected.
    function _tryAct(address op, HandView memory h, Action a, uint128 to, ShareBatch[] memory release)
        internal
    {
        vm.prank(op);
        try core.act(tid, h.handId, h.street, h.currentBet, a, to, release) {}
        catch (bytes memory err) {
            _unexpected("act", err);
        }
    }

    /// @notice Deck indices of the unrevealed community cards (section 6.3).
    function _unrevealed(HandView memory h) internal pure returns (uint64 mask) {
        uint256 n = h.n;
        uint256[5] memory idx = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
        for (uint256 k; k < 5; ++k) {
            if (h.board[k] == 0) mask |= uint64(1 << idx[k]);
        }
    }

    /// @notice `OperatorConsent(tid, owner, sessions[a])` signed by the session key (section 4.5).
    function _consent(address owner, uint256 a) internal view returns (bytes memory) {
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
                tid,
                owner,
                sessions[a]
            )
        );
        (uint8 v, bytes32 r, bytes32 sg) =
            vm.sign(sessionKeys[a], keccak256(abi.encodePacked(hex"1901", domain, structHash)));
        return abi.encodePacked(r, sg, v);
    }

    /// @notice Section 7.4 by its definition: while betting continues, the player to act is active
    ///         and has not acted or not matched `currentBet`; when the round moves on to a reveal or
    ///         the showdown, every active player has acted and matched `currentBet`.
    function _checkRound() internal {
        HandView memory h = _hv();
        if (h.state == HandState.Bet) {
            Player memory p = _player(h, h.toAct);
            if (p.folded || p.allIn || (p.acted && p.street >= h.currentBet)) {
                _violation("7.4: the player to act has nothing to do");
            }
        } else if (h.state == HandState.Reveal || h.state == HandState.Showdown) {
            for (uint256 i; i < h.n; ++i) {
                Player memory p = _player(h, i);
                if (p.folded || p.allIn) continue;
                if (!p.acted || p.street != h.currentBet) {
                    _violation("7.4: round ended before everyone acted");
                }
            }
        }
    }

    struct Player {
        bool folded;
        bool allIn;
        bool acted;
        uint128 street;
    }

    function _player(HandView memory h, uint256 i) internal pure returns (Player memory) {
        return Player(h.players[i].folded, h.players[i].allIn, h.players[i].acted, h.players[i].streetAmount);
    }

    /// @notice Prepares the next hand (protocol section 6.10) in 1 to 12 steps: a key, or the next
    ///         shuffle round, of a participant of the current hand. Outside the window the call must revert.
    ///         Inv. 15: the current hand's state, deadline, chain and obligations are unchanged.
    ///         `startHand` then adopts or discards the preparation (inv. 8 and 9 checked on the
    ///         state as always).
    function prepare(uint256 seed) external {
        uint256 steps = 1 + seed % 12;
        for (uint256 k; k < steps; ++k) {
            _prepare(uint256(keccak256(abi.encode(seed, k))));
        }
    }

    function _prepare(uint256 seed) internal {
        HandView memory h = _hv();
        if (h.handId == 0) return;
        uint64 next = h.handId + 1;
        uint256 n = h.n;
        HandState s = h.state;
        bool window = s != HandState.KeyGen && s != HandState.Shuffle && s != HandState.DealHole;
        NextHandView memory v = core.nextHand(tid);
        bytes32 before = _handPrint(h);
        bool keys = v.handId != next || !v.fingerprintMatches || v.keyMask != uint16((1 << n) - 1);
        if (!window || keys) {
            uint256 i = (seed >> 8) % n;
            if (window && v.handId == next && v.fingerprintMatches) {
                while (v.keyMask & (1 << i) != 0) i = (i + 1) % n;
            }
            if (!_prepKey(h, i, window)) return;
        } else if (!v.ready) {
            _prepRound(h, v, seed);
        }
        if (_handPrint(_hv()) != before) _violation("inv 15: a preparation call changed the current hand");
        _drain();
    }

    /// @notice The prepared keys of roster index `i` for hand `h.handId + 1`; false if its seat is
    ///         empty now.
    function _prepKey(HandView memory h, uint256 i, bool window) internal returns (bool) {
        uint8 seat = h.players[i].seat;
        SeatView memory sv = _tv().seats[seat];
        if (sv.owner == address(0)) return false;
        uint64 next = h.handId + 1;
        bytes32 f = _fingerprint(h);
        HandKeys memory keys = _keys(next, seat, h.n, i, _tv().params.mode == TableMode.Resilient && h.n >= 3);
        vm.prank(sv.operator);
        try core.submitNextKey(tid, next, f, keys) {
            if (!window) _violation("6.10: a preparation call outside the window");
        } catch (bytes memory err) {
            if (window) _unexpected("submitNextKey", err);
        }
        return true;
    }

    /// @notice The next prepared shuffle round of the preparation `v` of hand `h.handId + 1`.
    function _prepRound(HandView memory h, NextHandView memory v, uint256 seed) internal {
        uint8 r = v.round;
        address op = _tv().seats[v.roster[r]].operator;
        Point[104] memory input = r == 0 ? _deck0() : abi.decode(prepDeck, (Point[104]));
        h.J = v.J;
        h.n = v.n;
        Point[104] memory deck = _deck(h, seed);
        vm.prank(op);
        if (r + 1 < v.n) {
            try core.submitNextShuffle(tid, v.handId, input, deck, "") {
                prepDeck = abi.encode(deck);
            } catch (bytes memory err) {
                _unexpected("submitNextShuffle", err);
            }
            return;
        }
        try core.submitNextShuffleLast(tid, v.handId, input, deck, "") {
            prepDeck = abi.encode(deck);
        } catch (bytes memory err) {
            _unexpected("submitNextShuffleLast", err);
        }
    }

    function _countAdoption() internal {
        HandView memory h = _hv();
        if (h.state != HandState.KeyGen) {
            ++adoptions;
            return;
        }
        Obligation[] memory obs = core.obligations(tid);
        uint256 open;
        for (uint256 k; k < obs.length; ++k) {
            if (!obs[k].fulfilled) ++open;
        }
        if (open < h.n) ++adoptions;
    }

    /// @notice Fingerprint (§6.10) of `h`'s roster as seated now, as the core computes it.
    function _fingerprint(HandView memory h) internal view returns (bytes32 f) {
        TableView memory t = _tv();
        for (uint256 i; i < h.n; ++i) {
            uint8 s = h.players[i].seat;
            f = keccak256(abi.encode(f, s, t.seats[s].owner, t.seats[s].encPk));
        }
    }

    /// @notice What a preparation call must never change: the current hand's state, deadline,
    ///         turn, keys, chain and open obligations.
    function _handPrint(HandView memory h) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                h.handId,
                h.state,
                h.street,
                h.deadline,
                h.toAct,
                h.shuffleRound,
                h.J,
                h.deckChain,
                h.pot,
                core.obligations(tid)
            )
        );
    }

    /// @notice Lets the deadline pass and calls `timeout()` (skipped obligations).
    function timeoutNow(uint256 seed) external {
        HandView memory h = _hv();
        if (h.state == HandState.Idle || h.state == HandState.Settle) return;
        // Sometimes obligations are fulfilled first, so timeouts hit partial states: one of them,
        // or all but one (a single offender).
        bool shares = h.state != HandState.Bet && h.state != HandState.Shuffle;
        if (shares && seed % 3 == 0) _obligation(h, seed);
        if (shares && seed % 3 == 1) _allButOne(seed);
        _expire();
    }

    /// @notice The deadline passes, in a later block (section 6.11 draws from the block that
    ///         opened the phase), and `timeout()` is called.
    function _expire() internal {
        HandView memory h = _hv();
        if (h.state == HandState.Idle || h.state == HandState.Settle) return;
        vm.warp(uint256(h.deadline) + 1);
        vm.roll(block.number + 1);
        try core.timeout(tid) {}
        catch (bytes memory err) {
            _unexpected("timeout", err);
        }
        _drain();
    }

    function _shareState(HandState s) internal pure returns (bool) {
        return s == HandState.DealHole || s == HandState.Reveal || s == HandState.Runout
            || s == HandState.Showdown || s == HandState.Redeal;
    }

    /// @notice Drives a hand to a single missing obligation and times it out; mostly at the
    ///         community cards or in a new deck, so the offender folds and the others go on with a
    ///         new deck (sections 8.6, 9; plain random runs rarely get there). Honest progress
    ///         first moves the hand to such a state; then every open obligation but one is
    ///         fulfilled; after the timeout the others go on honestly.
    function failOne(uint256 seed) external {
        bool community = seed % 4 != 0;
        for (uint256 guard; guard < 96; ++guard) {
            HandView memory h = _hv();
            if (h.state == HandState.Idle) {
                if (!_tryStart()) return;
                continue;
            }
            HandState s = h.state;
            if (s == HandState.Reveal || s == HandState.Runout || s == HandState.Redeal) break;
            if (!community && _shareState(s)) break;
            if (s == HandState.Settle) return;
            _step(uint256(keccak256(abi.encode(seed, guard))));
        }
        HandState st = _hv().state;
        if (!_shareState(st)) return;
        _allButOne(seed);
        if (_hv().state != st) return;
        _expire();
        // The others go on honestly (a new deck takes a round and two steps per holder).
        for (uint256 k; k < 96; ++k) {
            if (_hv().state == HandState.Idle) break;
            _step(uint256(keccak256(abi.encode(seed, "after", k))));
        }
    }

    /// @notice Fulfils every open obligation of the current state except one (chosen by `seed`).
    function _allButOne(uint256 seed) internal {
        for (uint256 guard; guard < 60; ++guard) {
            HandView memory h = _hv();
            HandState s = h.state;
            if (!_shareState(s)) return;
            Obligation[] memory obs = core.obligations(tid);
            uint256 open;
            for (uint256 k; k < obs.length; ++k) {
                if (!obs[k].fulfilled) ++open;
            }
            if (open <= 1) return;
            // Keep the open obligation number `seed % open`; fulfil the first other one (the bit
            // at 8 keeps `_obligation` from mucking).
            uint256 skip = seed % open;
            _obligation(h, (skip == 0 ? 1 : 0) | (1 << 8));
            _drain();
            if (_hv().state != s) return;
        }
    }

    /// @notice Invalid share submissions must revert (inv. 7, S10): own hole card outside
    ///         `Showdown`/`Runout`, a card beyond the obligation, a partial set.
    function badShares(uint256 seed) external {
        HandView memory h = _hv();
        HandState s = h.state;
        if (
            s != HandState.DealHole && s != HandState.Reveal && s != HandState.Runout
                && s != HandState.Showdown
        ) {
            return;
        }
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            Obligation memory ob = obs[k];
            if (ob.fulfilled || ob.cardMask == 0 || ob.kind == ObligationKind.Recovery) continue;
            uint256 i;
            while (h.players[i].seat != ob.seat) ++i;
            uint64 own = uint64((1 << i) | (1 << (i + h.n)));
            uint64 bad;
            if (seed % 3 == 0 && ob.cardMask & own == 0) bad = ob.cardMask | (own & uint64(1 << i));
            else if (seed % 3 == 1) bad = ob.cardMask | uint64(1 << (2 * h.n)); // burn card
            else bad = ob.cardMask & (ob.cardMask - 1); // drop one card
            if (bad == 0 || bad == ob.cardMask) return;
            ShareBatch[] memory b = _sharesAny(h.handId, ob.seat, bad);
            vm.prank(_tv().seats[ob.seat].operator);
            try core.submitShares(tid, b) {
                _violation("inv 7 / S10: share outside the obligation accepted");
            } catch {}
            return;
        }
    }

    /// @notice Like `_shares` but also for cards whose ciphertext is not stored.
    function _sharesAny(uint64 handId, uint8 seat, uint64 mask)
        internal
        view
        returns (ShareBatch[] memory out)
    {
        uint256 cnt;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 1) ++cnt;
        }
        out = new ShareBatch[]((cnt + 15) / 16);
        uint256 k;
        for (uint256 idx; idx < 64; ++idx) {
            if (mask >> idx & 1 == 0) continue;
            uint256 b = k / 16;
            if (k % 16 == 0) {
                uint256 len = cnt - b * 16 < 16 ? cnt - b * 16 : 16;
                out[b].cards = new uint8[](len);
                out[b].d = new Point[](len);
            }
            out[b].cards[k % 16] = uint8(idx);
            out[b].d[k % 16] = TestG1.mulG(_sk(handId, seat) + idx);
            ++k;
        }
    }

    // ------------------------------------------------------------------ ghost checks

    /// @notice Count of `HandEnded` outcomes (Settled, SplitSettled, CancelledPreDeal, ProtocolFault,
    ///         Voided).
    uint256[5] public outcomes;
    uint256 public showdowns;
    uint8 public maxN; // largest hand of the run
    /// @notice Players dealt in by posting to enter (section 5 rule 5a).
    uint256 public posters;
    /// @notice Hands that started from an adopted preparation (section 6.10).
    uint256 public adoptions;
    /// @notice New decks started (section 9), passes of their exclusion, designations checked.
    uint256 public redealsStarted;
    /// @notice Recoveries started (section 8.11) and recovery submissions accepted.
    uint256 public recoveriesStarted;
    uint256 public recoverySubmissions;
    /// @notice The block in which a hand's recovery started.
    mapping(uint64 handId => uint256) internal recoveryBlock;
    /// @notice Penalties a seat paid in a hand (its cover before them, section 6.11).
    mapping(uint64 handId => mapping(uint8 seat => uint256)) internal paidIn;
    /// @notice Amounts frozen (section 8.12), and of them burned; checks of inv. 23.
    uint256 public freezes;
    uint256 public frozenBurns;
    uint256 public passesTested;
    uint256 public designationChecks;
    /// @notice Hands that ended with a penalty pool (section 10.4); of them returned to the payers
    ///         (nobody clean).
    uint256 public penaltyShares;
    uint256 public penaltyReturns;

    uint64 internal deadlineBefore;
    HandState internal stateBefore;

    /// @notice Inv. 3: seat management never moves the deadline or the state.
    function _checkDeadlineUnchanged(bool before) internal {
        HandView memory h = _hv();
        if (before) {
            deadlineBefore = h.deadline;
            stateBefore = h.state;
        } else if (h.deadline != deadlineBefore || h.state != stateBefore) {
            _violation("inv 3: seat management moved the deadline");
        }
    }

    /// @notice Inv. 18: a penalty pool goes to exactly the participants not penalized in the hand.
    function _checkShare(Vm.Log memory lg) private {
        HandView memory h = _hv();
        if (uint64(uint256(lg.topics[2])) != h.handId) return;
        (uint128 amount, uint8[] memory seats) = abi.decode(lg.data, (uint128, uint8[]));
        ++penaltyShares;
        uint256 clean;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].penalized) ++clean;
        }
        if (amount == 0 || seats.length == 0 || seats.length != clean) {
            _violation("inv 18: recipients are not the clean participants");
        }
        for (uint256 w; w < seats.length; ++w) {
            bool ok;
            for (uint256 i; i < h.n; ++i) {
                if (h.players[i].seat == seats[w] && !h.players[i].penalized) ok = true;
            }
            if (!ok) _violation("inv 18: a penalized or non-roster seat received a penalty share");
        }
    }

    /// @notice Inv. 18: a pool goes back to its payers only when every participant was penalized
    ///         in the hand, and each gets what it paid (section 10.4).
    function _checkReturn(Vm.Log memory lg) private {
        HandView memory h = _hv();
        uint64 handId = uint64(uint256(lg.topics[2]));
        if (handId != h.handId) return;
        (uint128 amount, uint8[] memory seats) = abi.decode(lg.data, (uint128, uint8[]));
        ++penaltyShares;
        ++penaltyReturns;
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].penalized) _violation("inv 18: a pool returned while a participant was clean");
        }
        uint256 paid;
        for (uint256 w; w < seats.length; ++w) {
            paid += paidIn[handId][seats[w]];
        }
        if (amount == 0 || seats.length != h.n || paid != amount) {
            _violation("inv 18: the returned pool is not what its payers paid");
        }
    }

    /// @notice Inv. 23: an amount is frozen only at a table with dynamic penalties, from a seat that
    ///         failed in the hand, at most `L − P_mid`.
    function _checkFrozen(Vm.Log memory lg) private {
        ++freezes;
        TableView memory t = _tv();
        if (t.params.dynamicPenalty == 0) _violation("inv 23: frozen at a table without dynamic penalties");
        HandView memory h = _hv();
        if (uint64(uint256(lg.topics[2])) != h.handId || h.state == HandState.Idle) return;
        (uint128 fromBond, uint128 fromStack,) = abi.decode(lg.data, (uint128, uint128, uint32));
        if (uint256(fromBond) + fromStack > uint256(h.liability) - t.params.penalties.mid) {
            _violation("inv 23: frozen more than L - P_mid");
        }
        HandPlayerView memory p = h.players[_rosterOf(h, uint8(uint256(lg.topics[3])))];
        if (!p.penalized || !p.folded) _violation("inv 23: frozen from a seat that did not fail");
    }

    /// @notice The roster bits whose shares reveal deck index `idx` (inv. 6): every participant for
    ///         hole cards and the first deck, the holders for a new deck's community cards.
    function _holdersOf(HandView memory h, uint8 idx) internal pure returns (uint16 mask) {
        if (idx < 2 * h.n || h.deckGen == 0) return uint16((1 << h.n) - 1);
        for (uint256 i; i < h.n; ++i) {
            if (h.players[i].holder) mask |= uint16(1 << i);
        }
    }

    /// @notice Inv. 10: the board holds distinct cards, and after a new deck none of them is a hole
    ///         card of one of its holders (decrypted with the first deck's keys, all known here).
    function _checkBoard(HandView memory h) internal {
        for (uint256 a; a < 5; ++a) {
            for (uint256 b = a + 1; b < 5; ++b) {
                if (h.board[a] != 0 && h.board[a] == h.board[b]) {
                    _violation("inv 10: a card twice on the board");
                }
            }
        }
        if (h.deckGen == 0) return;
        uint256 s;
        for (uint256 i; i < h.n; ++i) {
            s += _q(h, h.players[i].seat);
        }
        for (uint256 i; i < h.n; ++i) {
            if (!h.players[i].holder) continue;
            for (uint256 k; k < 2; ++k) {
                // forge-lint: disable-next-line(unsafe-typecast)
                (Point memory c1, Point memory c2,,,) = core.card(tid, uint8(i + k * h.n));
                Point memory m = TestG1.sub(c2, TestG1.mul(c1, s));
                for (uint256 pos; pos < 5; ++pos) {
                    if (h.board[pos] != 0 && TestG1.eq(m, TestG1.mulG(h.board[pos]))) {
                        _violation("inv 10: a new deck's card equals a holder's hole card");
                    }
                }
            }
        }
    }

    /// @notice Inv. 4, 5, 6, 10 on the logs of the last call.
    function _drain() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            Vm.Log memory lg = logs[k];
            if (lg.emitter != address(core)) continue;
            bytes32 sig = lg.topics[0];
            if (sig == ITrustPoker.OffenderPenalized.selector) {
                (uint128 penalty,,) = abi.decode(lg.data, (uint128, uint8, bool));
                paidIn[uint64(uint256(lg.topics[2]))][uint8(uint256(lg.topics[3]))] += penalty;
                SeatView memory s = _tv().seats[uint8(uint256(lg.topics[3]))];
                if (penalty < _tv().params.penalties.pre && (s.bond != 0 || s.stack != 0)) {
                    _violation("inv 4: offender paid less than P_pre but kept chips");
                }
            } else if (sig == ITrustPoker.PotAwarded.selector) {
                HandView memory h = _hv();
                if (uint64(uint256(lg.topics[2])) != h.handId) continue;
                (,, uint8[] memory winners) = abi.decode(lg.data, (uint8, uint128, uint8[]));
                for (uint256 w; w < winners.length; ++w) {
                    bool ok;
                    for (uint256 i; i < h.n; ++i) {
                        HandPlayerView memory p = h.players[i];
                        if (p.seat == winners[w] && !p.folded) ok = true;
                    }
                    if (!ok) _violation("inv 5: a folded, forfeited or busted seat won chips");
                }
            } else if (sig == ITrustPoker.PenaltiesShared.selector) {
                _checkShare(lg);
            } else if (sig == ITrustPoker.PenaltiesReturned.selector) {
                _checkReturn(lg);
            } else if (sig == ITrustPoker.RedealStarted.selector) {
                ++redealsStarted;
            } else if (sig == ITrustPoker.RecoveryStarted.selector) {
                ++recoveriesStarted;
                recoveryBlock[uint64(uint256(lg.topics[2]))] = block.number;
            } else if (sig == ITrustPoker.RecoverySharesSubmitted.selector) {
                ++recoverySubmissions;
            } else if (sig == ITrustPoker.Frozen.selector) {
                _checkFrozen(lg);
            } else if (sig == ITrustPoker.FrozenSettled.selector) {
                (, bool burned) = abi.decode(lg.data, (uint128, bool));
                if (burned) ++frozenBurns;
            } else if (sig == ITrustPoker.PassTested.selector) {
                ++passesTested;
            } else if (sig == ITrustPoker.HandEnded.selector) {
                uint8 o = abi.decode(lg.data, (uint8));
                ++outcomes[o];
            } else if (sig == ITrustPoker.StateChanged.selector) {
                (uint8 st,,) = abi.decode(lg.data, (uint8, uint8, uint64));
                if (st == uint8(HandState.Showdown) || st == uint8(HandState.Runout)) ++showdowns;
            } else if (sig == ITrustPoker.CardRevealed.selector) {
                HandView memory h = _hv();
                if (uint64(uint256(lg.topics[2])) != h.handId) continue;
                (uint8 idx,) = abi.decode(lg.data, (uint8, uint8));
                (,,, uint16 mask,) = core.card(tid, idx);
                if (mask != _holdersOf(h, idx)) {
                    _violation("inv 6: card revealed without every holder's share");
                }
                if (h.state != HandState.Idle && idx >= 2 * h.n) _checkBoard(h);
            }
        }
    }
}
