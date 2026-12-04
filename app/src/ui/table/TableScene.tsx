// SPDX-License-Identifier: UNLICENSED
// The oval table: felt, seats, bets, dealer button, board, pots, status and result banner.
import type { TableSnapshot } from '../../model/snapshot';
import { HandState } from '../../model/types';
import { useI18n } from '../../i18n';
import { ChipStack } from '../cards/Chips';
import { Board, Pots, ResultBanner, StatusPill, winningHands } from './Center';
import { ChatBubbles } from './ChatBubbles';
import { seatGeometry } from './geometry';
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

  return (
    <div className="scene">
      <div className="felt" />
      <div className="center">
        <Pots s={s} />
        <Board s={s} highlight={boardHighlight} />
        {/* Out of flow: status and result change height (1-3 lines, pot lines) and must never move the board. */}
        <div className="center__below">
          <StatusPill s={s} />
          <ResultBanner s={s} />
        </div>
      </div>
      {models.map((m) => {
        const g = seatGeometry(m.index, anchor, p.maxSeats);
        return (
          <div key={m.index}>
            {m.bet > 0n && (
              <div className="bet" style={{ left: `${g.bet.x}%`, top: `${g.bet.y}%` }}>
                <ChipStack amount={m.bet} size={18} maxColumns={2} />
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
              {...(s.mySeat === null && onSit ? { onSit } : {})}
            />
          </div>
        );
      })}
      <ChatBubbles s={s} anchor={anchor} />
    </div>
  );
}
