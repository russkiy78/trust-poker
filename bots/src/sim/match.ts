// SPDX-License-Identifier: MIT OR Apache-2.0
// Strategy tournaments on the off-chain simulator (./holdem.ts), for comparing the bots' playing
// strength (`node bots/cli.mjs sim`). Duplicate format to cut the luck of the cards: every deal is
// played n times with the line-up rotated one seat each time, so every strategy plays every seat's
// cards against the same board. Stacks start at `stackBB` big blinds every hand (a cash game
// with top-ups, as the bots play). Result per strategy: big blinds won per 100 hands with a 95 %
// confidence interval over the deals.
import { playHand } from './holdem';
import { newStrategy, type Strategy, type StrategyName } from '../policy/strategy';
import { seededRng } from '../policy/random';

export interface MatchOptions {
  /** The line-up, one strategy per seat (2..9 seats; a name may repeat). */
  players: readonly StrategyName[];
  /** Deals; each is played once per seat rotation. */
  deals: number;
  seed: number;
  stackBB?: number;
  smallBlind?: bigint;
  bigBlind?: bigint;
  onDeal?: (done: number) => void;
}

export interface MatchRow {
  strategy: StrategyName;
  /** Hands played by this strategy (seats × rotations × deals). */
  hands: number;
  /** Chips won (+) or lost (−). */
  net: bigint;
  bbPer100: number;
  /** Half-width of the 95 % confidence interval of bbPer100. */
  ci95: number;
}

export interface MatchResult {
  rows: MatchRow[];
  /** Hands dealt in all. */
  hands: number;
  showdowns: number;
}

function shuffled(rng: () => number): number[] {
  const d = Array.from({ length: 52 }, (_, i) => i + 1);
  for (let i = 51; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [d[i], d[j]] = [d[j]!, d[i]!];
  }
  return d;
}

export function runMatch(o: MatchOptions): MatchResult {
  const n = o.players.length;
  if (n < 2 || n > 9) throw new Error(`runMatch: ${n} players (2..9)`);
  const sbChips = o.smallBlind ?? 10n;
  const bbChips = o.bigBlind ?? 20n;
  const stack = bbChips * BigInt(o.stackBB ?? 100);
  const names = [...new Set(o.players)];
  const seatsOf = new Map(names.map((x) => [x, o.players.filter((p) => p === x).length]));
  const perDeal = new Map(names.map((x) => [x, [] as number[]]));
  const net = new Map(names.map((x) => [x, 0n]));
  // One instance per strategy name and match: a learning strategy starts with an empty book.
  const instances = new Map<StrategyName, Strategy>(names.map((x) => [x, newStrategy(x)]));
  const learners = [...instances.values()].filter((x) => x.observe);
  const deckRng = seededRng(o.seed);
  let hands = 0;
  let showdowns = 0;
  for (let d = 0; d < o.deals; d++) {
    const deck = shuffled(deckRng);
    const dealNet = new Map(names.map((x) => [x, 0n]));
    for (let rot = 0; rot < n; rot++) {
      const members = [...Array(n).keys()].map((i) => (i + rot) % n);
      const lineup = members.map((k) => o.players[k]!);
      const r = playHand({
        seats: members.map((k) => ({ strategy: instances.get(o.players[k]!)!, stack, id: `${o.players[k]}#${k}` })),
        key: `${o.seed}/${d}/${rot}`,
        button: d % n,
        smallBlind: sbChips,
        bigBlind: bbChips,
        deck,
        rng: seededRng((o.seed * 1_000_003 + d * 31 + rot) >>> 0),
      });
      hands++;
      if (r.showdown) showdowns++;
      for (const x of learners) x.observe!(r.record);
      lineup.forEach((name, i) => dealNet.set(name, dealNet.get(name)! + r.delta[i]!));
    }
    for (const x of names) {
      const v = dealNet.get(x)!;
      net.set(x, net.get(x)! + v);
      // Big blinds per hand in this deal (n rotations × the seats this strategy holds).
      perDeal.get(x)!.push(Number(v) / Number(bbChips) / (n * seatsOf.get(x)!));
    }
    o.onDeal?.(d + 1);
  }
  const rows = names.map((x): MatchRow => {
    const xs = perDeal.get(x)!;
    const mean = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    const variance = xs.length > 1 ? xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1) : 0;
    return { strategy: x, hands: o.deals * n * seatsOf.get(x)!, net: net.get(x)!, bbPer100: mean * 100, ci95: (1.96 * Math.sqrt(variance / Math.max(1, xs.length))) * 100 };
  });
  rows.sort((a, b) => b.bbPer100 - a.bbPer100);
  return { rows, hands, showdowns };
}
