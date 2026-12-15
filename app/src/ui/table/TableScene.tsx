// SPDX-License-Identifier: MIT OR Apache-2.0
// The oval table: felt, seats, bets, dealer button, board, pots, status and result banner.
import { useRef, type CSSProperties } from 'react';
import type { TableSnapshot } from '../../model/snapshot';
import { HandState } from '../../model/types';
import { useI18n } from '../../i18n';
import { ChipStack } from '../cards/Chips';
import { useElementSize } from '../kit/media';
import { Board, Pots, ResultBanner, StatusPill, winningHands } from './Center';
import { ChatBubbles } from './ChatBubbles';
import { WIDE_LAYOUT, sceneLayout, seatGeometry } from './geometry';
import { Seat } from './Seat';
import { seatModels } from './view';

export function TableScene({ s, onSit }: { s: TableSnapshot; onSit?: (seat: number) => void }) {
  const { fmt } = useI18n();
  const p = s.table.params;
  const anchor = s.mySeat ?? 0;
  const models = seatModels(s);
  const wins = winningHands(s);
  const mainWinner = s.result?.awards[0]?.winners[0];
  const boardHighlight = mainWinner !== undefined ? (wins.get(mainWinner) ?? null) : null;
  const dealing = s.hand.state === HandState.DealHole;
  const showButton = s.hand.state !== HandState.Idle || !!s.result;
  // The stage's size picks the table's shape and density (CLIENT.md §6): a phone held upright gets
  // the tall table with compact seats. The stage, not the scene, whose margins follow the density.
  const ref = useRef<HTMLDivElement>(null);
  const size = useElementSize(ref, true);
  const L = size ? sceneLayout(size.w, size.h) : WIDE_LAYOUT;
  const cls = ['scene', `scene--${L.shape}`, L.compact && 'scene--compact'].filter(Boolean).join(' ');

  return (
    <div className={cls} ref={ref} style={size ? ({ '--stage-w': `${size.w}px` } as CSSProperties) : undefined}>
      <div className="felt" />
      <div className="center">
        <Pots s={s} chipSize={L.compact ? 14 : 18} />
        <Board s={s} highlight={boardHighlight} cardWidth={L.board} />
        {/* Out of flow: status and result change height (1-3 lines, pot lines) and must never move the board. */}
        <div className="center__below">
          <StatusPill s={s} />
          <ResultBanner s={s} />
        </div>
      </div>
      {models.map((m) => {
        const g = seatGeometry(m.index, anchor, p.maxSeats, L.shape, L.edge);
        return (
          <div key={m.index}>
            {m.bet > 0n && (
              <div className={`bet${m.mine ? ' bet--mine' : ''}`} style={{ left: `${g.bet.x}%`, top: `${g.bet.y}%` }}>
                <ChipStack amount={m.bet} size={L.compact ? 14 : 18} maxColumns={2} />
                <span className="bet__amt num">{fmt.amount(m.bet, p.bigBlind)}</span>
              </div>
            )}
            <Seat
              m={m}
              g={g}
              deadline={s.hand.deadline}
              actionTimeout={p.timeouts.action}
              maxSitOut={p.maxSitOutTime}
              winning={wins.get(m.index) ?? null}
              dealing={dealing}
              dealer={showButton && m.isButton}
              bb={p.bigBlind}
              cardWidth={m.mine ? L.mine : L.hole}
              avatar={L.avatar}
              {...(s.mySeat === null && onSit ? { onSit } : {})}
            />
          </div>
        );
      })}
      <ChatBubbles s={s} anchor={anchor} shape={L.shape} edge={L.edge} />
    </div>
  );
}
