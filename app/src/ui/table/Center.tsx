// SPDX-License-Identifier: MIT OR Apache-2.0
import type { CardId } from '../../model/cards';
import { evaluate, type HandValue } from '../../model/handEval';
import type { TableSnapshot } from '../../model/snapshot';
import { rosterChangeKind } from '../../model/rosterChange';
import { protocolStatus, type ProtocolStatus } from '../../model/status';
import { HandOutcome, HandState, ObligationKind, SeatStatus } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { useNow } from '../../port/clock';
import { ChipStack } from '../cards/Chips';
import { CardSlot, PlayingCard } from '../cards/PlayingCard';
import { Progress } from '../kit/kit';
import { useLabel } from '../names';
import { usePrefs } from '../prefs';
import { centerPots } from './view';

/**
 * Label of a seat in the hand shown: "You" or a short address. Seats change hands between hands
 * (regression: a finished hand's log named the new occupant "You" and left seats as 0x0000…), so
 * it uses the owners seen while the hand ran, and an empty seat is called by its number.
 */
export function useWho(s: TableSnapshot): (seat: number) => string {
  const { t } = useI18n();
  const label = useLabel();
  const h = s.logHand;
  const idle = s.hand.state === HandState.Idle;
  const me = h ? h.mySeat : idle && s.result === null && s.events.length > 0 ? null : s.mySeat;
  return (seat) => {
    if (seat === me) return t('common.you');
    const owner = h?.owners[seat] ?? s.table.seats[seat]?.owner;
    return owner && !/^0x0{40}$/i.test(owner) ? label(owner) : t('common.seat', { n: seat + 1 });
  };
}

/** Best hands of the seats that won chips in the last hand (for highlighting and labels). */
export function winningHands(s: TableSnapshot): Map<number, HandValue> {
  const out = new Map<number, HandValue>();
  const r = s.result;
  if (!r) return out;
  const board = r.board.filter((c) => c > 0);
  for (const a of r.awards)
    for (const w of a.winners) {
      const hole = r.shown[w];
      if (hole && board.length >= 3 && !out.has(w)) out.set(w, evaluate([...hole, ...board]));
    }
  return out;
}

export function Board({ s, highlight, cardWidth = 64 }: { s: TableSnapshot; highlight: HandValue | null; cardWidth?: number }) {
  const idle = s.hand.state === HandState.Idle;
  const board: readonly CardId[] = idle ? (s.result?.board ?? []) : s.hand.board;
  const revealing = s.hand.state === HandState.Reveal || (s.hand.state === HandState.Runout && s.hand.runoutStep !== 2);
  const owed = s.hand.state === HandState.Reveal ? [3, 4, 5][s.hand.street - 1] ?? 0 : s.hand.state === HandState.Runout ? 5 : 0;
  const win = new Set(highlight?.best ?? []);
  if (idle && board.filter((c) => c > 0).length === 0)
    // Keeps the board's place between hands so nothing around it moves when a hand starts.
    return (
      <div className="board board--placeholder" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((i) => (
          <CardSlot key={i} width={cardWidth} />
        ))}
      </div>
    );
  return (
    <div className="board">
      {[0, 1, 2, 3, 4].map((i) => {
        const c = board[i] ?? 0;
        if (c > 0) return <PlayingCard key={i} id={c} width={cardWidth} highlight={win.has(c)} dim={!!highlight && !win.has(c)} />;
        if (revealing && i < owed) return <PlayingCard key={i} width={cardWidth} className="pcard--reveal" />;
        return <CardSlot key={i} width={cardWidth} />;
      })}
    </div>
  );
}

export function Pots({ s, chipSize = 18 }: { s: TableSnapshot; chipSize?: number }) {
  const { t, fmt } = useI18n();
  const bb = s.table.params.bigBlind;
  // After a hand the result banner lists the pots; the empty row keeps the board in place.
  if (s.hand.state === HandState.Idle) return <div className="pots" />;
  const { pots, total, returned } = centerPots(s);
  const collected = pots.reduce((x, p) => x + p.amount, 0n);
  if (pots.length === 0)
    return (
      <div className="pots">
        {total > 0n && (
          <div className="pot">
            <span className="pot__label" style={{ marginLeft: 6 }}>
              {t('table.pot')}
            </span>
            <span className="num">{fmt.amount(total, bb)}</span>
          </div>
        )}
      </div>
    );
  return (
    <div className="pots">
      {pots.map((p, i) => (
        <div key={i} className="pot">
          <ChipStack amount={p.amount} size={chipSize} maxColumns={2} />
          {pots.length > 1 && <span className="pot__label">{i === 0 ? t('table.mainPot') : t('table.sidePot', { n: i })}</span>}
          <span className="num">{fmt.amount(p.amount, bb)}</span>
        </div>
      ))}
      {returned && <div className="total-pot num">{t('table.returned', { amount: fmt.amount(returned.amount, bb) })}</div>}
      {total !== collected + (returned?.amount ?? 0n) && <div className="total-pot num">{t('table.totalPot', { amount: fmt.amount(total, bb) })}</div>}
    </div>
  );
}

const PHASE_TITLE: Record<ProtocolStatus['phase'], MsgKey> = {
  waiting: 'phase.waiting',
  keys: 'phase.keys',
  shuffle: 'phase.shuffle',
  deal: 'phase.deal',
  betting: 'phase.betting',
  reveal: 'phase.reveal.1',
  runoutBoard: 'phase.runoutBoard',
  runoutHands: 'phase.runoutHands',
  showdown: 'phase.showdown',
  recovery: 'phase.recovery',
  redealPrepare: 'phase.redealPrepare',
  redeal: 'phase.redeal',
  redealCheck: 'phase.redealCheck',
  settle: 'phase.settle',
};

/** Title of the current protocol phase, e.g. "Shuffling 2/6", "Revealing the turn". */
export function phaseTitle(t: ReturnType<typeof useI18n>['t'], s: TableSnapshot, st: ProtocolStatus = protocolStatus(s)): string {
  if (st.phase === 'shuffle') return t('phase.shuffle.n', { k: st.step, n: st.of });
  if (st.phase === 'reveal') return t(`phase.reveal.${Math.min(3, Math.max(1, s.hand.street))}` as MsgKey);
  if (st.phase === 'redeal') return t('phase.redeal.n', { k: st.step, n: st.of });
  return t(PHASE_TITLE[st.phase]);
}

/**
 * The status under the board. Each kind of message can be turned off in Settings (CLIENT §4): a
 * hidden "you folded" or "deadline passed" gives way to the hand's progress, as for any other seat.
 */
export function StatusPill({ s, next }: { s: TableSnapshot; next?: boolean }) {
  const { t, fmt } = useI18n();
  const now = useNow(250);
  const who = useWho(s);
  const show = usePrefs().prefs.center;
  // While the previous hand stays on the felt (engine hold), the next hand's progress shows here.
  if (s.upcoming && !next) return <StatusPill s={s.upcoming} next />;
  const st = protocolStatus(s);
  const live = s.hand.state !== HandState.Idle;
  const settle = s.hand.state === HandState.Settle;
  const left = Number(st.deadline) - now;
  // Settle has no deadline (and neither has a state whose deadline is 0): never "overdue" there.
  // Regression: after a fold the pill said "Deadline passed — anyone may call timeout()".
  const overdue = live && !settle && s.hand.deadline > 0n && left <= 0 && show.overdue;
  const me = s.mySeat !== null ? s.hand.players.find((p) => p.seat === s.mySeat) : undefined;
  const kicker = next ? <div className="status__kicker">{t('phase.nextHand')}</div> : null;

  if (live && me?.folded && !overdue && show.folded) {
    // After my fold: say so, and whether this device still owes anything in this hand. A folded
    // player that holds the deck takes part in a new deck (PROTOCOL §9.1), and a folded helper
    // opens the board cards of a seat that left a resilient hand (§8.10).
    const mine = s.obligations.filter((o) => o.seat === s.mySeat && !o.fulfilled);
    const owes = mine.length > 0;
    const newDeck = owes && s.hand.state === HandState.Redeal;
    const recovery = mine.some((o) => o.kind === ObligationKind.Recovery);
    return (
      <div className="status status--folded" role="status" data-testid="status-folded">
        <div className="status__main">
          {kicker}
          <div className="status__title">{t('phase.youFolded')}</div>
          <div className="status__sub">{recovery
              ? t('phase.youFolded.recovery')
              : newDeck
                ? t('phase.youFolded.newDeck')
                : owes
                  ? t('phase.youFolded.stay')
                  : t('phase.youFolded.free')}</div>
          <div className="status__sub">{settle ? t('phase.settle') : phaseTitle(t, s, st)}</div>
        </div>
      </div>
    );
  }

  if (settle) {
    if (!show.progress) return null;
    return (
      <div className="status" role="status" data-testid="status-settle">
        <span className="spinner" style={{ color: 'var(--gold)' }} />
        <div className="status__main">
          {kicker}
          <div className="status__title">{t('phase.settle')}</div>
        </div>
      </div>
    );
  }

  if (!live) {
    if (s.result || !show.waiting) return null;
    const ready = s.table.seats.filter((x) => x.status === SeatStatus.Ready && x.stack > 0n).length;
    return (
      <div className="status">
        <div className="status__main">
          <div className="status__title">
            <span className="dot dot--pulse" style={{ color: 'var(--text-3)' }} />
            {ready >= 2 ? t('phase.waiting') : t('table.waiting')}
          </div>
          <div className="status__sub">{ready >= 2 ? t('table.nextHand') : t('table.waiting.count', { n: ready })}</div>
        </div>
      </div>
    );
  }
  if (st.phase === 'betting' && !overdue) return null;
  if (!overdue && !show.progress) return null;

  if (overdue) {
    return (
      <div className="status status--warn" role="status">
        <div className="status__main">
          <div className="status__title">
            {s.pending?.label === 'timeout' && <span className="spinner" />}
            {s.pending?.label === 'timeout' ? t('phase.claiming') : t('phase.overdue')}
          </div>
          <div className="status__sub">{t('phase.overdue.text')}</div>
        </div>
      </div>
    );
  }

  const title = phaseTitle(t, s, st);
  const mine = st.mine && st.work;
  let sub: string;
  const shuffling = st.phase === 'shuffle' || st.phase === 'redeal';
  if (shuffling) sub = st.mine ? t('phase.youShuffle') : t('phase.waitFor', { who: st.seat !== null ? who(st.seat) : '' });
  else sub = t('phase.progress', { done: st.step, total: st.of });
  if (mine && !shuffling) sub = `${sub} · ${t('phase.you')}`;
  // PROTOCOL §6.11: with three or more players in the pot one of them reveals last.
  if (st.designated !== null && (st.phase === 'reveal' || st.phase === 'runoutBoard')) sub = `${sub} · ${t('phase.designated', { who: who(st.designated) })}`;
  // Why this hand shuffles from scratch (CLIENT §5b): the players changed since the last hand.
  const why = s.rosterChange && (st.phase === 'keys' || st.phase === 'shuffle') ? t(`phase.roster.${rosterChangeKind(s.rosterChange)}`) : null;

  return (
    <div className="status" role="status">
      <span className="spinner" style={{ color: 'var(--gold)' }} />
      <div className="status__main">
        {kicker}
        <div className="status__title">{title}</div>
        <div className="status__sub">
          <span>{sub}</span>
          {mine && st.work?.progress !== undefined && <span className="num">{Math.round(st.work.progress * 100)}%</span>}
        </div>
        {mine && st.work?.progress !== undefined && <Progress value={st.work.progress} />}
        {why && (
          <div className="status__why" data-testid="status-roster-change">
            {why}
          </div>
        )}
      </div>
      <div className="status__deadline">
        {t('phase.deadlineLabel')}
        <b className="num">{fmt.clock(left)}</b>
      </div>
    </div>
  );
}

export function ResultBanner({ s }: { s: TableSnapshot }) {
  const { t, fmt } = useI18n();
  const label = useLabel();
  const show = usePrefs().prefs.center.result;
  const r = s.result;
  if (!r || s.hand.state !== HandState.Idle || !show) return null;
  // "You" means the viewer's seat in that hand: a seat may have changed hands since (regression).
  const mySeat = r.mySeat !== undefined ? r.mySeat : s.mySeat;
  const who = (seat: number) => (seat === mySeat ? t('common.you') : label(r.owners?.[seat] ?? s.table.seats[seat]?.owner ?? '0x'));
  const bb = s.table.params.bigBlind;
  const hands = winningHands(s);
  const handName = (seat: number) => {
    const h = hands.get(seat);
    return h ? t(`hand.${h.category}` as MsgKey) : '';
  };

  // Hands that return every bet (PROTOCOL §8.1, §8.6, §8.8): the penalties stand.
  // PROTOCOL §8.12: amounts frozen at a table with a pot penalty, lost (burned) or returned.
  const frozenLines = (r.frozen ?? []).map((f, i) => (
    <div key={`frozen${i}`} className="banner__line">
      <span>
        {t('common.seat', { n: f.seat + 1 })} · {who(f.seat)}
      </span>
      <span>{t(f.burned ? 'table.result.frozenLost' : 'table.result.frozenReturned', { amount: fmt.amount(f.amount, bb) })}</span>
    </div>
  ));

  if (r.outcome === HandOutcome.CancelledPreDeal || r.outcome === HandOutcome.ProtocolFault || r.outcome === HandOutcome.Voided) {
    const cancelled = r.outcome === HandOutcome.CancelledPreDeal;
    const text = cancelled ? 'table.result.cancelled.text' : r.outcome === HandOutcome.Voided ? 'table.result.voided.text' : 'table.result.fault.text';
    return (
      <div className="banner banner--warn" role="status">
        <div className="banner__title">{t(cancelled ? 'table.result.cancelled' : 'table.result.fault')}</div>
        <div className="banner__sub">{t(text)}</div>
        {r.penalties.length > 0 && (
          <div className="banner__lines">
            {r.penalties.map((p, i) => (
              <div key={i} className="banner__line">
                <span>
                  {t('common.seat', { n: p.seat + 1 })} · {who(p.seat)}
                </span>
                <span>{t('table.result.penalty', { amount: fmt.amount(p.penalty, s.table.params.bigBlind) })}</span>
              </div>
            ))}
            {(r.shares ?? []).map((p, i) => (
              <div key={`share${i}`} className="banner__line">
                <span>
                  {t('common.seat', { n: p.seat + 1 })} · {who(p.seat)}
                </span>
                <span>{t('table.result.share', { amount: fmt.amount(p.amount, s.table.params.bigBlind) })}</span>
              </div>
            ))}
            {(r.penaltiesReturned ?? 0n) > 0n && (
              <div className="banner__line">
                <span>{t('table.result.penaltiesReturned')}</span>
              </div>
            )}
            {frozenLines}
          </div>
        )}
      </div>
    );
  }

  const mine = mySeat !== null ? r.awards.filter((a) => a.winners.includes(mySeat)).reduce((x, a) => x + a.amount / BigInt(a.winners.length), 0n) : 0n;
  const main = r.awards[0];
  let title: string;
  if (mine > 0n) title = t('table.result.youWin', { amount: fmt.amount(mine, bb) });
  else if (main && main.winners.length > 1) title = t('table.result.split', { amount: fmt.amount(main.amount, bb) });
  else if (main && main.winners.length === 1) title = t('table.result.wins', { who: who(main.winners[0]!), amount: fmt.amount(main.amount, bb) });
  else title = t('table.result.noWinner');
  const myShare = mySeat !== null ? (r.shares ?? []).filter((p) => p.seat === mySeat).reduce((x, p) => x + p.amount, 0n) : 0n;
  const uncontested = Object.keys(r.shown).length === 0;
  const sub =
    r.outcome === HandOutcome.SplitSettled
      ? t('table.result.splitSettled.text')
      : !main || main.winners.length === 0
        ? t('table.result.noWinner.text')
        : uncontested
          ? t('table.result.uncontested')
          : r.awards.length === 1
            ? main.winners.map(handName).filter(Boolean)[0] ?? ''
            : '';
  return (
    <div className={`banner${r.outcome === HandOutcome.SplitSettled || !main || main.winners.length === 0 ? ' banner--neutral' : ''}`} role="status">
      <div className="banner__title">{title}</div>
      {sub && <div className="banner__sub">{sub}</div>}
      {myShare > 0n && <div className="banner__sub">{t('table.result.yourShare', { amount: fmt.amount(myShare, bb) })}</div>}
      {frozenLines.length > 0 && <div className="banner__lines">{frozenLines}</div>}
      {r.awards.length > 1 && (
        <div className="banner__lines">
          {r.awards.map((a, i) => (
            <div key={i} className="banner__line">
              <span>
                {i === 0 ? t('table.mainPot') : t('table.sidePot', { n: i })} · <b className="num">{fmt.amount(a.amount, bb)}</b>
              </span>
              <span>
                {a.winners.map(who).join(', ')}
                {a.winners.length === 1 && handName(a.winners[0]!) ? ` · ${handName(a.winners[0]!)}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
