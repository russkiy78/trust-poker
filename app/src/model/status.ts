// SPDX-License-Identifier: UNLICENSED
// Background protocol status for the table header (CLIENT.md §4: "dealing…", "shuffling (n/m)…").
// Derived from `handView()` and `obligations()` only, plus the local prover state.
import type { LocalWork, TableSnapshot } from './snapshot';
import { HandState, NONE, ObligationKind, RedealStep, Street, type Obligation } from './types';

export type Phase =
  | 'waiting'
  | 'keys'
  | 'shuffle'
  | 'deal'
  | 'betting'
  | 'reveal'
  | 'runoutBoard'
  | 'runoutHands'
  | 'showdown'
  /**
   * PROTOCOL §8.11: a resilient hand recovers a seat that missed a reveal: the others open its
   * board cards with their escrow shares, in their phase, beside their own shares.
   */
  | 'recovery'
  /**
   * PROTOCOL §9.2 step 1: every player that holds the new deck (folded ones too) prepares its
   * hole cards for it after a missed reveal.
   */
  | 'redealPrepare'
  /** PROTOCOL §9.2 step 2: the players left in the pot shuffle the new deck. */
  | 'redeal'
  /** PROTOCOL §9.3: every holder checks the new deck against the cards in play. */
  | 'redealCheck'
  | 'settle';

export interface ProtocolStatus {
  phase: Phase;
  street: Street;
  /** Shuffle round 1..n (a new deck's: 1..shufflers), or fulfilled obligations so far. */
  step: number;
  /** n for shuffle (a new deck's shufflers: the players left in the pot), number of obligations otherwise. */
  of: number;
  /** Seat that holds the obligation when there is exactly one (shuffler, player to act). */
  seat: number | null;
  /** This device is producing a proof for the step. */
  mine: boolean;
  /** PROTOCOL §6.11: the contender drawn to reveal last, once drawn. */
  designated: number | null;
  /** PROTOCOL §8.11: the seat whose board cards the others open (a resilient hand). */
  recovered: number | null;
  deadline: bigint;
  work: LocalWork | null;
}

const count = (obs: readonly Obligation[], kinds: readonly ObligationKind[]) => {
  const xs = obs.filter((o) => kinds.includes(o.kind));
  return { done: xs.filter((o) => o.fulfilled).length, total: xs.length, xs };
};

export function protocolStatus(s: Pick<TableSnapshot, 'hand' | 'obligations' | 'mySeat' | 'work'>): ProtocolStatus {
  const { hand, obligations, mySeat, work } = s;
  const base: ProtocolStatus = {
    phase: 'waiting',
    street: hand.street,
    step: 0,
    of: 0,
    seat: null,
    mine: false,
    designated: hand.designating && hand.designatedSeat !== NONE ? hand.designatedSeat : null,
    recovered: hand.recoveredSeat !== NONE ? hand.recoveredSeat : null,
    deadline: hand.deadline,
    work,
  };
  const mineOpen = (kinds: readonly ObligationKind[]) =>
    obligations.some((o) => kinds.includes(o.kind) && o.seat === mySeat && !o.fulfilled);
  // A recovery runs in Reveal or Runout step 1 while a helper still owes its shares (§8.11).
  const recovery = obligations.filter((o) => o.kind === ObligationKind.Recovery);
  if (base.recovered !== null && recovery.some((o) => !o.fulfilled)) {
    const kinds = [ObligationKind.Recovery, ObligationKind.StreetShares, ObligationKind.RunoutShares, ObligationKind.Release];
    const c = count(obligations, kinds);
    return { ...base, phase: 'recovery', step: c.done, of: c.total, mine: mineOpen(kinds) };
  }
  switch (hand.state) {
    case HandState.Idle:
      return base;
    case HandState.KeyGen: {
      const c = count(obligations, [ObligationKind.Key]);
      return { ...base, phase: 'keys', step: c.done, of: c.total, mine: mineOpen([ObligationKind.Key]) };
    }
    case HandState.Shuffle: {
      const seat = hand.players[hand.shuffleRound]?.seat ?? null;
      return { ...base, phase: 'shuffle', step: hand.shuffleRound + 1, of: hand.n, seat, mine: seat !== null && seat === mySeat };
    }
    case HandState.DealHole: {
      const c = count(obligations, [ObligationKind.HoleShares]);
      return { ...base, phase: 'deal', step: c.done, of: c.total, mine: mineOpen([ObligationKind.HoleShares]) };
    }
    case HandState.Bet: {
      const seat = hand.toAct !== NONE ? (hand.players[hand.toAct]?.seat ?? null) : null;
      return { ...base, phase: 'betting', seat, mine: seat !== null && seat === mySeat };
    }
    case HandState.Reveal: {
      const c = count(obligations, [ObligationKind.StreetShares, ObligationKind.Release]);
      return { ...base, phase: 'reveal', step: c.done, of: c.total, mine: mineOpen([ObligationKind.StreetShares, ObligationKind.Release]) };
    }
    case HandState.Runout: {
      const c = count(obligations, [ObligationKind.RunoutShares, ObligationKind.Release]);
      return {
        ...base,
        phase: hand.runoutStep === 2 ? 'runoutHands' : 'runoutBoard',
        step: c.done,
        of: c.total,
        mine: mineOpen([ObligationKind.RunoutShares, ObligationKind.Release]),
      };
    }
    case HandState.Showdown: {
      const c = count(obligations, [ObligationKind.ShowdownReveal]);
      return { ...base, phase: 'showdown', step: c.done, of: c.total, mine: mineOpen([ObligationKind.ShowdownReveal]) };
    }
    case HandState.Settle:
      return { ...base, phase: 'settle' };
    case HandState.Redeal: {
      if (hand.redealStep === RedealStep.Reencrypt) {
        const c = count(obligations, [ObligationKind.Reencrypt]);
        return { ...base, phase: 'redealPrepare', step: c.done, of: c.total, mine: mineOpen([ObligationKind.Reencrypt]) };
      }
      if (hand.redealStep === RedealStep.Shuffle) {
        // PROTOCOL §9.1: the shufflers are the holders that are not folded.
        const shufflers = hand.players.filter((p) => p.holder && !p.folded);
        const seat = shufflers[hand.redealRound]?.seat ?? null;
        return { ...base, phase: 'redeal', step: hand.redealRound + 1, of: shufflers.length, seat, mine: seat !== null && seat === mySeat };
      }
      const c = count(obligations, [ObligationKind.Blind, ObligationKind.Open]);
      return { ...base, phase: 'redealCheck', step: c.done, of: c.total, mine: mineOpen([ObligationKind.Blind, ObligationKind.Open]) };
    }
  }
  return base;
}
