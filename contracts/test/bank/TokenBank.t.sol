// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "solady/tokens/ERC20.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";
import {TokenBank} from "../../src/TokenBank.sol";
import {TestDollar} from "../../src/dev/TestDollar.sol";
import {IBank} from "../../src/interfaces/IBank.sol";
import {HandState} from "../../src/interfaces/ITrustPokerTypes.sol";
import {TableHarness} from "../utils/TableHarness.sol";
import {TableSeatsScenarios} from "../scenarios/TableSeats.t.sol";
import {FailuresPreDealScenarios} from "../scenarios/FailuresPreDeal.t.sol";
import {FailuresPostDealScenarios} from "../scenarios/FailuresPostDeal.t.sol";
import {SettlementScenarios} from "../scenarios/Settlement.t.sol";

/// @notice A dollar token whose issuer blocks some addresses (as USDC and USDT0 can): transfers
///         to a blocked address revert.
contract BlockingDollar is ERC20 {
    mapping(address => bool) public blocked;

    function name() public pure override returns (string memory) {
        return "Blocking Dollar";
    }

    function symbol() public pure override returns (string memory) {
        return "BUSD";
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function block_(address a) external {
        blocked[a] = true;
    }

    function _beforeTokenTransfer(address, address to, uint256) internal view override {
        require(!blocked[to], "blocked");
    }
}

/// @notice A token that keeps 1% of every transfer as a fee.
contract FeeDollar is ERC20 {
    function name() public pure override returns (string memory) {
        return "Fee Dollar";
    }

    function symbol() public pure override returns (string memory) {
        return "FUSD";
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        super.transferFrom(from, to, amount);
        _burn(to, amount / 100);
        return true;
    }
}

/// @notice A token that calls a hook on the recipient of every transfer (as ERC-777-style
///         tokens do) and on the sender of `transferFrom`.
contract HookDollar is ERC20 {
    function name() public pure override returns (string memory) {
        return "Hook Dollar";
    }

    function symbol() public pure override returns (string memory) {
        return "HUSD";
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _afterTokenTransfer(address from, address to, uint256) internal override {
        if (to.code.length > 0) {
            try Hooked(to).onToken() {} catch {}
        }
        if (from != address(0) && from.code.length > 0) {
            try Hooked(from).onToken() {} catch {}
        }
    }
}

interface Hooked {
    function onToken() external;
}

/// @notice A holder of a hook token that re-enters the bank from inside every transfer.
contract Reenterer is Hooked {
    TokenBank internal immutable bank;
    HookDollar internal immutable usd;
    uint8 public mode; // 0 off, 1 withdraw, 2 sweep, 3 deposit
    bool public reentryFailed;
    bytes4 public reason;

    constructor(TokenBank bank_, HookDollar usd_) {
        bank = bank_;
        usd = usd_;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    function deposit(uint256 chips) external {
        usd.approve(address(bank), type(uint256).max);
        bank.deposit(chips);
    }

    function withdraw(uint256 chips) external {
        bank.withdraw(address(this), chips);
    }

    function onToken() external {
        if (msg.sender != address(usd) || mode == 0) return;
        uint8 m = mode;
        mode = 0;
        bytes memory call = m == 1
            ? abi.encodeCall(TokenBank.withdraw, (address(this), 1))
            : m == 2 ? abi.encodeCall(TokenBank.sweep, ()) : abi.encodeCall(TokenBank.deposit, (1));
        (bool ok, bytes memory ret) = address(bank).call(call);
        if (!ok) {
            reentryFailed = true;
            reason = bytes4(ret);
        }
    }
}

/// @notice A token with too few decimals for a cent.
contract OneDecimal is ERC20 {
    function name() public pure override returns (string memory) {
        return "x";
    }

    function symbol() public pure override returns (string memory) {
        return "x";
    }

    function decimals() public pure override returns (uint8) {
        return 1;
    }
}

/// @notice An 18-decimal dollar token (as some chains' stablecoins are).
contract Dollar18 is ERC20 {
    function name() public pure override returns (string memory) {
        return "Dollar18";
    }

    function symbol() public pure override returns (string memory) {
        return "D18";
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Protocol section 3.1 and scenarios U1-U6, U8-U14: the bank alone, with this test as
///         its core.
contract TokenBankTest is Test {
    TokenBank internal bank;
    TestDollar internal usd;
    address internal alice;
    address internal treasury = makeAddr("treasury");
    uint256 internal unit;

    function setUp() public {
        usd = new TestDollar();
        bank = new TokenBank(address(this), treasury, address(usd));
        unit = bank.UNIT();
        alice = makeAddr("alice");
        usd.mint(alice, 1_000_000e6);
        vm.prank(alice);
        usd.approve(address(bank), type(uint256).max);
    }

    function _deposit(address who, uint256 chips) internal {
        vm.prank(who);
        bank.deposit(chips);
    }

    function test_unitIsOneCent() public {
        assertEq(unit, 1e4, "0.01 of a 6-decimal token");
        assertEq(bank.token(), address(usd));
        Dollar18 d18 = new Dollar18();
        assertEq(new TokenBank(address(this), treasury, address(d18)).UNIT(), 1e16, "0.01 at 18 decimals");
    }

    function test_constructorRejectsZeroCore() public {
        vm.expectRevert(TokenBank.ZeroCore.selector);
        new TokenBank(address(0), treasury, address(usd));
    }

    /// U10: a bank without a treasury would burn what the core forfeits.
    function test_U10_constructorRejectsZeroTreasury() public {
        vm.expectRevert(TokenBank.ZeroTreasury.selector);
        new TokenBank(address(this), address(0), address(usd));
        assertEq(bank.treasury(), treasury);
    }

    /// U12: a token address without code, or a token that cannot express a cent, is rejected.
    function test_U12_constructorRejectsBadToken() public {
        vm.expectRevert(TokenBank.BadToken.selector);
        new TokenBank(address(this), treasury, makeAddr("no code"));
        OneDecimal one = new OneDecimal();
        vm.expectRevert(TokenBank.BadToken.selector);
        new TokenBank(address(this), treasury, address(one));
    }

    /// U1: a deposit of `amount` chips pulls `amount · UNIT` approved tokens and credits them.
    function test_U1_depositCreditsWholeChips() public {
        vm.expectEmit(address(bank));
        emit TokenBank.Deposited(alice, 1234);
        _deposit(alice, 1234);
        assertEq(bank.balanceOf(alice), 1234);
        assertEq(usd.balanceOf(address(bank)), 1234 * unit);
        _deposit(alice, 1);
        assertEq(bank.balanceOf(alice), 1235);
        assertEq(bank.totalChips(), 1235);
    }

    /// U2: zero chips, a deposit without allowance and a plain native transfer are rejected.
    function test_U2_depositRejectsZeroUnapprovedAndNativeTransfer() public {
        vm.prank(alice);
        vm.expectRevert(TokenBank.ZeroAmount.selector);
        bank.deposit(0);
        address bob = makeAddr("bob");
        usd.mint(bob, 100 * unit);
        vm.prank(bob);
        vm.expectRevert(SafeTransferLib.TransferFromFailed.selector);
        bank.deposit(1);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(bank).call{value: 1}("");
        assertFalse(ok, "native transfer accepted");
        assertEq(bank.balanceOf(alice), 0);
        assertEq(bank.balanceOf(bob), 0);
        assertEq(usd.balanceOf(address(bank)), 0);
    }

    /// U3: a withdrawal pays `amount · UNIT` to the chosen address and debits the caller.
    function test_U3_withdrawPaysTheChosenAddress() public {
        address to = makeAddr("cold wallet");
        _deposit(alice, 500);
        vm.expectEmit(address(bank));
        emit IBank.Withdrawn(alice, to, 120);
        vm.prank(alice);
        bank.withdraw(to, 120);
        assertEq(usd.balanceOf(to), 120 * unit);
        assertEq(bank.balanceOf(alice), 380);
        assertEq(usd.balanceOf(address(bank)), 380 * unit);
    }

    /// U4: above the free balance, to address 0, or to a recipient the token refuses: reverted,
    ///     nothing changes.
    function test_U4_withdrawRejectedLeavesBalances() public {
        BlockingDollar b = new BlockingDollar();
        TokenBank bb = new TokenBank(address(this), treasury, address(b));
        address blockedTo = makeAddr("blocked");
        b.block_(blockedTo);
        b.mint(alice, 100 * unit);
        vm.startPrank(alice);
        b.approve(address(bb), type(uint256).max);
        bb.deposit(100);
        vm.expectRevert(IBank.InsufficientBalance.selector);
        bb.withdraw(alice, 101);
        vm.expectRevert(TokenBank.ZeroRecipient.selector);
        bb.withdraw(address(0), 1);
        vm.expectRevert(SafeTransferLib.TransferFailed.selector);
        bb.withdraw(blockedTo, 50);
        vm.stopPrank();
        assertEq(bb.balanceOf(alice), 100);
        assertEq(b.balanceOf(address(bb)), 100 * unit);
        assertEq(b.balanceOf(blockedTo), 0);
    }

    /// U5: a token with transfer hooks cannot re-enter `withdraw`, `sweep` or `deposit` from
    ///     inside a transfer; the outer call completes and the backing stays exact.
    function test_U5_reentryThroughTokenHooksIsBlocked() public {
        HookDollar h = new HookDollar();
        TokenBank hb = new TokenBank(address(this), treasury, address(h));
        Reenterer r = new Reenterer(hb, h);
        h.mint(address(r), 100 * unit);
        r.deposit(10);
        for (uint8 m = 1; m <= 3; ++m) {
            r.setMode(m);
            r.withdraw(1);
            assertTrue(r.reentryFailed(), "re-entry must fail");
            assertEq(r.reason(), TokenBank.Reentrancy.selector);
        }
        assertEq(hb.balanceOf(address(r)), 7);
        assertEq(hb.balanceOf(treasury), 0, "no sweep happened inside a transfer");
        assertEq(h.balanceOf(address(hb)), 7 * unit);
        assertEq(hb.totalChips(), 7);
    }

    /// U6: `lock`, `release` and `forfeit` are for the core only.
    function test_U6_onlyCoreMovesCustody() public {
        _deposit(alice, 100);
        vm.startPrank(alice);
        vm.expectRevert(IBank.OnlyCore.selector);
        bank.lock(alice, 10);
        vm.expectRevert(IBank.OnlyCore.selector);
        bank.release(alice, 0);
        vm.expectRevert(IBank.OnlyCore.selector);
        bank.forfeit(0);
        vm.stopPrank();
        // The core: custody moves never transfer tokens.
        bank.lock(alice, 60);
        bank.forfeit(10);
        bank.release(alice, 50);
        assertEq(bank.balanceOf(alice), 90);
        assertEq(bank.totalLocked(), 0);
        assertEq(bank.totalForfeited(), 10);
        assertEq(usd.balanceOf(address(bank)), 100 * unit, "a forfeit moves no token");
        vm.expectRevert(IBank.InsufficientBalance.selector);
        bank.lock(alice, 91);
    }

    /// U8: a forfeit moves chips from custody to the treasury's free balance; the treasury
    ///     withdraws them like any holder, and nothing is left behind in the bank.
    function test_U8_forfeitCreditsTheTreasury() public {
        _deposit(alice, 100);
        bank.lock(alice, 100);
        vm.expectEmit(address(bank));
        emit IBank.Forfeited(30);
        bank.forfeit(30);
        bank.release(alice, 70);
        assertEq(bank.balanceOf(treasury), 30);
        assertEq(bank.totalForfeited(), 30);
        assertEq(bank.totalLocked(), 0);
        assertEq(bank.totalChips(), 100, "a forfeit destroys no chip");

        address to = makeAddr("treasury payout");
        vm.prank(treasury);
        bank.withdraw(to, 30);
        vm.prank(alice);
        bank.withdraw(alice, 70);
        assertEq(usd.balanceOf(to), 30 * unit);
        assertEq(usd.balanceOf(address(bank)), 0, "nothing stays in the bank");
        assertEq(bank.totalChips(), 0);
        assertEq(bank.totalForfeited(), 30, "the counter is cumulative");
    }

    /// U9: tokens that reached the bank without `deposit` (a plain transfer) are credited to the
    ///     treasury in whole chips by anyone; players' chips are untouched.
    function test_U9_sweepCreditsUnaccountedTokensToTheTreasury() public {
        _deposit(alice, 100);
        assertEq(bank.sweep(), 0, "nothing to sweep");
        assertEq(bank.balanceOf(treasury), 0);

        // 7.5 chips arrive behind the bank's back.
        vm.prank(alice);
        usd.transfer(address(bank), 7 * unit + unit / 2);
        vm.expectEmit(address(bank));
        emit TokenBank.Swept(7);
        vm.prank(makeAddr("anyone"));
        assertEq(bank.sweep(), 7);
        assertEq(bank.balanceOf(treasury), 7);
        assertEq(bank.balanceOf(alice), 100, "a player's chips are untouched");
        assertEq(bank.totalChips(), 107);
        assertEq(bank.totalForfeited(), 0, "a sweep is not a forfeit");
        assertEq(bank.sweep(), 0, "a second sweep changes nothing");

        // The remainder below one chip joins a later surplus.
        vm.prank(alice);
        usd.transfer(address(bank), unit / 2);
        assertEq(bank.sweep(), 1);

        vm.prank(treasury);
        bank.withdraw(treasury, 8);
        vm.prank(alice);
        bank.withdraw(alice, 100);
        assertEq(usd.balanceOf(treasury), 8 * unit);
        assertEq(usd.balanceOf(address(bank)), 0);
    }

    /// U11: `depositWithPermit` takes an EIP-2612 signature for exactly `amount · UNIT` and
    ///      deposits in one transaction; a permit someone else submitted first still lets the
    ///      deposit through; without an allowance the deposit fails.
    function test_U11_depositWithPermit() public {
        (address carol, uint256 carolKey) = makeAddrAndKey("carol");
        usd.mint(carol, 1000 * unit);
        (uint8 v, bytes32 r, bytes32 s) = _permit(carolKey, carol, 250 * unit, block.timestamp + 1 hours);
        vm.prank(carol);
        bank.depositWithPermit(250, block.timestamp + 1 hours, v, r, s);
        assertEq(bank.balanceOf(carol), 250);
        assertEq(usd.allowance(carol, address(bank)), 0, "the permit covered exactly the deposit");

        // Front-run: the permit is used by someone else first; the deposit still succeeds.
        (v, r, s) = _permit(carolKey, carol, 100 * unit, block.timestamp + 1 hours);
        usd.permit(carol, address(bank), 100 * unit, block.timestamp + 1 hours, v, r, s);
        vm.prank(carol);
        bank.depositWithPermit(100, block.timestamp + 1 hours, v, r, s);
        assertEq(bank.balanceOf(carol), 350);

        // A permit for a different amount: no allowance, the deposit fails.
        (v, r, s) = _permit(carolKey, carol, 99 * unit, block.timestamp + 1 hours);
        vm.prank(carol);
        vm.expectRevert(SafeTransferLib.TransferFromFailed.selector);
        bank.depositWithPermit(100, block.timestamp + 1 hours, v, r, s);
        assertEq(bank.balanceOf(carol), 350);
        assertEq(usd.balanceOf(address(bank)), 350 * unit);
    }

    /// U13: a token that delivers less than the amount pulled (a fee on transfer) is rejected.
    function test_U13_shortTransferIsRejected() public {
        FeeDollar f = new FeeDollar();
        TokenBank fb = new TokenBank(address(this), treasury, address(f));
        f.mint(alice, 1000 * unit);
        vm.startPrank(alice);
        f.approve(address(fb), type(uint256).max);
        vm.expectRevert(TokenBank.UnexpectedTransfer.selector);
        fb.deposit(100);
        vm.stopPrank();
        assertEq(fb.balanceOf(alice), 0);
        assertEq(fb.totalChips(), 0);
    }

    /// Fuzz: whatever arrives behind the bank's back, a sweep never touches the players' chips,
    ///       keeps every chip backed and leaves less than one chip unaccounted.
    function testFuzz_sweep(uint64 a, uint64 surplus, uint64 w) public {
        // One TestDollar mint is at most $1,000,000 (1e8 chips).
        uint256 da = bound(a, 1, 1e8);
        uint256 extra = bound(surplus, 0, 1e12);
        usd.mint(alice, da * unit);
        _deposit(alice, da);
        bank.lock(alice, bound(w, 0, da));
        usd.mint(address(bank), extra);
        bank.sweep();
        assertEq(bank.balanceOf(treasury), extra / unit);
        assertEq(bank.balanceOf(alice) + bank.totalLocked(), da);
        assertEq(bank.totalChips(), da + extra / unit);
        uint256 held = usd.balanceOf(address(bank));
        assertGe(held, bank.totalChips() * unit);
        assertLt(held - bank.totalChips() * unit, unit);
    }

    /// Fuzz: any sequence of deposits and withdrawals keeps the backing exact.
    function testFuzz_backing(uint64 a, uint64 b, uint64 w) public {
        uint256 da = bound(a, 1, 1e8);
        uint256 db = bound(b, 1, 1e8);
        address bob = makeAddr("bob");
        usd.mint(bob, db * unit);
        usd.mint(alice, da * unit);
        vm.prank(bob);
        usd.approve(address(bank), type(uint256).max);
        _deposit(alice, da);
        _deposit(bob, db);
        uint256 out = bound(w, 0, da);
        uint256 bobBefore = usd.balanceOf(bob);
        vm.prank(alice);
        bank.withdraw(bob, out);
        assertEq(usd.balanceOf(address(bank)), (bank.balanceOf(alice) + bank.balanceOf(bob)) * unit);
        assertEq(bank.totalChips(), bank.balanceOf(alice) + bank.balanceOf(bob));
        assertEq(usd.balanceOf(bob) - bobBefore, out * unit);
    }

    function _permit(uint256 key, address owner, uint256 value, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"
                ),
                owner,
                address(bank),
                value,
                usd.nonces(owner),
                deadline
            )
        );
        (v, r, s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", usd.DOMAIN_SEPARATOR(), structHash)));
    }
}

/// @notice U7: a `TokenBank` core end to end: deposits, a hand to showdown, a penalty shared with
///         the opponent, a hand where both fail (forfeited), leaving and withdrawing everything;
///         the forfeit is in the treasury's balance and the treasury withdraws it, so the bank
///         ends empty.
contract TokenBankCoreTest is TableHarness {
    constructor() {
        tokenBank = true;
    }

    function test_U7_handPenaltyLeaveWithdraw() public {
        TokenBank b = TokenBank(address(bank));
        uint256 unit = b.UNIT();
        _headsUp(0, 1000, 1, 1000);
        uint256 deposited = 2 * 1_000_000;
        assertEq(dollar.balanceOf(address(b)), deposited * unit);

        // A hand to showdown: chips move between stacks, the bank's custody does not change.
        _dealHand(_defaultDeal());
        _call();
        _check();
        _fulfilAll();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _checkDownAndReveal();
        _fulfilAll();
        _settle();
        _assertState(HandState.Idle);
        _checkInvariants();

        // A missed key: P_pre is shared, all of it to the other player (protocol section 10.4);
        // it stays in custody.
        uint256 locked = b.totalLocked();
        _startHand();
        uint8 offender = _rosterSeat(1);
        _submitKey(0);
        _timeout();
        _assertState(HandState.Idle);
        _checkInvariants();
        assertEq(b.totalForfeited(), 0, "nothing forfeited");
        assertEq(b.totalLocked(), locked, "the share stays in custody");

        // The offender restores its bond and sits in; then both miss their keys: nobody is left
        // to share with, so both penalties go to the treasury.
        Player memory o = seated[tid][offender];
        vm.startPrank(o.op);
        core.topUpBond(tid);
        core.sitIn(tid);
        vm.stopPrank();
        _startHand();
        _timeout();
        _assertState(HandState.Idle);
        _checkInvariants();
        uint256 forfeited = b.totalForfeited();
        assertEq(forfeited, 20, "two P_pre = 1 BB forfeited");
        assertEq(b.balanceOf(treasury), 20, "the penalties are the treasury's");

        // Both leave and withdraw everything to fresh addresses.
        uint256 paid;
        for (uint8 s; s < 2; ++s) {
            Player memory p = seated[tid][s];
            vm.prank(p.op);
            core.leaveTable(tid);
            uint256 free = b.balanceOf(p.owner);
            address to = makeAddr(string(abi.encodePacked("out", s)));
            vm.prank(p.owner);
            b.withdraw(to, free);
            assertEq(dollar.balanceOf(to), free * unit);
            paid += free;
        }
        assertEq(b.totalLocked(), 0);
        assertEq(paid + forfeited, deposited, "every chip is paid out or the treasury's");
        assertEq(dollar.balanceOf(address(b)), forfeited * unit);
        address payout = makeAddr("treasury payout");
        vm.prank(treasury);
        b.withdraw(payout, forfeited);
        assertEq(dollar.balanceOf(payout), forfeited * unit, "the treasury withdraws the penalties");
        assertEq(dollar.balanceOf(address(b)), 0, "nothing is burned: the bank ends empty");
        assertEq(b.totalChips(), 0);
        vm.prank(seated[tid][0].owner);
        vm.expectRevert(IBank.InsufficientBalance.selector);
        b.withdraw(seated[tid][0].owner, 1);
    }
}

/// @notice Protocol §15.6, §15.4, §15.5 and §15.3 scenario suites rerun on a `TokenBank` core
///         (invariant 1 then also checks the token backing).
contract TokenTableSeatsScenarios is TableSeatsScenarios {
    constructor() {
        tokenBank = true;
    }
}

contract TokenFailuresPreDealScenarios is FailuresPreDealScenarios {
    constructor() {
        tokenBank = true;
    }
}

contract TokenFailuresPostDealScenarios is FailuresPostDealScenarios {
    constructor() {
        tokenBank = true;
    }
}

contract TokenSettlementScenarios is SettlementScenarios {
    constructor() {
        tokenBank = true;
    }
}
