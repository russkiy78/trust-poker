// SPDX-License-Identifier: MIT OR Apache-2.0
import { cardRank, cardSuit, isCardId, rankLabel, type CardId } from '../../model/cards';
import type { HandValue } from '../../model/handEval';
import { Action, ObligationKind, SeatStatus } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { useNow } from '../../port/clock';
import { PlayingCard } from '../cards/PlayingCard';
import { SuitIcon } from '../cards/Suit';
import { Icon } from '../kit/Icon';
import { Identicon, Tip } from '../kit/kit';
import { PlayerName, useNameOf } from '../names';
import type { SeatGeometry } from './geometry';
import type { SeatBadge, SeatModel } from './view';

const BADGE: Record<SeatBadge, { key: MsgKey; cls: string }> = {
  folded: { key: 'table.state.folded', cls: 'tag--fold' },
  allIn: { key: 'table.state.allIn', cls: 'tag--allin' },
  sittingOut: { key: 'table.state.sittingOut', cls: '' },
  busted: { key: 'table.state.busted', cls: 'tag--danger' },
  waitBB: { key: 'table.state.waitBB', cls: 'tag--info' },
  posting: { key: 'table.state.posting', cls: 'tag--info' },
  leaving: { key: 'table.state.leaving', cls: 'tag--warn' },
  sitOutNext: { key: 'table.state.sitOutNext', cls: 'tag--warn' },
};

const WORK: Partial<Record<ObligationKind, MsgKey>> = {
  [ObligationKind.Key]: 'phase.rail.keys',
  [ObligationKind.ShuffleRound]: 'phase.shuffle',
  [ObligationKind.HoleShares]: 'phase.deal',
  [ObligationKind.Reencrypt]: 'phase.redealPrepare',
  [ObligationKind.RedealShuffle]: 'phase.redeal',
  [ObligationKind.Blind]: 'phase.redealCheck',
  [ObligationKind.Open]: 'phase.redealCheck',
};

export function MiniCard({ id }: { id: CardId }) {
  if (!isCardId(id)) return <span className="mini-card">··</span>;
  const suit = cardSuit(id);
  return (
    <span className="mini-card" style={{ color: suit === 1 || suit === 2 ? 'var(--suit-hearts)' : 'var(--suit-spades)' }}>
      {rankLabel(cardRank(id))}
      <SuitIcon suit={suit} size={10} />
    </span>
  );
}

function actionTag(t: ReturnType<typeof useI18n>['t'], fmt: ReturnType<typeof useI18n>['fmt'], a: NonNullable<SeatModel['lastAction']>, isBetRound: boolean, bb: bigint) {
  switch (a.action) {
    case Action.Fold:
      return { text: t('table.act.fold'), cls: 'tag--fold' };
    case Action.Check:
      return { text: t('table.act.check'), cls: 'tag--act' };
    case Action.Call:
      return { text: `${t('table.act.call')} ${fmt.amount(a.total, bb)}`, cls: 'tag--act' };
    case Action.RaiseTo:
      return { text: `${isBetRound ? t('table.act.bet') : t('table.act.raise')} ${fmt.amount(a.total, bb)}`, cls: 'tag--raise' };
  }
}

export interface SeatProps {
  m: SeatModel;
  g: SeatGeometry;
  deadline: bigint;
  actionTimeout: number;
  maxSitOut: number;
  /** Board cards for highlighting the winning five. */
  winning: HandValue | null;
  dealing: boolean;
  /** Draw the dealer button on this seat. */
  dealer: boolean;
  /** The table's big blind (amounts in BB when the player chose that unit). */
  bb: bigint;
  /** Width of the seat's cards and size of its avatar in pixels (geometry.ts sceneLayout). */
  cardWidth?: number;
  avatar?: number;
  onSit?: (seat: number) => void;
}

export function Seat({ m, g, deadline, actionTimeout, maxSitOut, winning, dealing, dealer, bb, cardWidth, avatar = 46, onSit }: SeatProps) {
  const { t, fmt } = useI18n();
  const nameOf = useNameOf();
  const now = useNow(250);
  const style = { left: `${g.seat.x}%`, top: `${g.seat.y}%` };

  if (m.empty) {
    return (
      <div className="seat seat--empty" style={style}>
        {onSit ? (
          <button className="seat-empty" onClick={() => onSit(m.index)} aria-label={`${t('table.sitHere')} · ${t('common.seat', { n: m.index + 1 })}`}>
            {t('table.sitHere')}
          </button>
        ) : (
          <div className="seat-empty">{t('table.empty')}</div>
        )}
      </div>
    );
  }

  const v = m.view;
  const out = v.status === SeatStatus.SittingOut;
  const left = Number(deadline) - now;
  const frac = Math.max(0, Math.min(1, left / actionTimeout));
  const timerCls = left <= 10 ? 'seat__timer--urgent' : left <= 20 ? 'seat__timer--warn' : '';
  const winSet = new Set(winning?.best ?? []);
  const cls = [
    'seat',
    `seat--${g.side}`,
    m.mine && 'seat--mine',
    m.toAct && 'seat--act',
    m.won > 0n && 'seat--win',
    out && 'seat--out',
    m.player?.folded && 'seat--folded',
    dealing && m.cards && 'seat--dealing',
  ]
    .filter(Boolean)
    .join(' ');

  const tags: { text: string; cls: string }[] = [];
  if (m.won > 0n) tags.push({ text: `+${fmt.amount(m.won, bb)}`, cls: 'tag--win' });
  if (m.lastAction && (m.lastAction.action === Action.Fold || !m.badges.includes('folded'))) tags.push(actionTag(t, fmt, m.lastAction, m.openingBet, bb));
  if (m.lastAction?.timedOut) tags.push({ text: t('table.state.timedOut'), cls: 'tag--warn' });
  for (const b of m.badges) if (!(b === 'folded' && m.lastAction?.action === Action.Fold)) tags.push({ text: t(BADGE[b].key), cls: BADGE[b].cls });
  if (m.penalty > 0n) tags.push({ text: t('table.state.penalty', { amount: fmt.amount(m.penalty, bb) }), cls: 'tag--danger' });
  if (m.share > 0n) tags.push({ text: t('table.state.share', { amount: fmt.amount(m.share, bb) }), cls: 'tag--win' });
  if (out && v.sitOutSince > 0n && v.stack > 0n && !m.mine) {
    const evictIn = Number(v.sitOutSince) + maxSitOut - now;
    tags.push(
      evictIn > 0 ? { text: t('table.state.evictIn', { time: fmt.clock(evictIn) }), cls: '' } : { text: t('table.state.evictable'), cls: 'tag--warn' },
    );
  }
  const workKey = m.working !== null ? WORK[m.working] : undefined;
  const cards = cardWidth ?? (m.mine ? 60 : 40);

  return (
    <div className={cls} style={style} data-seat={m.index}>
      <div className={`seat__cards${m.cardsFolded ? ' seat__cards--folded' : ''}`}>
        {m.cards?.map((c, i) => (
          <PlayingCard key={i} id={c} width={cards} highlight={m.won > 0n && winSet.has(c)} />
        ))}
      </div>
      {dealer && (
        <div className="seat__dealer">
          <div className="dealer" aria-label="Dealer button">
            D
          </div>
        </div>
      )}
      <div className="seat__body">
        <div className="seat__avatar">
          <Identicon address={v.owner} size={avatar} />
          {m.working !== null && (
            <Tip text={workKey ? t(workKey) : t('phase.you')}>
              <span className="seat__mark">
                <span className="spinner" />
              </span>
            </Tip>
          )}
          {m.working === null && m.done && (
            <span className="seat__mark seat__mark--done">
              <Icon name="check" size={12} strokeWidth={3} />
            </span>
          )}
        </div>
        <div className="seat__text">
          <div className="seat__name">
            {m.mine && !nameOf(v.owner) ? <span>{t('common.you')}</span> : <PlayerName address={v.owner} />}
            {/* PROTOCOL §4.2: a seat that declared itself a bot. */}
            {v.botKind !== 0 && (
              <span className="seat__bot" title={t(v.botKind === 2 ? 'rules.seat.strong' : 'rules.seat.medium')} aria-label={t(v.botKind === 2 ? 'rules.seat.strong' : 'rules.seat.medium')} data-testid="seat-bot">
                <Icon name="bot" size={13} strokeWidth={v.botKind === 2 ? 2.6 : 1.8} />
              </span>
            )}
            <span className="seat__pos">
              {m.isSB && <span className="pos pos--sb">SB</span>}
              {m.isBB && <span className="pos pos--bb">BB</span>}
            </span>
          </div>
          <div className="seat__stack num">{fmt.amount(v.stack, bb)}</div>
        </div>
        {m.toAct && (
          <>
            <div className={`seat__timer ${timerCls}`}>
              <div style={{ width: `${frac * 100}%` }} />
            </div>
            {left <= 20 && <span className={`seat__clock num${left > 10 ? ' seat__clock--warn' : ''}`}>{fmt.clock(left)}</span>}
          </>
        )}
      </div>
      <div className="seat__tags">
        {tags.map((x, i) => (
          <span key={i} className={`tag ${x.cls}`}>
            {x.text}
          </span>
        ))}
      </div>
    </div>
  );
}
