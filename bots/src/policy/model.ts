// SPDX-License-Identifier: MIT OR Apache-2.0
// Opponent model: per player (owner address on chain, id in the simulator) counts of public
// betting habits over the hands seen, and a style estimate shrunk toward population averages
// while the sample is small. Only actions everyone at the table sees go in (./history.ts); forced
// timeouts are ignored.
//
//   vpip            put chips in voluntarily before the flop
//   pfr             raised before the flop
//   threeBet        re-raised when facing exactly one raise before the flop
//   foldToPreRaise  folded when facing a raise before the flop
//   aggression      postflop bets and raises / (bets, raises and calls)
//   foldToBet       postflop folds when facing a bet or raise, also per size of the bet faced
//                   (small ≤ ½ pot, medium, big ≥ ⅞ pot after calling): players who decide by pot
//                   odds fold much more to big bets
import { replay, type HandRecord } from './history';

/** Bet-size buckets (fraction of the pot after calling): small, medium, big. */
export const sizeBucket = (f: number): 0 | 1 | 2 => (f <= 0.5 ? 0 : f < 0.875 ? 1 : 2);

export interface PlayerStats {
  hands: number;
  vpip: number;
  pfr: number;
  threeBetOpp: number;
  threeBet: number;
  facedPreRaise: number;
  foldedToPreRaise: number;
  postAggr: number;
  postCalls: number;
  facedBet: number;
  foldedToBet: number;
  /** Per size bucket of the bet faced. */
  facedBySize: [number, number, number];
  foldedBySize: [number, number, number];
}

export interface Style {
  hands: number;
  vpip: number;
  pfr: number;
  threeBet: number;
  foldToPreRaise: number;
  aggression: number;
  foldToBet: number;
  /** foldToBet per size bucket (small, medium, big). */
  foldBySize: readonly [number, number, number];
}

/** A typical small-stakes population; also the style of a player never seen. */
export const POPULATION: Style = { hands: 0, vpip: 0.3, pfr: 0.17, threeBet: 0.07, foldToPreRaise: 0.55, aggression: 0.42, foldToBet: 0.45, foldBySize: [0.35, 0.45, 0.55] };

/** The style's fold rate to a bet of `sizeFrac` (of the pot after calling), between the buckets. */
export function foldRateAt(style: Style, sizeFrac: number): number {
  const [s, m, b] = style.foldBySize;
  if (sizeFrac <= 0.33) return s;
  if (sizeFrac <= 0.66) return s + ((m - s) * (sizeFrac - 0.33)) / 0.33;
  if (sizeFrac <= 1) return m + ((b - m) * (sizeFrac - 0.66)) / 0.34;
  return b;
}

/** Pseudo-observations of the population prior per statistic. */
const PRIOR_WEIGHT = { pre: 12, post: 10 };

const empty = (): PlayerStats => ({ hands: 0, vpip: 0, pfr: 0, threeBetOpp: 0, threeBet: 0, facedPreRaise: 0, foldedToPreRaise: 0, postAggr: 0, postCalls: 0, facedBet: 0, foldedToBet: 0, facedBySize: [0, 0, 0], foldedBySize: [0, 0, 0] });
const shrink = (count: number, opp: number, prior: number, k: number) => (count + prior * k) / (opp + k);
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export class OpponentBook {
  private stats = new Map<string, PlayerStats>();
  private seen = new Set<string>();

  /** Counts the habits shown in a finished hand (once per hand key). */
  observe(r: HandRecord): void {
    if (this.seen.has(r.key)) return;
    if (this.seen.size > 20000) this.seen.clear();
    this.seen.add(r.key);
    const idOf = new Map(r.players.map((p) => [p.seat, p.id]));
    const flags = new Map<number, { vpip: boolean; pfr: boolean }>();
    for (const p of r.players) {
      this.get(p.id).hands++;
      flags.set(p.seat, { vpip: false, pfr: false });
    }
    // Size of the last bet or raise on the current street (what a player facing it faces).
    let street = -1;
    let lastSize = 0;
    for (const c of replay(r)) {
      if (c.rec.street !== street) {
        street = c.rec.street;
        lastSize = 0;
      }
      const facedSize = lastSize;
      if (c.kind === 'bet' || c.kind === 'raise') lastSize = c.sizeFrac;
      if (c.rec.timedOut) continue;
      const id = idOf.get(c.rec.seat);
      if (id === undefined) continue;
      const st = this.get(id);
      const f = flags.get(c.rec.seat)!;
      const facing = c.currentBet > c.streetBefore;
      if (c.rec.street === 0) {
        if (c.kind === 'call' || c.kind === 'raise') f.vpip = true;
        if (c.kind === 'raise') f.pfr = true;
        if (c.raisesBefore === 1) {
          st.threeBetOpp++;
          if (c.kind === 'raise') st.threeBet++;
        }
        if (c.raisesBefore >= 1 && facing) {
          st.facedPreRaise++;
          if (c.kind === 'fold') st.foldedToPreRaise++;
        }
      } else {
        if (c.kind === 'bet' || c.kind === 'raise') st.postAggr++;
        if (c.kind === 'call') st.postCalls++;
        if (facing) {
          st.facedBet++;
          if (c.kind === 'fold') st.foldedToBet++;
          const k = sizeBucket(facedSize);
          st.facedBySize[k]++;
          if (c.kind === 'fold') st.foldedBySize[k]++;
        }
      }
    }
    for (const [seat, f] of flags) {
      const st = this.get(idOf.get(seat)!);
      if (f.vpip) st.vpip++;
      if (f.pfr) st.pfr++;
    }
  }

  /** The estimated style of a player (the population's for a stranger). */
  style(id: string): Style {
    const s = this.stats.get(id);
    if (!s) return POPULATION;
    const k = PRIOR_WEIGHT;
    const foldToBet = shrink(s.foldedToBet, s.facedBet, POPULATION.foldToBet, k.post);
    // Each size bucket shrinks toward the player's overall rate shifted like the population's.
    const bySize = [0, 1, 2].map((i) => clamp01(shrink(s.foldedBySize[i]!, s.facedBySize[i]!, foldToBet + POPULATION.foldBySize[i]! - POPULATION.foldToBet, k.post))) as [number, number, number];
    return {
      hands: s.hands,
      vpip: shrink(s.vpip, s.hands, POPULATION.vpip, k.pre),
      pfr: shrink(s.pfr, s.hands, POPULATION.pfr, k.pre),
      threeBet: shrink(s.threeBet, s.threeBetOpp, POPULATION.threeBet, k.pre),
      foldToPreRaise: shrink(s.foldedToPreRaise, s.facedPreRaise, POPULATION.foldToPreRaise, k.pre),
      aggression: shrink(s.postAggr, s.postAggr + s.postCalls, POPULATION.aggression, k.post),
      foldToBet,
      foldBySize: bySize,
    };
  }

  raw(id: string): Readonly<PlayerStats> | undefined {
    return this.stats.get(id);
  }

  get size(): number {
    return this.stats.size;
  }

  toJSON(): Record<string, PlayerStats> {
    return Object.fromEntries(this.stats);
  }

  static fromJSON(o: Record<string, PlayerStats>): OpponentBook {
    const b = new OpponentBook();
    for (const [id, s] of Object.entries(o)) b.stats.set(id, { ...empty(), ...s, facedBySize: [...(s.facedBySize ?? [0, 0, 0])] as [number, number, number], foldedBySize: [...(s.foldedBySize ?? [0, 0, 0])] as [number, number, number] });
    return b;
  }

  private get(id: string): PlayerStats {
    let s = this.stats.get(id);
    if (!s) {
      s = empty();
      this.stats.set(id, s);
    }
    return s;
  }
}
