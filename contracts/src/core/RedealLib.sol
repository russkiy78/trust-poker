// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.39;

import {ITrustPoker} from "../interfaces/ITrustPoker.sol";
import {ISigmaVerifier} from "../interfaces/ISigmaVerifier.sol";
import {
    Point,
    DleqProof,
    ReencProof,
    BlindProof,
    HandState,
    HandOutcome,
    RedealStep,
    RedealView
} from "../interfaces/ITrustPokerTypes.sol";
import {Table, Hand, CardSlot, Redeal, Reenc, PetPair, Deps, SettleKind, D0, NONE} from "./Types.sol";
import {HandOps} from "./HandOps.sol";
import {KeyOps} from "./KeyOps.sol";
import {ShareOps} from "./ShareOps.sol";
import {G1} from "./G1.sol";
import {Ctx} from "./Ctx.sol";
import {SettlementLib} from "./SettlementLib.sol";

/// @title A new deck after a community failure (docs/PROTOCOL.md sections 8.6, 9).
/// @notice After a community failure every participant that has not failed (the holders, folded
///         or not) re-encrypts its two hole cards under the holders' joint key, all in parallel
///         (§9.2 step 1); then every holder shuffles a new deck under it, in roster order (step 2).
///         The exclusion (§9.3) tests the deck's first cards (candidates), without decrypting
///         anything, against those hole cards and the board, in
///         passes of two steps (blind, open); the clean candidates become the community cards of
///         the empty board positions and the hand resumes, where the folded holders release them.
/// @dev Linked library; runs in the core's storage context.
///
///      Notation: `nt` = number of targets, `2m + board`; targets `2j`, `2j + 1` are the hole cards
///      of the `j`-th holder in roster order (deck indices `i`, `i + n`), then the board cards in
///      board order. Pair `(k, t)` of a pass is `pairs[(k − passStart) · nt + t]`.
///
///      Lint suppressions (`forge-lint: disable-*`) in this file are false positives:
///      - calls-loop: loops are bounded and call only the core's own linked libraries.
///      - reentrancy-events: every external call is a STATICCALL (verifiers) or a DELEGATECALL into
///        the core's own linked libraries.
///      - require-revert-in-loop: a submission is rejected as a whole.
///      - unsafe-typecast: roster, deck and candidate indices (< 32), counts of those, block numbers.
library RedealLib {
    // ------------------------------------------------------------------ start (sections 8.6, 9.1)

    /// @notice After the offenders of a community failure folded (section 8.6): one player left →
    ///         `Settle`, it wins; none → the hand is voided; otherwise a new deck held by the current
    ///         deck's holders without the hand's offenders (section 9.1), with their full keys.
    function afterCommunityFailure(Table storage t, Deps memory deps, uint256 tableId) external {
        Hand storage h = t.hand;
        uint256 left = HandOps.count(HandOps.contenders(h));
        if (left == 0) {
            SettlementLib.voidHand(t, deps, tableId, HandOutcome.Voided);
            return;
        }
        if (left == 1) {
            HandOps.enterSettle(t, tableId, SettleKind.Normal);
            return;
        }
        uint16 holders = h.holders & ~h.offenderMask;
        Point memory J = KeyOps.fullKeySum(h.pk, h.bpk, holders, h.resilient);
        if (G1.isZero(J)) {
            // Section 9.1: only one party can know every holder's key; the hand is voided.
            SettlementLib.voidHand(t, deps, tableId, HandOutcome.ProtocolFault);
            return;
        }
        // Section 8.12: the new deck replaces every unrevealed community card, so a frozen amount
        // whose withheld cards are among them is forfeited (moved at the end of the hand).
        _forfeitReplaced(t);
        uint8 gen = h.deckGen + 1;
        h.deckGen = gen;
        h.holders = holders;
        // Section 9.1: every folded holder releases the new deck's community cards.
        h.releasedMask = 0;
        G1.store(h.J, J);
        h.deckChain = D0;
        h.state = HandState.Redeal;
        h.toAct = NONE;
        h.tier = HandOps.TIER_A;
        h.designate = false;
        Redeal storage r = h.redeal;
        r.step = RedealStep.Reencrypt;
        r.round = 0;
        r.cleanMask = 0;
        r.passStart = 0;
        r.passEnd = 0;
        h.obligedMask = holders;
        h.pendingMask = holders;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.RedealStarted(tableId, t.handId, gen, _seats(h, holders), J);
        HandOps.arm(t, tableId, t.params.timeouts.reveal);
    }

    /// @notice Marks forfeited every frozen amount with a withheld card still unrevealed (section 8.12).
    function _forfeitReplaced(Table storage t) private {
        Hand storage h = t.hand;
        uint16 open = h.frozenMask & ~h.forfeitMask;
        if (open == 0) return;
        uint32 u = HandOps.unrevealed(t);
        for (uint256 i; open >> i != 0; ++i) {
            if ((open >> i) & 1 != 0 && h.withheld[i] & u != 0) h.forfeitMask |= HandOps.bit(i);
        }
    }

    /// @notice Seats of the roster bits `mask`, ascending.
    function _seats(Hand storage h, uint16 mask) private view returns (uint8[] memory seats) {
        seats = new uint8[](HandOps.count(mask));
        uint256 k;
        for (uint256 i; mask >> i != 0; ++i) {
            if ((mask >> i) & 1 != 0) seats[k++] = h.roster[i];
        }
    }

    /// @notice Shuffle round `round` of the new deck: the `round`-th shuffler's obligation.
    function _enterRound(Table storage t, uint256 tableId, uint8 round) private {
        Hand storage h = t.hand;
        h.redeal.step = RedealStep.Shuffle;
        h.redeal.round = round;
        uint16 b = HandOps.bit(HandOps.nth(h.holders, round));
        h.obligedMask = b;
        h.pendingMask = b;
        HandOps.arm(t, tableId, t.params.timeouts.shuffleRound);
    }

    // ------------------------------------------------------------------ steps (section 9.2)

    /// @notice The caller's hole cards re-encrypted under the new key with a re-encryption proof
    ///         (step 1, every holder in parallel); the last one opens the first shuffle round.
    function submitReencrypt(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        Point[2] calldata holeH1,
        Point[2] calldata holeH2,
        ReencProof calldata holeProof
    ) external {
        Hand storage h = t.hand;
        if (h.state != HandState.Redeal || h.redeal.step != RedealStep.Reencrypt) {
            revert ITrustPoker.WrongState();
        }
        uint8 i = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(i);
        if (h.pendingMask & b == 0) {
            if (h.obligedMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
            revert ITrustPoker.NotObligated();
        }
        _reencrypt(t, deps, i, holeH1, holeH2, holeProof);
        h.pendingMask &= ~b;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.HolesReencrypted(tableId, t.handId, h.roster[i], h.deckGen, holeH1, holeH2);
        if (h.pendingMask == 0) _enterRound(t, tableId, 0);
    }

    /// @notice The caller's round: a shuffle round under the new key with the deck chain from
    ///         `D0` (step 2). The last round stores the candidates and opens the first pass of the
    ///         exclusion.
    function submitRedeal(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) external {
        uint8 i = _shuffler(t);
        t.hand.deckChain = _verifyRound(t, deps, tableId, i, deckIn, deckOut, proof);
        _afterRound(t, deps, tableId, deckOut);
    }

    /// @notice Roster index of the caller, who must shuffle the current round.
    function _shuffler(Table storage t) private view returns (uint8 i) {
        Hand storage h = t.hand;
        if (h.state != HandState.Redeal || h.redeal.step != RedealStep.Shuffle) {
            revert ITrustPoker.WrongState();
        }
        i = HandOps.rosterIndex(t, msg.sender);
        if (h.pendingMask != HandOps.bit(i)) revert ITrustPoker.NotYourTurn();
    }

    function _verifyRound(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8 i,
        Point[104] calldata deckIn,
        Point[104] calldata deckOut,
        bytes calldata proof
    ) private view returns (bytes32) {
        Hand storage h = t.hand;
        return KeyOps.verifyRound(
            deps, _shuffleCtx(t, tableId, i), G1.load(h.J), h.deckChain, deckIn, deckOut, proof
        );
    }

    /// @notice Announces the round; the next shuffler's round follows, or after the last one the
    ///         candidates are stored and the first pass of the exclusion opens.
    function _afterRound(Table storage t, Deps memory deps, uint256 tableId, Point[104] calldata deckOut)
        private
    {
        Hand storage h = t.hand;
        Redeal storage r = h.redeal;
        uint8 round = r.round;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.RedealRound(tableId, t.handId, round, h.deckGen, deckOut);
        if (round + 1 < HandOps.count(h.holders)) {
            _enterRound(t, tableId, round + 1);
            return;
        }
        uint256 k = 5 + 2 * HandOps.count(h.holders);
        for (uint256 j; j < k; ++j) {
            G1.storeCd(r.candC1[j], deckOut[2 * j]);
            G1.storeCd(r.candC2[j], deckOut[2 * j + 1]);
        }
        _startPass(t, deps, tableId, 0);
    }

    function _shuffleCtx(Table storage t, uint256 tableId, uint8 i) private view returns (bytes32) {
        uint8 seat = t.hand.roster[i];
        return Ctx.compute(Ctx.DOMAIN_SHUFFLE, tableId, t.handId, seat, t.seats[seat].owner);
    }

    /// @notice Verifies (§2.5) and stores the re-encryption of roster index `i`'s hole cards: the
    ///         statement's key is the seat's full key `Q_i`; `c1` and `R = c2 − acc` (the other
    ///         participants' shares from `DealHole`) come from the hand's first deck.
    function _reencrypt(
        Table storage t,
        Deps memory deps,
        uint8 i,
        Point[2] calldata H1,
        Point[2] calldata H2,
        ReencProof calldata proof
    ) private {
        Hand storage h = t.hand;
        uint256 n = h.n;
        Point[2] memory c1;
        Point[2] memory R;
        for (uint256 k; k < 2; ++k) {
            CardSlot storage c = h.cards[i + k * n];
            c1[k] = G1.load(c.c1);
            R[k] = G1.sub(G1.load(c.c2), G1.load(c.acc));
        }
        bool ok;
        try ISigmaVerifier(deps.sigma)
            .verifyReencrypt(
                KeyOps.fullKey(h.pk[i], h.bpk[i], h.resilient), G1.load(h.J), c1, R, H1, H2, proof
            ) returns (
            bool v
        ) {
            ok = v;
        } catch {}
        if (!ok) revert ITrustPoker.InvalidProof();
        Reenc storage e = h.redeal.reenc[i];
        for (uint256 k; k < 2; ++k) {
            G1.storeCd(e.h1[k], H1[k]);
            G1.storeCd(e.h2[k], H2[k]);
        }
    }

    // ------------------------------------------------------------------ exclusion (section 9.3)

    /// @notice Empty board positions: the community cards still needed.
    function _needed(Hand storage h) private view returns (uint256 needed) {
        uint8[5] memory board = h.board;
        for (uint256 p; p < 5; ++p) {
            if (board[p] == 0) ++needed;
        }
    }

    /// @notice Opens a pass from candidate `start`: as many candidates as are still needed beyond
    ///         the clean ones; every holder owes its blinds.
    function _startPass(Table storage t, Deps memory deps, uint256 tableId, uint256 start) private {
        Hand storage h = t.hand;
        Redeal storage r = h.redeal;
        uint256 end = start + _needed(h) - _count32(r.cleanMask);
        if (end > 5 + 2 * HandOps.count(h.holders)) {
            // Unreachable: the candidates are distinct cards, so at most one per target is burned.
            SettlementLib.voidHand(t, deps, tableId, HandOutcome.ProtocolFault);
            return;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        r.passStart = uint8(start);
        // forge-lint: disable-next-line(unsafe-typecast)
        r.passEnd = uint8(end);
        for (uint256 k = start; k < end; ++k) {
            r.blindMask[k] = 0;
            r.openMask[k] = 0;
        }
        _openStep(t, tableId, RedealStep.Blind);
    }

    function _openStep(Table storage t, uint256 tableId, RedealStep step) private {
        Hand storage h = t.hand;
        h.redeal.step = step;
        uint16 holders = h.holders;
        h.obligedMask = holders;
        h.pendingMask = holders;
        HandOps.arm(t, tableId, t.params.timeouts.reveal);
    }

    /// @notice Working data of a blind or open submission.
    struct Pass {
        uint8 i; // roster index of the submitter
        uint256 start; // passStart
        uint256 end; // passEnd
        uint256 nt; // targets
        uint32 seen; // candidates of this submission
    }

    /// @notice The caller's roster index, checked to owe the current step `step`, and the pass.
    function _pass(Table storage t, RedealStep step, uint8[] calldata candidates, uint256 entries)
        private
        view
        returns (Pass memory p)
    {
        Hand storage h = t.hand;
        Redeal storage r = h.redeal;
        if (h.state != HandState.Redeal || r.step != step) revert ITrustPoker.WrongState();
        p.i = HandOps.rosterIndex(t, msg.sender);
        uint16 b = HandOps.bit(p.i);
        if (h.pendingMask & b == 0) {
            if (h.obligedMask & b != 0) revert ITrustPoker.AlreadyFulfilled();
            revert ITrustPoker.NotObligated();
        }
        p.start = r.passStart;
        p.end = r.passEnd;
        p.nt = 2 * HandOps.count(h.holders) + 5 - _needed(h);
        uint256 q = candidates.length;
        if (q == 0 || entries != q * p.nt) revert ITrustPoker.BadCardSet();
        uint16[21] storage done = step == RedealStep.Blind ? r.blindMask : r.openMask;
        for (uint256 j; j < q; ++j) {
            uint256 k = candidates[j];
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32 kb = k < 32 ? uint32(1 << k) : 0;
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (k < p.start || k >= p.end || p.seen & kb != 0 || done[k] & b != 0) {
                revert ITrustPoker.BadCardSet();
            }
            p.seen |= kb;
        }
    }

    /// @notice Marks the submitter's candidates done in `done`; its obligation is fulfilled once it
    ///         covered the whole pass. Returns true when no holder owes the step any more.
    function _markDone(Hand storage h, uint16[21] storage done, Pass memory p) private returns (bool) {
        uint16 b = HandOps.bit(p.i);
        bool all = true;
        for (uint256 k = p.start; k < p.end; ++k) {
            uint16 d = done[k];
            if ((p.seen >> k) & 1 != 0) {
                d |= b;
                done[k] = d;
            }
            if (d & b == 0) all = false;
        }
        if (!all) return false;
        uint16 pending = h.pendingMask & ~b;
        h.pendingMask = pending;
        return pending == 0;
    }

    /// @notice The targets' ciphertexts: the holders' re-encrypted hole cards, then `(O, M_b)` for
    ///         every card on the board.
    function _targets(Hand storage h, uint256 nt)
        private
        view
        returns (Point[] memory T1, Point[] memory T2)
    {
        T1 = new Point[](nt);
        T2 = new Point[](nt);
        uint16 holders = h.holders;
        uint256 x;
        for (uint256 i; holders >> i != 0; ++i) {
            if ((holders >> i) & 1 == 0) continue;
            Reenc storage e = h.redeal.reenc[i];
            for (uint256 k; k < 2; ++k) {
                T1[x] = G1.load(e.h1[k]);
                T2[x] = G1.load(e.h2[k]);
                ++x;
            }
        }
        uint256 n = h.n;
        uint8[5] memory board = h.board;
        for (uint256 pos; pos < 5; ++pos) {
            if (board[pos] == 0) continue;
            // T1 stays O.
            T2[x++] = ShareOps.plaintext(h.cards[HandOps.communityIndex(n, pos)]);
        }
    }

    /// @notice Blinded differences of the caller (§9.3 step 1) for `candidates` of the pass, each with
    ///         every target, candidate-major, with one blinding proof (§2.8).
    function submitBlinds(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8[] calldata candidates,
        Point[] calldata b1,
        Point[] calldata b2,
        BlindProof calldata proof
    ) external {
        Pass memory p = _pass(t, RedealStep.Blind, candidates, b1.length);
        if (b2.length != b1.length) revert ITrustPoker.BadCardSet();
        Hand storage h = t.hand;
        _verifyBlinds(h, deps, candidates, p.nt, b1, b2, proof);
        _addBlinds(h.redeal, candidates, p, b1, b2);
        bool stepDone = _markDone(h, h.redeal.blindMask, p);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.Blinded(tableId, t.handId, h.roster[p.i], candidates, b1, b2);
        if (stepDone) _openStep(t, tableId, RedealStep.Open);
    }

    function _verifyBlinds(
        Hand storage h,
        Deps memory deps,
        uint8[] calldata candidates,
        uint256 nt,
        Point[] calldata b1,
        Point[] calldata b2,
        BlindProof calldata proof
    ) private view {
        (Point[] memory D1, Point[] memory D2) = _differences(h, candidates, nt);
        bool ok;
        try ISigmaVerifier(deps.sigma).verifyBlinds(D1, D2, b1, b2, proof) returns (bool v) {
            ok = v;
        } catch {}
        if (!ok) revert ITrustPoker.InvalidProof();
    }

    /// @notice `Δ = Y_k − T_t` (both components) for every target of `candidates`, candidate-major.
    function _differences(Hand storage h, uint8[] calldata candidates, uint256 nt)
        private
        view
        returns (Point[] memory D1, Point[] memory D2)
    {
        (Point[] memory T1, Point[] memory T2) = _targets(h, nt);
        Redeal storage r = h.redeal;
        uint256 q = candidates.length;
        D1 = new Point[](q * nt);
        D2 = new Point[](q * nt);
        for (uint256 j; j < q; ++j) {
            uint256 k = candidates[j];
            Point memory c1 = G1.load(r.candC1[k]);
            Point memory c2 = G1.load(r.candC2[k]);
            for (uint256 x; x < nt; ++x) {
                D1[j * nt + x] = G1.sub(c1, T1[x]);
                D2[j * nt + x] = G1.sub(c2, T2[x]);
            }
        }
    }

    /// @notice Adds the blinds to the pairs' sums; the first holder to blind a candidate in the
    ///         pass overwrites its pairs.
    function _addBlinds(
        Redeal storage r,
        uint8[] calldata candidates,
        Pass memory p,
        Point[] calldata b1,
        Point[] calldata b2
    ) private {
        uint256 nt = p.nt;
        for (uint256 j; j < candidates.length; ++j) {
            uint256 k = candidates[j];
            bool first = r.blindMask[k] == 0;
            uint256 base = (k - p.start) * nt;
            for (uint256 x; x < nt; ++x) {
                PetPair storage pair = r.pairs[base + x];
                uint256 e = j * nt + x;
                if (first) {
                    G1.storeCd(pair.s1, b1[e]);
                    G1.storeCd(pair.z, b2[e]);
                } else {
                    G1.store(pair.s1, G1.add(G1.load(pair.s1), b1[e]));
                    G1.store(pair.z, G1.add(G1.load(pair.z), b2[e]));
                }
            }
        }
    }

    /// @notice Openings of the caller (§9.3 step 2): `e = sk·S1` for every target of `candidates`,
    ///         candidate-major, with one share proof (§2.3, `P = pk_i`). When the last holder opens
    ///         a candidate, a pair with `Z = O` burns it, otherwise it is clean; after the pass the
    ///         clean candidates are installed, or the next pass opens.
    function submitOpenings(
        Table storage t,
        Deps memory deps,
        uint256 tableId,
        uint8[] calldata candidates,
        Point[] calldata e,
        DleqProof calldata proof
    ) external {
        Pass memory p = _pass(t, RedealStep.Open, candidates, e.length);
        Hand storage h = t.hand;
        _verifyOpenings(h, deps, candidates, p, e, proof);
        _subtractOpenings(h, candidates, p, e);
        bool stepDone = _markDone(h, h.redeal.openMask, p);
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.Opened(tableId, t.handId, h.roster[p.i], candidates, e);
        if (!stepDone) return;
        Redeal storage r = h.redeal;
        uint32 clean = r.cleanMask;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ITrustPoker.PassTested(tableId, t.handId, r.passStart, r.passEnd, clean);
        if (_count32(clean) >= _needed(h)) _install(t, tableId);
        else _startPass(t, deps, tableId, p.end);
    }

    function _verifyOpenings(
        Hand storage h,
        Deps memory deps,
        uint8[] calldata candidates,
        Pass memory p,
        Point[] calldata e,
        DleqProof calldata proof
    ) private view {
        Redeal storage r = h.redeal;
        uint256 nt = p.nt;
        Point[] memory s1 = new Point[](e.length);
        for (uint256 j; j < candidates.length; ++j) {
            uint256 base = (candidates[j] - p.start) * nt;
            for (uint256 x; x < nt; ++x) {
                s1[j * nt + x] = G1.load(r.pairs[base + x].s1);
            }
        }
        bool ok;
        Point memory q = KeyOps.fullKey(h.pk[p.i], h.bpk[p.i], h.resilient);
        try ISigmaVerifier(deps.sigma).verifyShares(q, s1, e, proof) returns (bool v) {
            ok = v;
        } catch {}
        if (!ok) revert ITrustPoker.InvalidProof();
    }

    /// @notice `Z −= e` for every pair of `candidates`; the last holder to open a candidate decides
    ///         it: burned if some `Z = O`, clean otherwise.
    function _subtractOpenings(Hand storage h, uint8[] calldata candidates, Pass memory p, Point[] calldata e)
        private
    {
        Redeal storage r = h.redeal;
        uint256 nt = p.nt;
        uint16 last = h.holders & ~HandOps.bit(p.i);
        for (uint256 j; j < candidates.length; ++j) {
            uint256 k = candidates[j];
            bool deciding = r.openMask[k] == last;
            bool burned = false;
            uint256 base = (k - p.start) * nt;
            for (uint256 x; x < nt; ++x) {
                PetPair storage pair = r.pairs[base + x];
                Point memory z = G1.sub(G1.load(pair.z), e[j * nt + x]);
                G1.store(pair.z, z);
                if (G1.isZero(z)) burned = true;
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            if (deciding && !burned) r.cleanMask |= uint32(1 << k);
        }
    }

    /// @notice The clean candidates, in candidate order, become the community cards of the empty
    ///         board positions, in board order, with empty accumulators; the hand resumes: `Runout`
    ///         if betting is closed, otherwise `Reveal` of the current street (section 9.3).
    function _install(Table storage t, uint256 tableId) private {
        Hand storage h = t.hand;
        Redeal storage r = h.redeal;
        uint256 n = h.n;
        uint64 handId = t.handId;
        uint32 clean = r.cleanMask;
        uint8[5] memory board = h.board;
        uint256 k;
        for (uint256 pos; pos < 5; ++pos) {
            if (board[pos] != 0) continue;
            while ((clean >> k) & 1 == 0) ++k;
            CardSlot storage c = h.cards[HandOps.communityIndex(n, pos)];
            G1.copy(c.c1, r.candC1[k]);
            G1.copy(c.c2, r.candC2[k]);
            c.tag = handId;
            c.mask = 0;
            c.cardId = 0;
            c.recMask = 0;
            c.partMask = 0;
            ++k;
        }
        r.step = RedealStep.None;
        if (HandOps.bettingClosed(h, HandOps.contenders(h))) {
            h.runoutHands = false;
            HandOps.enterShareState(t, tableId, HandState.Runout);
        } else {
            HandOps.enterShareState(t, tableId, HandState.Reveal);
        }
    }

    function _count32(uint32 m) private pure returns (uint256 c) {
        while (m != 0) {
            m &= m - 1;
            ++c;
        }
    }

    // ------------------------------------------------------------------ view

    /// @notice The exclusion of the current hand's new deck; empty arrays outside `Redeal`.
    function redealView(Table storage t) external view returns (RedealView memory v) {
        Hand storage h = t.hand;
        Redeal storage r = h.redeal;
        v.deckGen = h.deckGen;
        if (h.state != HandState.Redeal) return v;
        RedealStep step = r.step;
        uint16 holders = h.holders;
        uint256 m = HandOps.count(holders);
        uint256 nt = 2 * m + 5 - _needed(h);
        v.step = step;
        v.holders = holders;
        // forge-lint: disable-next-line(unsafe-typecast)
        v.targets = uint8(nt);
        v.passStart = r.passStart;
        v.passEnd = r.passEnd;
        v.cleanMask = r.cleanMask;
        // Hole re-encryptions submitted so far (all of them after step 1).
        uint16 pending = step == RedealStep.Reencrypt ? h.pendingMask : 0;
        v.holeH1 = new Point[](2 * m);
        v.holeH2 = new Point[](2 * m);
        for (uint256 j; j < m; ++j) {
            uint8 i = HandOps.nth(holders, j);
            if (pending & HandOps.bit(i) != 0) continue;
            Reenc storage e = r.reenc[i];
            for (uint256 k; k < 2; ++k) {
                v.holeH1[2 * j + k] = G1.load(e.h1[k]);
                v.holeH2[2 * j + k] = G1.load(e.h2[k]);
            }
        }
        if (step == RedealStep.Reencrypt || step == RedealStep.Shuffle) return v;
        uint256 kc = 5 + 2 * m;
        v.candC1 = new Point[](kc);
        v.candC2 = new Point[](kc);
        for (uint256 k; k < kc; ++k) {
            v.candC1[k] = G1.load(r.candC1[k]);
            v.candC2[k] = G1.load(r.candC2[k]);
        }
        uint256 start = r.passStart;
        uint256 pairs = (r.passEnd - start) * nt;
        v.pairS1 = new Point[](pairs);
        v.pairZ = new Point[](pairs);
        for (uint256 x; x < pairs; ++x) {
            // Pairs of a candidate nobody blinded yet hold an earlier pass's sums: shown as O.
            if (r.blindMask[start + x / nt] == 0) continue;
            v.pairS1[x] = G1.load(r.pairs[x].s1);
            v.pairZ[x] = G1.load(r.pairs[x].z);
        }
    }
}
