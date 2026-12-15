// SPDX-License-Identifier: MIT OR Apache-2.0
// Which sounds a table update calls for (CLIENT.md §4 "Sounds"). Pure: compares consecutive
// snapshots of the table on screen. The first snapshot of a table only sets the baseline, so
// opening a table never replays what already happened.
import type { TableSnapshot } from '../../model/snapshot';
import { Action, HandState, NONE } from '../../model/types';
import type { Cue } from '../sfx';

/** At most this many betting actions are voiced per update (a slow RPC can deliver several at once). */
export const MAX_ACTION_CUES = 3;
/** Seconds left on the viewer's own action deadline when the warning sounds. */
export const HURRY_AT = 10;

/** Hole cards are on the table (face down or up). */
const dealt = (st: HandState) => st >= HandState.DealHole && st !== HandState.Settle;
const boardCount = (b: readonly number[]) => b.filter((c) => c > 0).length;

/** Identifies the viewer's current decision (null: not the viewer's turn). */
export function myTurnKey(s: Pick<TableSnapshot, 'hand' | 'mySeat'>): string | null {
  const h = s.hand;
  if (s.mySeat === null || h.state !== HandState.Bet || h.toAct === NONE) return null;
  if (h.players[h.toAct]?.seat !== s.mySeat) return null;
  return `${h.handId}:${h.street}:${h.toAct}:${h.currentBet}`;
}

const actionsOf = (s: TableSnapshot, handId: bigint) => s.events.filter((e) => e.type === 'ActionTaken' && e.handId === handId);

export class TableSoundTracker {
  private prev: TableSnapshot | null = null;
  /** Hand whose result was last voiced (a result can be hidden and shown again). */
  private resultHand: bigint | null = null;
  /** Decision the deadline warning was given for. */
  private hurried: string | null = null;

  /** Sounds for the change from the previous snapshot to `cur`, in the order they happened. */
  update(cur: TableSnapshot): Cue[] {
    const prev = this.prev;
    this.prev = cur;
    if (!prev || prev.tableId !== cur.tableId) {
      this.resultHand = cur.result?.handId ?? null;
      this.hurried = null;
      return [];
    }
    const out: Cue[] = [];
    const same = prev.hand.handId === cur.hand.handId;

    if (dealt(cur.hand.state) && !(same && dealt(prev.hand.state))) out.push('deal');

    const handId = cur.hand.handId;
    const fresh = actionsOf(cur, handId).slice(actionsOf(prev, handId).length).slice(-MAX_ACTION_CUES);
    for (const e of fresh) {
      if (e.type !== 'ActionTaken') continue;
      if (e.action === Action.Fold) out.push('fold');
      else if (e.action === Action.Check) out.push('check');
      else if (cur.hand.players.find((p) => p.seat === e.seat)?.allIn) out.push('allIn');
      else out.push(e.action === Action.Call ? 'call' : 'raise');
    }

    if (same) for (let k = boardCount(cur.hand.board) - boardCount(prev.hand.board); k > 0; k--) out.push('card');

    const r = cur.result;
    if (r && r.handId !== this.resultHand) {
      this.resultHand = r.handId;
      const me = r.mySeat !== undefined ? r.mySeat : cur.mySeat;
      if (me !== null && r.awards.some((a) => a.winners.includes(me))) out.push('win');
      else if (r.awards.some((a) => a.winners.length > 0)) out.push('pot');
    }

    const turn = myTurnKey(cur);
    if (turn !== null && turn !== myTurnKey(prev)) out.push('turn');
    return out;
  }

  /**
   * The deadline warning, checked on a timer while the viewer is to act: once per decision, when
   * `HURRY_AT` seconds or less are left and no action of the viewer is on its way.
   */
  hurry(now: number): Cue[] {
    const s = this.prev;
    if (!s) return [];
    const key = myTurnKey(s);
    const acting = s.pending?.label === 'act' || s.pending?.label === 'fold';
    if (key === null || key === this.hurried || acting) return [];
    const left = Number(s.hand.deadline) - now;
    if (left > HURRY_AT || left <= 0) return [];
    this.hurried = key;
    return ['hurry'];
  }
}
