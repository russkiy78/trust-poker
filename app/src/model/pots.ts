// SPDX-License-Identifier: MIT OR Apache-2.0
// Pot levels for display, per PROTOCOL.md §10.2 and §10.4. The contract only exposes the total
// (`HandView.pot`); the client derives main and side pots from the per-player contributions.

export interface PotInput {
  seat: number;
  /** Chips the player put in so far (or only the collected part, see `collectedPots`). */
  amount: bigint;
  folded: boolean;
}

export interface PotLevel {
  /** Contribution cap of the level. */
  cap: bigint;
  amount: bigint;
  /** Non-folded seats with a contribution of at least the cap. */
  eligible: number[];
}

/**
 * Levels are the distinct contributions of non-folded players, ascending. Every participant pays
 * into each level up to its cap; chips of a folded player above the highest level go into the
 * highest level; `deadMoney` is an ownerless contribution to the lowest level.
 */
export function potLevels(players: readonly PotInput[], deadMoney: bigint = 0n): PotLevel[] {
  const live = players.filter((p) => !p.folded && p.amount > 0n);
  const caps = [...new Set(live.map((p) => p.amount))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const total = players.reduce((s, p) => s + p.amount, 0n) + deadMoney;
  if (caps.length === 0) {
    if (total === 0n) return [];
    const eligible = players.filter((p) => !p.folded).map((p) => p.seat);
    return [{ cap: 0n, amount: total, eligible }];
  }
  const levels: PotLevel[] = [];
  let prev = 0n;
  for (const cap of caps) {
    let amount = 0n;
    for (const p of players) {
      const hi = p.amount < cap ? p.amount : cap;
      const lo = p.amount < prev ? p.amount : prev;
      amount += hi - lo;
    }
    levels.push({ cap, amount, eligible: live.filter((p) => p.amount >= cap).map((p) => p.seat) });
    prev = cap;
  }
  const top = levels[levels.length - 1]!;
  for (const p of players) if (p.folded && p.amount > prev) top.amount += p.amount - prev;
  levels[0]!.amount += deadMoney;
  return levels;
}

export interface DisplayPots {
  /** Contested pots: main pot first, then side pots. */
  pots: PotLevel[];
  /** Chips in levels with a single eligible player: an uncalled bet that returns to them. */
  returned: { seat: number; amount: bigint } | null;
}

/** Splits levels into contested pots and an uncalled remainder (§10.2: a single-eligible level returns). */
export function displayPots(levels: readonly PotLevel[]): DisplayPots {
  const pots: PotLevel[] = [];
  let seat = -1;
  let back = 0n;
  for (const l of levels) {
    if (l.eligible.length === 1 && pots.length > 0) {
      seat = l.eligible[0]!;
      back += l.amount;
    } else pots.push({ ...l, eligible: [...l.eligible] });
  }
  return { pots, returned: seat >= 0 ? { seat, amount: back } : null };
}
