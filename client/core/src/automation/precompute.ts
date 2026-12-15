// SPDX-License-Identifier: MIT OR Apache-2.0
// Shuffle rounds prepared ahead of the turn (PROTOCOL §2.4, CLIENT §5a). As soon as a hand's J
// is known, every seat of the roster draws its permutation and re-encryption factors and computes
// the deck-independent part of its round (`prepareShuffle`, about two thirds of the work) in the
// background while the earlier rounds run; in its own round only the deck-dependent part remains.
//
// Rules (CLIENT §5a):
//   - memory only, keyed by (tableId, handId, seat, J) (a new deck of the hand, PROTOCOL §9.2,
//     has another J); a prepared round is handed out once (`take`)
//     and never reused: a retry after a failed send or a new hand draws a new one. Reusing it with
//     another input deck would relate the two outputs (Y − Y' = π(X) − π(X'), THREAT_MODEL risk 19);
//   - once taken, a key is not prepared again in the background (a tombstone until the hand moves
//     on): the snapshot loop keeps calling `prepare` while the round runs, and a second, unused
//     job would queue ahead of the round itself;
//   - dropped when the hand moves on (`retain`, `retainTable`), or on demand;
//   - a failed background job is not retried in the background: `take` starts a fresh one.
// The prover runs one job at a time, so a background preparation delays a share batch of another
// table by at most one preparation.
import type { ShufflePrep } from '../protocol/shuffle';
import type { ChainPoint, HandView, NextHandView } from '../chain/types';
import { HandState, RedealStep } from '../chain/types';
import type { ProveOptions, Prover } from '../prover/types';

/** The deck-independent part of one round, ready for the turn. SECRET. */
export interface PreparedRound {
  prep: ShufflePrep;
  /** Time of the preparation (ms). */
  ms: number;
}

export interface RoundKey {
  tableId: bigint;
  handId: bigint;
  /** The seat that shuffles with it (several seats may share a precomputer: bots, tests). */
  seat: number;
  J: ChainPoint;
  /**
   * Prover priority of the background job: 'low' for a prepared next hand (PROTOCOL §6.10), so it
   * never delays an obligation's job waiting in the same prover.
   */
  priority?: ProveOptions['priority'];
}

const keyOf = (k: RoundKey) => `${k.tableId}:${k.handId}:${k.seat}:${k.J.xHi}:${k.J.xLo}:${k.J.yHi}:${k.J.yLo}`;

export class ShufflePrecomputer {
  private readonly jobs = new Map<string, { key: RoundKey; job: Promise<PreparedRound>; opts: ProveOptions | undefined }>();
  /** Keys whose round was taken (by id): `prepare` ignores them until the hand moves on. */
  private readonly taken = new Map<string, RoundKey>();
  /** Background preparations started and finished (diagnostics). */
  readonly stats = { started: 0, finished: 0, failed: 0 };

  constructor(private readonly prover: Prover) {}

  private start(key: RoundKey, opts: ProveOptions | undefined = key.priority ? { priority: key.priority } : undefined): Promise<PreparedRound> {
    this.stats.started++;
    return (async () => {
      const t0 = performance.now();
      const { result } = await this.prover.run({ kind: 'shufflePrep', J: key.J }, opts);
      if (result.J.xLo !== key.J.xLo || result.J.yLo !== key.J.yLo) throw new Error('shufflePrep: prepared for another J');
      this.stats.finished++;
      return { prep: result, ms: performance.now() - t0 };
    })();
  }

  /** Starts the preparation for `key` in the background unless one exists or it was taken. */
  prepare(key: RoundKey): void {
    const id = keyOf(key);
    if (this.jobs.has(id) || this.taken.has(id)) return;
    const opts: ProveOptions | undefined = key.priority ? { priority: key.priority } : undefined;
    const job = this.start(key, opts);
    // A background failure is reported when the round takes it; keep it from being unhandled.
    job.catch(() => {
      this.stats.failed++;
      if (this.jobs.get(id)?.job === job) this.jobs.delete(id);
    });
    this.jobs.set(id, { key, job, opts });
  }

  /** The prepared round for `key` (awaiting a running job, or preparing now), removed from the cache. */
  async take(key: RoundKey): Promise<PreparedRound> {
    const id = keyOf(key);
    const entry = this.jobs.get(id);
    this.jobs.delete(id);
    this.taken.set(id, key);
    // A round prepared at low priority (the next hand, §6.10) that a round now needs: if its job
    // still waits in the prover's queue, it moves ahead of the other low jobs.
    if (entry?.opts && key.priority !== 'low') entry.opts.priority = 'normal';
    if (entry) {
      try {
        return await entry.job;
      } catch {
        // fall through: prepare a fresh one now
      }
    }
    return this.start(key);
  }

  /** True if a round for `key` is prepared or being prepared. */
  has(key: RoundKey): boolean {
    return this.jobs.has(keyOf(key));
  }

  /** Drops every prepared round except those of the given (tableId, handId) pairs. */
  retain(keep: readonly { tableId: bigint; handId: bigint }[]): void {
    const kept = (k: RoundKey) => keep.some((x) => x.tableId === k.tableId && x.handId === k.handId);
    for (const [id, e] of this.jobs) if (!kept(e.key)) this.jobs.delete(id);
    for (const [id, k] of this.taken) if (!kept(k)) this.taken.delete(id);
  }

  /** Drops the prepared rounds of the table's other hands (the current hand and, if prepared, the next). */
  retainTable(tableId: bigint, ...handIds: bigint[]): void {
    const other = (k: RoundKey) => k.tableId === tableId && !handIds.includes(k.handId);
    for (const [id, e] of this.jobs) if (other(e.key)) this.jobs.delete(id);
    for (const [id, k] of this.taken) if (other(k)) this.taken.delete(id);
  }

  /** Drops the prepared rounds of a table (all hands). */
  dropTable(tableId: bigint): void {
    for (const [id, e] of this.jobs) if (e.key.tableId === tableId) this.jobs.delete(id);
    for (const [id, k] of this.taken) if (k.tableId === tableId) this.taken.delete(id);
  }
}

/**
 * Starts the background preparations of `seats` for this hand (those whose round is still to come)
 * and drops those of other hands of the table. Call it on every snapshot of the table.
 */
export function prepareRounds(
  pre: ShufflePrecomputer,
  hand: HandView,
  tableId: bigint,
  seats: readonly number[],
  next?: NextHandView,
  opts: { startNext?: boolean } = {},
): void {
  // The next hand's rounds are kept whenever a preparation is open (their tombstones too); new ones
  // start only when the caller allows it (the seat owes nothing now).
  const preparing = next && next.handId === hand.handId + 1n ? [next.handId] : [];
  pre.retainTable(tableId, hand.handId, ...preparing);
  for (const seat of seats) {
    const key = roundKeyFor(hand, tableId, seat) ?? (next && opts.startNext !== false ? nextRoundKeyFor(hand, next, tableId, seat) : null);
    if (key) pre.prepare(key);
  }
}

/**
 * Whether `seat` should prepare its round for the next hand's prepared shuffle (PROTOCOL §6.10):
 * the preparation is open for the next hand with unchanged participants, every key is in (`J_next`
 * is set), the deck is not final and the seat's prepared round is still to come. Low priority.
 */
export function nextRoundKeyFor(hand: HandView, next: NextHandView, tableId: bigint, seat: number): RoundKey | null {
  if (next.handId !== hand.handId + 1n || !next.fingerprintMatches || next.ready) return null;
  if (next.keyMask !== (1 << next.n) - 1) return null;
  const round = next.roster.indexOf(seat);
  if (round < 0 || round < next.round) return null;
  return { tableId, handId: next.handId, seat, J: next.J, priority: 'low' };
}

/**
 * Whether `seat` should prepare its round now: the hand is in Shuffle (J is set), the seat is in
 * the roster and its round has not been submitted yet; or the hand makes a new deck (PROTOCOL §9.2,
 * `J` is the new deck's key, set from the re-encryption step on), the seat holds a share of it
 * (folded or not: every holder shuffles, in roster order) and its round is still to come. Returns
 * the key or null.
 */
export function roundKeyFor(hand: HandView, tableId: bigint, seat: number): RoundKey | null {
  if (hand.state === HandState.Redeal) {
    if (hand.redealStep !== RedealStep.Reencrypt && hand.redealStep !== RedealStep.Shuffle) return null;
    const holders = hand.players.filter((p) => p.holder);
    const round = holders.findIndex((p) => p.seat === seat);
    if (round < 0 || (hand.redealStep === RedealStep.Shuffle && round < hand.redealRound)) return null;
    return { tableId, handId: hand.handId, seat, J: hand.J };
  }
  if (hand.state !== HandState.Shuffle) return null;
  const round = hand.players.findIndex((p) => p.seat === seat);
  if (round < 0 || round < hand.shuffleRound) return null;
  return { tableId, handId: hand.handId, seat, J: hand.J };
}

