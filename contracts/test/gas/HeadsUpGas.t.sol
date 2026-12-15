// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {Ctx} from "../../src/core/Ctx.sol";
import {
    Point,
    KeyProof,
    HandState,
    Action,
    ShareBatch,
    HandView,
    BotKind
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Gas per entry point of a heads-up hand (docs/ARCHITECTURE.md section 10).
///         Run with `FOUNDRY_PROFILE=gas forge test` so every call is measured as its own
///         transaction (intrinsic cost, calldata, cold storage); results go to
///         snapshots/HeadsUpGas.json. Every proof is real and verified by the real verifiers
///         (no accepting verifier).
contract HeadsUpGasTest is TableHarness {
    string internal constant G = "HeadsUpGas";

    bool internal recording;
    string internal prefix;

    function _snap(string memory name) internal {
        if (recording) vm.snapshotGasLastCall(G, string.concat(prefix, name));
    }

    function _owedOf(uint8 seat) internal view returns (uint64) {
        for (uint256 k; k < core.obligations(tid).length; ++k) {
            if (core.obligations(tid)[k].seat == seat) return core.obligations(tid)[k].cardMask;
        }
        return 0;
    }

    function _shares(uint8 seat, string memory name) internal {
        ShareBatch[] memory b = _batches(seat, _owedOf(seat));
        vm.prank(seated[tid][seat].op);
        core.submitShares(tid, b);
        _snap(name);
    }

    function _actGas(uint8 seat, Action a, uint128 to, string memory name) internal {
        _actAs(seated[tid][seat].op, a, to, new ShareBatch[](0));
        _snap(name);
    }

    /// Two heads-up hands to showdown. The second hand (steady state: storage slots reused) is
    /// recorded in full; the first hand where it differs (fresh storage).
    function test_gas_headsUpHandToShowdown() public {
        tid = core.createTable(_params(), _noGrant(), "");
        vm.snapshotGasLastCall(G, "createTable");
        tableIds.push(tid);
        Player memory alice = _player("alice");
        Point memory encPk = TestG1.mulG(alice.encSk);
        KeyProof memory seatProof = _seatProof(alice, 0);
        vm.prank(alice.op);
        core.join(tid, 0, 1000, BotKind.None, encPk, seatProof, "", _noGrant(), "");
        vm.snapshotGasLastCall(G, "join");
        seated[tid][0] = alice;
        _join(_player("bob"), 1, 1000);

        recording = true;
        prefix = "first hand: ";
        _hand();
        prefix = "";
        _hand();
        _checkInvariants();
    }

    function _keyGas(uint256 i, string memory name) internal {
        uint8 seat = _rosterSeat(i);
        uint256 sk = _handSk(seat);
        Point memory pk = TestG1.mulG(sk);
        KeyProof memory kp = _keyProof(Ctx.DOMAIN_HAND, _hv().handId, seat, sk);
        vm.prank(seated[tid][seat].op);
        core.submitKey(tid, _plainKeys(pk, kp));
        _snap(name);
    }

    function _roundGas(uint8 r, uint256[52] memory perm, string memory name) internal {
        HandView memory h = _hv();
        uint8 seat = _rosterSeat(r);
        Point[104] memory input = _chain();
        (Point[104] memory out, bytes memory proof) = shuffleProver.prove(
            _ctx(Ctx.DOMAIN_SHUFFLE, h.handId, seat), h.J, input, perm, keccak256(abi.encode(h.handId, r))
        );
        vm.prank(seated[tid][seat].op);
        if (r + 1 == h.n) core.submitShuffleLast(tid, input, out, proof);
        else core.submitShuffle(tid, input, out, proof);
        _snap(name);
        uint8[52] memory order;
        for (uint256 l; l < 52; ++l) {
            order[l] = chainOrder[perm[l]];
        }
        (chainDeckB, chainOrder) = (abi.encode(out), order);
    }

    function _hand() internal {
        core.startHand(tid);
        _snap("startHand");
        _keyGas(0, "submitKey (+ key proof)");
        _keyGas(1, "submitKey last, computes J (+ key proof)");
        _resetChain();
        _roundGas(0, _rotation(0), "submitShuffle (+ shuffle proof)");
        _roundGas(
            1, _permFor(chainOrder, _targetOrder(_defaultDeal(), 2)), "submitShuffleLast (+ shuffle proof)"
        );

        uint8 sb = _hv().sbSeat;
        uint8 bb = _hv().bbSeat;
        _shares(sb, "submitShares DealHole 2 cards (+ share proof)");
        _shares(bb, "submitShares DealHole 2 cards, -> Bet (+ share proof)");
        _actGas(sb, Action.Call, 0, "act call");
        _actGas(bb, Action.Check, 0, "act check, -> Reveal");
        _shares(bb, "submitShares flop 3 cards (+ share proof)");
        _shares(sb, "submitShares flop 3 cards, reveals 3 (+ share proof)");
        _actGas(bb, Action.RaiseTo, 20, "act raise");
        _actGas(sb, Action.Call, 0, "act call, -> Reveal");
        _shares(bb, "submitShares turn 1 card (+ share proof)");
        _shares(sb, "submitShares turn 1 card, reveals 1 (+ share proof)");
        _actGas(bb, Action.Check, 0, "act check");
        _actGas(sb, Action.Check, 0, "act check, -> Reveal");
        _shares(bb, "submitShares river 1 card (+ share proof)");
        _shares(sb, "submitShares river 1 card, reveals 1 (+ share proof)");
        _actGas(bb, Action.Check, 0, "act check");
        _actGas(sb, Action.Check, 0, "act check, -> Showdown");
        _shares(bb, "submitShares showdown 2 cards (+ share proof)");
        _shares(sb, "submitShares showdown 2 cards, -> Settle (+ share proof)");
        core.settle(tid);
        _snap("settle (showdown, 2 hands)");
        _assertState(HandState.Idle);
    }

    /// Timeouts and the cheapest endings.
    function test_gas_timeoutsAndFold() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        _submitKey(0);
        _warpPastDeadline();
        core.timeout(tid);
        vm.snapshotGasLastCall(G, "timeout KeyGen (cancel, P_pre)");

        vm.startPrank(seated[tid][1].op);
        core.topUpBond(tid);
        vm.snapshotGasLastCall(G, "topUpBond");
        core.sitIn(tid);
        vm.snapshotGasLastCall(G, "sitIn");
        vm.stopPrank();

        _dealHand(_defaultDeal());
        _warpPastDeadline();
        core.timeout(tid);
        vm.snapshotGasLastCall(G, "timeout Bet (auto fold -> Settle)");
        core.settle(tid);
        vm.snapshotGasLastCall(G, "settle (one player left)");

        vm.prank(seated[tid][0].op);
        core.sitIn(tid);
        _dealHand(_defaultDeal());
        _act(_toActSeat(), Action.Call, 0);
        _act(_toActSeat(), Action.Check, 0);
        _fulfil(_rosterSeat(1));
        _warpPastDeadline();
        core.timeout(tid);
        vm.snapshotGasLastCall(G, "timeout Reveal (community failure, P_mid)");
        core.settle(tid);

        // A voluntary fold carries the release of every unrevealed community card (protocol
        // section 6.5): preflop that is all five, one K=5 proof.
        vm.startPrank(seated[tid][0].op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.stopPrank();
        _dealHand(_defaultDeal());
        uint8 folder = _toActSeat();
        ShareBatch[] memory rel = _releaseOf(folder);
        _actAs(seated[tid][folder].op, Action.Fold, 0, rel);
        vm.snapshotGasLastCall(G, "act fold preflop with release (5 cards, + share proof)");
        core.settle(tid);

        vm.prank(seated[tid][0].op);
        core.leaveTable(tid);
        vm.snapshotGasLastCall(G, "leaveTable");
    }
}
