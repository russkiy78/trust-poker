// SPDX-License-Identifier: MIT OR Apache-2.0
// One hand of the history (CLIENT.md §4 "Hand history"): its row in a list and its details, shown in
// the table's History tab (one table, in the narrow side panel: `compact`).
import { evaluate } from '../../model/handEval';
import { netResult, type HandRecord } from '../../model/events';
import { Action, HandOutcome, NONE } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { useLabel } from '../names';
import { PlayingCard } from '../cards/PlayingCard';
import { MiniCard } from '../table/Seat';

export const handKey = (r: HandRecord): string => `${r.tableId}:${r.handId}`;

/**
 * Labels of a hand's seats: "You" for `mySeat`, otherwise the nickname of the owner at hand start
 * (CLIENT §4.2), or "Seat n" when the RPC had no historical state.
 */
export function useHandWho(): (r: HandRecord, seat: number, mySeat: number) => string {
  const { t } = useI18n();
  const label = useLabel();
  return (r, seat, mySeat) => {
    if (seat === mySeat) return t('common.you');
    const owner = r.owners?.[seat];
    return owner ? label(owner) : t('common.seat', { n: seat + 1 });
  };
}

/** The viewer's net result in the hand (nothing when the viewer did not play it). */
export function NetAmount({ r, mySeat }: { r: HandRecord; mySeat: number }) {
  const { fmt } = useI18n();
  if (mySeat < 0 || !r.roster.includes(mySeat)) return <span className="num net-zero">·</span>;
  const n = netResult(r, mySeat);
  return <span className={`num ${n > 0n ? 'net-pos' : n < 0n ? 'net-neg' : 'net-zero'}`}>{n > 0n ? `+${fmt.amount(n, r.bigBlind)}` : n < 0n ? `−${fmt.amount(-n, r.bigBlind)}` : '0'}</span>;
}

const outcomeKey = (r: HandRecord): MsgKey => (r.outcome === null ? 'hist.outcome.live' : (`hist.outcome.${r.outcome}` as MsgKey));

/** A hand in a list: number, net result, time, cards. */
export function HandItem({ r, mySeat, selected, onSelect }: { r: HandRecord; mySeat: number; selected: boolean; onSelect: () => void }) {
  const { t, fmt } = useI18n();
  const hole = mySeat >= 0 ? r.shown[mySeat] : undefined;
  return (
    <button className="hitem" role="option" aria-selected={selected} onClick={onSelect} data-testid={`hand-${r.handId}`}>
      <b>
        {t('table.hand', { id: String(r.handId) })}
      </b>
      <NetAmount r={r} mySeat={mySeat} />
      <span className="hitem__meta">
        {fmt.dateTime(r.time)} · {t(outcomeKey(r))}
      </span>
      <span className="hitem__meta">{r.roster.length}p</span>
      {(hole || r.board.some((c) => c > 0)) && (
        <span className="hitem__cards">
          {hole?.map((c, i) => <MiniCard key={`h${i}`} id={c} />)}
          {hole && <span className="muted">·</span>}
          {r.board
            .filter((c) => c > 0)
            .map((c, i) => (
              <MiniCard key={i} id={c} />
            ))}
        </span>
      )}
    </button>
  );
}

/** Everything about one hand: positions, board, actions per street, shown hands, pots, penalties. */
export function HandDetail({ rec, mySeat, compact = false }: { rec: HandRecord; mySeat: number; compact?: boolean }) {
  const { t, fmt } = useI18n();
  const whoOf = useHandWho();
  const who = (seat: number) => whoOf(rec, seat, mySeat);
  const actionText = (a: HandRecord['streets'][number][number], street: number, first: boolean, bb?: bigint) => {
    const amount = fmt.amount(a.streetTotal, bb);
    const s =
      a.action === Action.Fold
        ? t('log.fold')
        : a.action === Action.Check
          ? t('log.check')
          : a.action === Action.Call
            ? t('log.call', { amount })
            : street > 0 && first
              ? t('log.bet', { amount })
              : t('log.raise', { amount });
    return a.timedOut ? `${s} ${t('log.timedOut')}` : s;
  };
  const board = rec.board.filter((c) => c > 0);
  return (
    <section className={`panel${compact ? ' hdetail--compact' : ''}`} data-testid="hand-detail">
      <div className="panel__head">
        <div>
          <h2>
            {t('table.hand', { id: String(rec.handId) })}
          </h2>
          <p className="muted" style={{ marginTop: 4 }}>
            {fmt.dateTime(rec.time)} ·{' '}
            {t('hist.positions', {
              button: rec.buttonSeat + 1,
              sb: rec.sbSeat === NONE ? t('hist.noSb') : rec.sbSeat + 1,
              bb: rec.bbSeat + 1,
            })}
          </p>
        </div>
        <div className="row">
          <span className={`badge ${rec.outcome === HandOutcome.Settled ? 'badge--ok' : rec.outcome === null ? 'badge--info' : 'badge--warn'}`}>{t(outcomeKey(rec))}</span>
          <span className="big-num">
            <NetAmount r={rec} mySeat={mySeat} />
          </span>
        </div>
      </div>
      <div className="panel__body stack">
        <div className="section-title" style={{ margin: 0 }}>
          {t('hist.board')}
        </div>
        {board.length > 0 ? (
          <div className="hboard">
            {rec.board.map((c, i) => (c > 0 ? <PlayingCard key={i} id={c} width={compact ? 40 : 56} /> : null))}
          </div>
        ) : (
          <p className="muted">{t('hist.noBoard')}</p>
        )}
        <div className="section-title" style={{ margin: '8px 0 0' }}>
          {t('hist.actions')}
        </div>
        <div className="hstreets">
          {rec.streets.map((acts, s) =>
            // The side panel skips streets nobody reached; the page keeps its four columns.
            compact && s > 0 && acts.length === 0 ? null : (
              <div className="hstreet" key={s}>
                <h4>{t(`street.${s}` as MsgKey)}</h4>
                <ul>
                  {s === 0 &&
                    rec.blinds.map((b) => (
                      <li key={`${b.kind}-${b.seat}`} className="muted">
                        <b className="hwho">{who(b.seat)}</b>{' '}
                        {b.kind === 'post'
                          ? t('log.blind.post', { amount: fmt.amount(b.amount, rec.bigBlind), dead: fmt.amount(b.dead ?? 0n, rec.bigBlind) })
                          : t(b.kind === 'sb' ? 'log.blind.sb' : 'log.blind.bb', { amount: fmt.amount(b.amount, rec.bigBlind) })}
                      </li>
                    ))}
                  {acts.map((a, i) => (
                    <li key={i}>
                      <b className="hwho">{who(a.seat)}</b> {actionText(a, s, acts.findIndex((x) => x.action === Action.RaiseTo) === i, rec.bigBlind)}
                    </li>
                  ))}
                  {acts.length === 0 && s > 0 && <li className="muted">—</li>}
                </ul>
              </div>
            ),
          )}
        </div>
        {Object.keys(rec.shown).length > 0 && (
          <>
            <div className="section-title" style={{ margin: '8px 0 0' }}>
              {t('hist.shown')}
            </div>
            <div className="shown">
              {Object.entries(rec.shown).map(([seat, cs]) => {
                const sn = Number(seat);
                const hv = board.length >= 3 ? evaluate([...cs, ...board]) : null;
                const won = (rec.won[sn] ?? 0n) > 0n;
                return (
                  <div key={seat} className={`shown__item${won ? ' shown__item--win' : ''}`}>
                    {cs.map((c, i) => (
                      <PlayingCard key={i} id={c} width={compact ? 28 : 34} />
                    ))}
                    <div>
                      <b>{who(sn)}</b>
                      <div className="muted">{hv ? t(`hand.${hv.category}` as MsgKey) : ''}</div>
                    </div>
                    {won && (
                      <span className="badge badge--gold" style={{ marginLeft: 'auto' }}>
                        +{fmt.amount(rec.won[sn]!, rec.bigBlind)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
        {rec.awards.length > 0 && (
          <>
            <div className="section-title" style={{ margin: '8px 0 0' }}>
              {t('hist.pots')}
            </div>
            <dl className="kv">
              {rec.awards.map((a, i) => (
                <div key={i} style={{ display: 'contents' }}>
                  <dt>
                    {i === 0 ? t('table.mainPot') : t('table.sidePot', { n: i })} · <span className="num">{fmt.amount(a.amount, rec.bigBlind)}</span>
                  </dt>
                  <dd>{a.winners.map((w) => who(w)).join(', ')}</dd>
                </div>
              ))}
            </dl>
          </>
        )}
        {rec.penalties.length > 0 && (
          <>
            <div className="section-title" style={{ margin: '8px 0 0' }}>
              {t('hist.penalties')}
            </div>
            {rec.penalties.map((p, i) => (
              <p key={i} className="dim">
                <b className="hwho">{who(p.seat)}</b> {t('log.penalty', { amount: fmt.amount(p.penalty, rec.bigBlind) })}
              </p>
            ))}
            {Object.entries(rec.shares ?? {}).map(([seat, amount]) => (
              <p key={`share${seat}`} className="dim">
                <b className="hwho">{who(Number(seat))}</b> {t('log.penaltyShare', { amount: fmt.amount(amount, rec.bigBlind) })}
              </p>
            ))}
            {(rec.penaltiesForfeited ?? 0n) > 0n && <p className="dim">{t('log.penaltyForfeited', { amount: fmt.amount(rec.penaltiesForfeited, rec.bigBlind) })}</p>}
          </>
        )}
      </div>
    </section>
  );
}
