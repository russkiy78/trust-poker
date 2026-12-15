// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {SigmaProver} from "../utils/SigmaProver.sol";
import {TestG1} from "../utils/TestG1.sol";
import {
    Point,
    HandState,
    Street,
    Action,
    ShareBatch,
    HandView,
    TableParams,
    Obligation,
    ObligationKind,
    TableMode,
    ReencProof,
    BlindProof,
    DleqProof,
    KeyEscrow
} from "../../src/interfaces/ITrustPokerTypes.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {Lagrange} from "../../src/core/Lagrange.sol";

/// @notice Gas per entry point and per hand for n = 3, 6, 9 players. Runs in the `gas` profile
///         (isolated transactions):
///         `FOUNDRY_PROFILE=gas forge test` -> snapshots/MultiWayGas.json.
///
///         Every verifier is real and every proof is real, so the numbers are full transaction
///         costs. Each case records the maximum over the transactions of one kind (first hand at a
///         fresh table, and a later hand) and the total of one hand. Every transaction must stay
///         below 10M gas.
contract MultiWayGasTest is TableHarness {
    uint256 internal constant LIMIT = 10_000_000;
    string internal constant G = "MultiWayGas";

    string internal tag;
    mapping(bytes32 => uint256) internal maxGas;
    string[] internal names;
    uint256 internal handTotal;
    uint256 internal handTxs;
    uint256 internal worst;

    /// @dev Records the last call under `name` (maximum per hand phase) and checks the limit.
    ///      `name` must not be computed with an external call (it would become the last call).
    function _rec(string memory name) internal {
        _recGas(name, vm.lastCallGas().gasTotalUsed);
    }

    function _recGas(string memory name, uint256 used) internal {
        assertLt(used, LIMIT, string.concat(tag, name, ": transaction above 10M gas"));
        if (used > worst) worst = used;
        handTotal += used;
        ++handTxs;
        string memory key = string.concat(tag, name);
        bytes32 k = keccak256(bytes(key));
        if (maxGas[k] == 0) names.push(key);
        if (used > maxGas[k]) maxGas[k] = used;
    }

    function _flush() internal {
        for (uint256 i; i < names.length; ++i) {
            vm.snapshotValue(G, names[i], maxGas[keccak256(bytes(names[i]))]);
        }
    }

    bool internal failAtFlop;
    /// @dev Dynamic penalties of the tables created (protocol §4.1); 0 = none.
    uint8 internal alpha;
    /// @dev The seat a recovery started for, and what it had frozen (§8.12).
    uint8 internal recoveredSeat = type(uint8).max;
    uint128 internal frozenAmount;

    function _table(uint256 n) internal {
        TableParams memory p = _params();
        p.maxSeats = 9;
        p.dynamicPenalty = alpha;
        _createTable(p);
        for (uint256 i; i < n; ++i) {
            _join(_player(string.concat("p", vm.toString(i))), uint8(i), 1000);
        }
    }

    function _dealN(uint256 n) internal pure returns (Deal memory d) {
        string[9] memory h = ["AsKd", "QhQc", "5c6c", "8d8h", "Th9s", "4d4c", "JhJd", "2s3s", "6h7h"];
        d.holes = new string[](n);
        for (uint256 i; i < n; ++i) {
            d.holes[i] = h[i];
        }
        d.board = "2c7d9hJs3h";
    }

    /// @dev Every share obligation of the current state, through both phases (with three or
    ///      more contenders the designated one comes last, section 6.11).
    function _sharesAll(string memory name) internal {
        uint256 key = _stateKey();
        for (uint256 phase; phase < 2; ++phase) {
            if (_phaseShares(name) == 0 || _stateKey() != key) return;
        }
    }

    /// @dev The open share obligations of the current phase; returns how many were submitted.
    function _phaseShares(string memory name) internal returns (uint256 sent) {
        _passDesignationBlock();
        Obligation[] memory obs = core.obligations(tid);
        for (uint256 k; k < obs.length; ++k) {
            if (obs[k].fulfilled || obs[k].cardMask == 0) continue;
            ShareBatch[] memory b = _batches(obs[k].seat, obs[k].cardMask);
            vm.prank(seated[tid][obs[k].seat].op);
            core.submitShares(tid, b);
            _rec(name);
            ++sent;
        }
    }

    function _actGas(Action a, string memory name) internal {
        uint8 seat = _toActSeat();
        _actAs(seated[tid][seat].op, a, 0, new ShareBatch[](0));
        _rec(name);
    }

    /// @dev One hand to showdown: everyone limps, the big blind checks, all check down, all reveal.
    ///      With `prepareNext`, the keys and the shuffle of the next hand are prepared in the first
    ///      betting round; a hand whose preparation is adopted starts in `DealHole`.
    function _hand(uint256 n) internal {
        handTotal = 0;
        handTxs = 0;
        core.startHand(tid);
        uint256 used = vm.lastCallGas().gasTotalUsed; // before any view call
        _syncAdopted();
        if (_state() != HandState.KeyGen) {
            _recGas("startHand (adopts the prepared deck)", used);
        } else {
            _recGas("startHand", used);
            _keysAndShuffle(n);
        }
        _sharesAll(string.concat("submitShares DealHole (", vm.toString(2 * (n - 1)), " cards)"));
        bool prepared;
        while (_state() == HandState.Bet) {
            if (prepareNext && !prepared) {
                _prepareNext(n);
                prepared = true;
            }
            HandView memory h = _hv();
            bool check = h.players[h.toAct].streetAmount == h.currentBet;
            _actGas(check ? Action.Check : Action.Call, check ? "act check" : "act call");
            if (_state() == HandState.Reveal && failAtFlop && _hv().street == Street.Flop) {
                if (_tv().params.mode == TableMode.Strict) _failAndRedeal();
                else _failAndRecover();
                _sharesAll("submitShares flop (3 cards)");
            } else if (_state() == HandState.Reveal) {
                _sharesAll(
                    _hv().street == Street.Flop
                        ? "submitShares flop (3 cards)"
                        : "submitShares turn/river (1 card)"
                );
            }
        }
        _assertState(HandState.Showdown);
        _sharesAll("submitShares showdown (2 cards)");
        core.settle(tid);
        _rec(string.concat("settle (", vm.toString(n), " hands)"));
        vm.snapshotValue(G, string.concat(tag, "hand total"), handTotal);
        vm.snapshotValue(G, string.concat(tag, "hand transactions"), handTxs);
    }

    function _keysAndShuffle(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            _submitKey(i);
            _rec(i + 1 == n ? "submitKey last (J)" : "submitKey");
        }
        _resetChain();
        uint8[52] memory target = _targetOrder(_dealN(n), n);
        for (uint8 r; r < n; ++r) {
            _shuffleRound(r, r + 1 == n ? _permFor(chainOrder, target) : _rotation(r));
            _rec(r + 1 == n ? "submitShuffleLast" : "submitShuffle");
        }
    }

    bool internal prepareNext;

    /// @dev Keys and every shuffle round of the next hand, prepared in `Bet` (section 6.10).
    function _prepareNext(uint256 n) internal {
        uint64 next = _hv().handId + 1;
        bytes32 fp = _fp();
        for (uint256 i; i < n; ++i) {
            _nextKey(i, next, fp);
            _rec(i + 1 == n ? "submitNextKey last (J)" : "submitNextKey");
        }
        _resetPrep();
        uint8[52] memory target = _targetOrder(_dealN(n), n);
        for (uint8 r; r < n; ++r) {
            _nextRound(r, next, r + 1 == n ? _permFor(prepOrder, target) : _rotation(r));
            _rec(r + 1 == n ? "submitNextShuffleLast" : "submitNextShuffle");
        }
    }

    /// @dev Worst timeouts: KeyGen with every key missing (n offenders, cancel), Reveal with every
    ///      share of phase A missing (n − 1 offenders fold, one player left).
    function _timeouts(uint256 n) internal {
        core.startHand(tid);
        vm.warp(uint256(_hv().deadline) + 1);
        core.timeout(tid);
        _rec("timeout KeyGen, all miss (cancel)");
        for (uint256 i; i < n; ++i) {
            vm.startPrank(seated[tid][uint8(i)].owner);
            core.topUpBond(tid);
            core.sitIn(tid);
            vm.stopPrank();
        }
        _dealHand(_dealN(n));
        while (_state() == HandState.Bet) {
            HandView memory h = _hv();
            _act(
                h.players[h.toAct].seat,
                h.players[h.toAct].streetAmount == h.currentBet ? Action.Check : Action.Call,
                0
            );
        }
        _assertState(HandState.Reveal);
        vm.warp(uint256(_hv().deadline) + 1);
        vm.roll(vm.getBlockNumber() + 1);
        core.timeout(tid);
        _rec("timeout Reveal, phase A misses (n - 1 offenders fold)");
        core.settle(tid);
        _rec("settle, one player left");
    }

    /// @dev The designated contender misses its flop shares after the others delivered theirs: it
    ///      pays P_mid and folds, and the n − 1 others supply its shares of the five community
    ///      cards (section 8.11) with real proofs; the last recovery transaction opens the flop.
    function _failAndRecover() internal {
        _phaseShares("submitShares flop (3 cards)");
        assertEq(_hv().sharePhase, 2, "only the designated contender owes");
        vm.warp(uint256(_hv().deadline) + 1);
        core.timeout(tid);
        _rec("timeout Reveal, one offender (a recovery starts)");
        recoveredSeat = _hv().recoveredSeat;
        assertTrue(recoveredSeat != type(uint8).max, "recovered seat");
        frozenAmount = _hv().players[_rosterIndexOf(recoveredSeat)].frozen;
        for (uint256 phase; phase < 2 && _state() == HandState.Reveal; ++phase) {
            _passDesignationBlock();
            Obligation[] memory obs = core.obligations(tid);
            for (uint256 k; k < obs.length; ++k) {
                if (obs[k].fulfilled || obs[k].kind != ObligationKind.Recovery) continue;
                (KeyEscrow memory e, ShareBatch[] memory b) = _recoveryTx(obs[k].seat, obs[k].cardMask);
                vm.prank(seated[tid][obs[k].seat].op);
                core.submitRecoveryShares(tid, e, b);
                uint256 used = vm.lastCallGas().gasTotalUsed; // before any view call
                _recGas(
                    _state() == HandState.Reveal
                        ? "submitRecoveryShares (5 cards)"
                        : "submitRecoveryShares last (5 cards, opens the flop)",
                    used
                );
            }
        }
        _assertState(HandState.Bet);
    }

    /// @dev Recovery shares of helper `seat` (section 8.11): `λ_j·s_dj·c1` for the cards of `mask`,
    ///      with the recovered seat's escrow.
    function _recoveryTx(uint8 seat, uint64 mask)
        internal
        view
        returns (KeyEscrow memory e, ShareBatch[] memory b)
    {
        HandView memory h = _hv();
        uint256 d = _rosterIndexOf(h.recoveredSeat);
        uint256 j = _rosterIndexOf(seat);
        uint256 w = mulmod(Lagrange.coefficient(h.n, d, j), _escrowShare(h.recoveredSeat, j), R);
        b = _batchesFor(TestG1.mulG(w), w, mask);
        e = _escrowFor(d);
    }

    /// @dev Candidates per blind and per open transaction (the client's batching, docs/CLIENT.md).
    uint256 internal blindChunk = 2;
    uint256 internal openChunk = 5;

    /// @dev The designated contender misses its flop shares after the others delivered theirs: it
    ///      pays P_mid and folds, and the others go on with a new deck (sections 8.6, 9), re-encrypted,
    ///      shuffled and excluded with real proofs. The hand then reveals the flop again.
    function _failAndRedeal() internal {
        _phaseShares("submitShares flop (3 cards)");
        assertEq(_hv().sharePhase, 2, "only the designated contender owes");
        vm.warp(uint256(_hv().deadline) + 1);
        core.timeout(tid);
        _rec("timeout Reveal, one offender (a new deck starts)");
        _assertState(HandState.Redeal);
        Obligation[] memory re = core.obligations(tid);
        for (uint256 k; k < re.length; ++k) {
            (Point[2] memory H1, Point[2] memory H2, ReencProof memory rp) = _reencrypt(re[k].seat);
            vm.prank(seated[tid][re[k].seat].op);
            core.submitReencrypt(tid, H1, H2, rp);
            _rec(k + 1 == re.length ? "submitReencrypt last (the shuffle opens)" : "submitReencrypt");
        }
        uint256 m = _holders().length;
        _resetChain();
        for (uint8 r; r < m; ++r) {
            _redealRoundGas(
                r, r + 1 == m ? _permFor(chainOrder, _redealOrder()) : _rotation(r + 11), r + 1 == m
            );
        }
        string memory blindName = string.concat("submitBlinds (<= ", vm.toString(blindChunk), " candidates)");
        string memory openName = string.concat("submitOpenings (<= ", vm.toString(openChunk), " candidates)");
        for (uint256 guard; guard < 400; ++guard) {
            if (_state() != HandState.Redeal) break;
            Obligation[] memory obs = core.obligations(tid);
            for (uint256 k; k < obs.length; ++k) {
                if (obs[k].fulfilled) continue;
                if (obs[k].kind == ObligationKind.Blind) {
                    _blindGas(obs[k].seat, _firstBits(obs[k].cardMask, blindChunk), blindName);
                } else {
                    _openGas(obs[k].seat, _firstBits(obs[k].cardMask, openChunk), openName);
                }
                break;
            }
        }
        _assertState(HandState.Reveal);
    }

    /// @dev A shuffle round of the new deck: its holder, input, output and proof.
    struct RoundTx {
        uint8 seat;
        Point[104] input;
        Point[104] out;
        bytes proof;
    }

    function _redealTx(uint8 r, uint256[52] memory perm) internal returns (RoundTx memory x) {
        HandView memory h = _hv();
        x.seat = h.players[_holders()[r]].seat;
        x.input = _chain();
        (x.out, x.proof) = shuffleProver.prove(
            _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, x.seat),
            h.J,
            x.input,
            perm,
            keccak256(abi.encode("redeal", tid, h.handId, h.deckGen, r))
        );
    }

    /// @dev Round `r` of the new deck with real proofs (as `_redealRound`), its gas recorded.
    function _redealRoundGas(uint8 r, uint256[52] memory perm, bool last) internal {
        RoundTx memory x = _redealTx(r, perm);
        vm.prank(seated[tid][x.seat].op);
        core.submitRedeal(tid, x.input, x.out, x.proof);
        _rec(last ? "submitRedeal last (stores the candidates)" : "submitRedeal");
        uint8[52] memory order;
        for (uint256 l; l < 52; ++l) {
            order[l] = chainOrder[perm[l]];
        }
        (chainDeckB, chainOrder) = (abi.encode(x.out), order);
    }

    function _blindGas(uint8 seat, uint64 mask, string memory name) internal {
        BlindData memory b = _blindData(seat, mask);
        (Point[] memory B1, Point[] memory B2, BlindProof memory p) =
            SigmaProver.proveBlinds(b.D1, b.D2, b.a, b.u);
        vm.prank(seated[tid][seat].op);
        core.submitBlinds(tid, b.cands, B1, B2, p);
        _rec(name);
    }

    function _openGas(uint8 seat, uint64 mask, string memory name) internal {
        (uint8[] memory cands, Point[] memory e, DleqProof memory p) = _openData(seat, mask);
        vm.prank(seated[tid][seat].op);
        core.submitOpenings(tid, cands, e, p);
        _rec(name);
    }

    /// @dev The lowest `k` bits of `mask`.
    function _firstBits(uint64 mask, uint256 k) internal pure returns (uint64 out) {
        for (uint256 i; i < 64 && k > 0; ++i) {
            if ((mask >> i) & 1 == 1) {
                out |= uint64(1) << i;
                --k;
            }
        }
    }

    /// @dev Two plain hands, then one whose flop fails: the new deck's transactions at a table
    ///      that never had one (fresh storage, the worst case).
    function _runRedeal(uint256 n) internal {
        strictTables = true; // a resilient table recovers a single failure (section 8.10)
        _table(n);
        tag = string.concat("redeal n", vm.toString(n), " first hand: ");
        _hand(n);
        tag = string.concat("redeal n", vm.toString(n), ": ");
        _hand(n);
        failAtFlop = true;
        tag = string.concat("redeal n", vm.toString(n), " one offender: ");
        _hand(n);
        _flush();
        emit log_named_uint(string.concat("new deck n = ", vm.toString(n), ", worst transaction"), worst);
    }

    function test_gas_redeal_n3() public {
        _runRedeal(3);
    }

    function test_gas_redeal_n6() public {
        _runRedeal(6);
    }

    function test_gas_redeal_n9() public {
        _runRedeal(9);
    }

    /// @dev Two plain hands, then one whose designated contender fails on the flop: its shares are
    ///      recovered (section 8.11) at a table that never had a recovery.
    function _runRecovery(uint256 n) internal {
        _table(n);
        tag = string.concat("recovery n", vm.toString(n), " first hand: ");
        _hand(n);
        tag = string.concat("recovery n", vm.toString(n), ": ");
        _hand(n);
        failAtFlop = true;
        tag = string.concat("recovery n", vm.toString(n), " one offender: ");
        _hand(n);
        _flush();
        emit log_named_uint(string.concat("recovery n = ", vm.toString(n), ", worst transaction"), worst);
    }

    function test_gas_recovery_n3() public {
        _runRecovery(3);
    }

    /// V10: nine seats, keys with escrows; a seat fails on the flop; eight helpers' recovery
    ///      shares for five cards: every transaction under 10M gas.
    function test_V10_recoveryGas_n9() public {
        _runRecovery(9);
    }

    /// M13: nine seats at a table with dynamic penalties (`α = 100`): the designated contender
    ///      is drawn among the candidates, misses its flop shares, has `L − P_mid` frozen and is
    ///      recovered; the frozen amount returns at settlement. Every transaction under 10M gas.
    function test_M13_dynamicPenaltyGas_n9() public {
        alpha = 100;
        _table(9);
        uint128 bond = _tv().params.bond;
        tag = "dynamic n9 first hand: ";
        _hand(9);
        failAtFlop = true;
        tag = "dynamic n9 freeze and recovery: ";
        _hand(9);
        _flush();
        assertTrue(frozenAmount > 0, "an amount was frozen");
        assertEq(
            _seatView(recoveredSeat).bond, bond - _tv().params.penalties.mid, "returned: P_mid paid only"
        );
        _checkInvariants();
        emit log_named_uint("dynamic n = 9, worst transaction", worst);
    }

    function _run(uint256 n) internal {
        _table(n);
        tag = string.concat("n", vm.toString(n), " first hand: ");
        _hand(n);
        tag = string.concat("n", vm.toString(n), ": ");
        _hand(n);
        tag = string.concat("n", vm.toString(n), " timeouts: ");
        _timeouts(n);
        _flush();
        emit log_named_uint(string.concat("n = ", vm.toString(n), ", worst transaction"), worst);
    }

    /// @dev Prepared hands (section 6.10): the first hand prepares the second (first use of the
    ///      preparation's storage), the second adopts it and prepares the third, which adopts.
    function _runPrepared(uint256 n) internal {
        prepareNext = true;
        _table(n);
        tag = string.concat("prepared n", vm.toString(n), " first hand: ");
        _hand(n);
        tag = string.concat("prepared n", vm.toString(n), ": ");
        _hand(n);
        _hand(n);
        _flush();
        emit log_named_uint(string.concat("prepared n = ", vm.toString(n), ", worst transaction"), worst);
    }

    function test_gas_prepared_n3() public {
        _runPrepared(3);
    }

    function test_gas_prepared_n9() public {
        _runPrepared(9);
    }

    function test_gas_n3() public {
        _run(3);
    }

    function test_gas_n6() public {
        _run(6);
    }

    function test_gas_n9() public {
        _run(9);
    }
}
