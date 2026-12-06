// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.39;

import {TableHarness} from "../utils/TableHarness.sol";
import {TestG1} from "../utils/TestG1.sol";
import {TrustPoker} from "../../src/TrustPoker.sol";
import {PlayChipsBank} from "../../src/PlayChipsBank.sol";
import {IBank} from "../../src/interfaces/IBank.sol";
import {ITrustPoker} from "../../src/interfaces/ITrustPoker.sol";
import {
    Point,
    KeyProof,
    KeyEscrow,
    ShareBatch,
    TableParams,
    TableView,
    BotKind,
    ReencProof,
    BlindProof,
    DleqProof
} from "../../src/interfaces/ITrustPokerTypes.sol";

/// @notice Constructor wiring, table parameters, join validation, and the play-chip bank.
contract CoreSetupTest is TableHarness {
    function test_constructorRequiresBoundBank() public {
        PlayChipsBank other = new PlayChipsBank(address(0xdead), treasury);
        vm.expectRevert(TrustPoker.BankNotBound.selector);
        new TrustPoker(address(other), address(cardTable), address(sigma), address(shuffleVerifier));
    }

    function test_constructorRejectsBadDependencies() public {
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        PlayChipsBank b = new PlayChipsBank(next, treasury);
        vm.expectRevert(TrustPoker.InvalidDependency.selector);
        new TrustPoker(address(b), address(cardTable), address(0x1234), address(shuffleVerifier)); // no code
        next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        b = new PlayChipsBank(next, treasury);
        vm.expectRevert(TrustPoker.InvalidDependency.selector);
        new TrustPoker(address(b), address(cardTable), address(sigma), address(0)); // zero
    }

    function test_viewsOfDeployment() public view {
        assertEq(core.bank(), address(bank));
        assertEq(core.nextTableId(), 1);
        assertEq(core.sigmaVerifier(), address(sigma));
        assertEq(core.shuffleVerifier(), address(shuffleVerifier));
        assertEq(core.cardTable(), address(cardTable));
    }

    function test_createTableResolvesDefaults() public {
        uint256 id = core.createTable(_params(), _noGrant(), "");
        assertEq(id, 1);
        assertEq(core.nextTableId(), 2);
        TableView memory t = core.tableView(id);
        assertEq(t.params.bond, 100, "bond = 10 BB");
        assertEq(t.params.penalties.pre, 10);
        assertEq(t.params.penalties.deal, 20);
        assertEq(t.params.penalties.mid, 50);
        assertEq(t.params.timeouts.keyGen, 60);
        assertEq(t.params.timeouts.shuffleRound, 120);
        assertEq(t.params.timeouts.dealHole, 60);
        assertEq(t.params.timeouts.action, 45);
        assertEq(t.params.timeouts.reveal, 60);
        assertEq(t.params.strikeLimit, 3);
        assertEq(t.params.strikeDecayHands, 20);
        assertEq(t.params.maxSitOutTime, 900);
        // Every table records its creator (direct mode: the caller, also the host operator).
        assertEq(t.host, address(this), "public table: host is the creator");
        assertEq(t.hostOperator, address(this), "host operator is the caller");
        assertEq(t.params.maxMediumBots, 0, "no bots by default");
        assertEq(t.params.maxStrongBots, 0, "no bots by default");
        assertFalse(t.params.chat, "chat off by default");
        assertEq(bytes(t.params.name).length, 0, "no name by default");
    }

    function test_createTableRejectsInvalidParams() public {
        TableParams[] memory bad = new TableParams[](12);
        for (uint256 i; i < bad.length; ++i) {
            bad[i] = _params();
        }
        bad[0].maxSeats = 1;
        bad[1].maxSeats = 10;
        bad[2].smallBlind = 0;
        bad[3].smallBlind = 11;
        bad[4].minBuyIn = 9;
        bad[5].maxBuyIn = 99;
        bad[6].timeouts.action = 14;
        bad[7].timeouts.shuffleRound = 601;
        bad[8].penalties.deal = 5; // below P_pre (10)
        bad[9].penalties.mid = 9;
        bad[10].maxBuyIn = uint128(type(uint96).max) + 1;
        bad[11].timeouts.reveal = 301;
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(ITrustPoker.InvalidParams.selector);
            core.createTable(bad[i], _noGrant(), "");
        }
    }

    function test_unknownTable() public {
        vm.expectRevert(ITrustPoker.TableNotFound.selector);
        core.startHand(0);
        vm.expectRevert(ITrustPoker.TableNotFound.selector);
        core.tableView(1);
    }

    function test_joinValidation() public {
        _createTable(_params());
        Player memory alice = _player("alice");
        Player memory bob = _player("bob");
        Point memory enc = TestG1.mulG(alice.encSk);
        KeyProof memory kp0 = _seatProof(alice, 0);
        KeyProof memory kp1 = _seatProof(alice, 1);
        KeyProof memory bad;
        vm.startPrank(alice.op);
        vm.expectRevert(ITrustPoker.SeatOutOfRange.selector);
        core.join(tid, 6, 500, BotKind.None, enc, kp0, "", _noGrant(), "");
        vm.expectRevert(ITrustPoker.BuyInOutOfRange.selector);
        core.join(tid, 0, 99, BotKind.None, enc, kp0, "", _noGrant(), "");
        vm.expectRevert(ITrustPoker.BuyInOutOfRange.selector);
        core.join(tid, 0, 2001, BotKind.None, enc, kp0, "", _noGrant(), "");
        // Not on the curve / not in G1: the proof's G1MSM rejects it (protocol §2.7).
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.join(tid, 0, 500, BotKind.None, Point(0, 1, 0, 2), kp0, "", _noGrant(), "");
        vm.expectRevert(ITrustPoker.IdentityKey.selector);
        core.join(tid, 0, 500, BotKind.None, TestG1.O(), kp0, "", _noGrant(), "");
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.join(tid, 0, 500, BotKind.None, enc, bad, "", _noGrant(), "");
        vm.expectRevert(ITrustPoker.InvalidProof.selector);
        core.join(tid, 0, 500, BotKind.None, enc, kp1, "", _noGrant(), ""); // proof for another seat's context
        core.join(tid, 0, 500, BotKind.None, enc, kp0, "", _noGrant(), "");
        vm.expectRevert(ITrustPoker.AlreadySeated.selector);
        core.join(tid, 1, 500, BotKind.None, enc, kp1, "", _noGrant(), "");
        vm.stopPrank();
        KeyProof memory bobKp = _seatProof(bob, 0);
        Point memory bobEnc = TestG1.mulG(bob.encSk);
        vm.prank(bob.op);
        vm.expectRevert(ITrustPoker.SeatTaken.selector);
        core.join(tid, 0, 500, BotKind.None, bobEnc, bobKp, "", _noGrant(), "");
        // Not enough chips in the bank.
        Player memory poor = Player(makeAddr("poor"), makeAddr("poor"), 7);
        KeyProof memory poorKp = _seatProof(poor, 1);
        Point memory poorEnc = TestG1.mulG(7);
        vm.prank(poor.op);
        vm.expectRevert(IBank.InsufficientBalance.selector);
        core.join(tid, 1, 500, BotKind.None, poorEnc, poorKp, "", _noGrant(), "");
    }

    /// A two-player hand is strict on a resilient table (protocol §6.1): no escrow, no recovery.
    function test_twoPlayerHandHasNoEscrow() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        assertFalse(_hv().resilient, "two players: strict hand");
        KeyEscrow memory e;
        e.ct = new uint256[](1);
        Point memory pk = TestG1.mulG(5);
        KeyProof memory kp;
        vm.prank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.InvalidEscrow.selector);
        core.submitKey(tid, pk, e, kp);
        KeyEscrow memory none;
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitRecoveryShares(tid, none, new ShareBatch[](0));
        _submitKeys();
        assertEq(_hv().players[0].escrowHash, bytes32(0), "strict hand: no escrow");
    }

    /// Calls of the new deck (§9) outside `Redeal` are rejected.
    function test_redealCallsOutsideRedeal() public {
        _headsUp(0, 500, 1, 500);
        _startHand();
        Point[104] memory deck;
        Point[2] memory two;
        ReencProof memory rp;
        BlindProof memory bp;
        DleqProof memory dp;
        vm.startPrank(seated[tid][0].op);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitReencrypt(tid, two, two, rp);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitRedeal(tid, deck, deck, "");
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitBlinds(tid, new uint8[](1), new Point[](2), new Point[](2), bp);
        vm.expectRevert(ITrustPoker.WrongState.selector);
        core.submitOpenings(tid, new uint8[](1), new Point[](2), dp);
        vm.stopPrank();
        assertEq(core.redealView(tid).holeH1.length, 0, "no new deck outside Redeal");
    }

    // ------------------------------------------------------------------ bank

    function test_bankOnlyCoreMovesFunds() public {
        Player memory alice = _player("alice");
        assertEq(bank.balanceOf(alice.owner), 1_000_000);
        vm.expectRevert(IBank.OnlyCore.selector);
        bank.lock(alice.owner, 1);
        vm.expectRevert(IBank.OnlyCore.selector);
        bank.release(alice.owner, 1);
        vm.prank(alice.owner);
        vm.expectRevert(IBank.OnlyCore.selector);
        bank.lock(alice.owner, 1);
        vm.prank(address(core));
        bank.lock(alice.owner, 400);
        assertEq(bank.totalLocked(), 400);
        assertEq(bank.balanceOf(alice.owner), 999_600);
        vm.prank(address(core));
        bank.release(alice.owner, 100);
        assertEq(bank.totalLocked(), 300);
        vm.prank(address(core));
        vm.expectRevert(IBank.InsufficientBalance.selector);
        bank.lock(alice.owner, 2_000_000);
    }

    function test_bankWithdraw() public {
        Player memory alice = _player("alice");
        vm.prank(alice.owner);
        bank.withdraw(alice.owner, 250_000);
        assertEq(bank.balanceOf(alice.owner), 750_000);
        vm.prank(alice.owner);
        vm.expectRevert(IBank.InsufficientBalance.selector);
        bank.withdraw(alice.owner, 750_001);
        claimed -= 250_000; // play chips withdrawn leave the system
        _assertConservation();
    }
}
