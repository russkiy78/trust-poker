// SPDX-License-Identifier: MIT OR Apache-2.0
// Playing cards drawn in-house as SVG: large-index faces readable at small sizes, and a back.
import { useId } from 'react';
import { cardRank, cardSuit, isCardId, rankLabel, type CardId } from '../../model/cards';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { SUIT_FILL, SuitShape } from './Suit';

export interface PlayingCardProps {
  /** Card id 1..52; 0 or undefined draws the back. */
  id?: CardId;
  width?: number;
  /** Part of the winning hand. */
  highlight?: boolean;
  /** Not part of the winning hand, or folded. */
  dim?: boolean;
  className?: string;
}

const W = 200;
const H = 280;

/** Accessible card name, e.g. "Ace of spades" / "Туз пик". */
export function useCardName(): (id: CardId) => string {
  const { t } = useI18n();
  return (id) =>
    isCardId(id) ? t('card.name', { rank: t(`card.rank.${cardRank(id)}` as MsgKey), suit: t(`card.suit.${cardSuit(id)}` as MsgKey) }) : t('card.back');
}

/** Headpiece of a court card in a 40 × 24 box: crown (K), tiara (Q), cap (J). */
function Headpiece({ rank, fill }: { rank: number; fill: string }) {
  if (rank === 13)
    return (
      <g fill={fill}>
        <path d="M2 20 0 3l10 8L20 0l10 11 10-8-2 17Z" />
        <rect x="2" y="21" width="36" height="3" rx="1" />
      </g>
    );
  if (rank === 12)
    return (
      <g fill={fill}>
        <path d="M2 21c2-6 5-10 8-10 2 0 3 3 4 5 1-6 3-11 6-11s5 5 6 11c1-2 2-5 4-5 3 0 6 4 8 10Z" />
        <circle cx="20" cy="3" r="2.6" />
        <circle cx="9" cy="9" r="2" />
        <circle cx="31" cy="9" r="2" />
        <rect x="2" y="21" width="36" height="3" rx="1" />
      </g>
    );
  return (
    <g fill={fill}>
      <path d="M4 21C4 11 11 4 20 4s16 7 16 17Z" />
      <path d="M26 6c5-6 11-6 14-4-4 0-8 2-11 6Z" />
      <rect x="2" y="21" width="36" height="3" rx="1" />
    </g>
  );
}

function Face({ id }: { id: CardId }) {
  const rank = cardRank(id);
  const suit = cardSuit(id);
  const fill = SUIT_FILL[suit];
  const label = rankLabel(rank);
  const court = rank >= 11 && rank <= 13;
  return (
    <>
      <rect x="1.5" y="1.5" width={W - 3} height={H - 3} rx="18" fill="#fbfaf6" stroke="rgba(0,0,0,0.28)" strokeWidth="3" />
      <rect x="9" y="9" width={W - 18} height={H - 18} rx="12" fill="none" stroke="rgba(0,0,0,0.05)" strokeWidth="2" />
      <text
        x={label === '10' ? 10 : 18}
        y="84"
        fill={fill}
        style={{ fontFamily: 'var(--font)', fontWeight: 760, fontSize: 86, letterSpacing: label === '10' ? -9 : -2 }}
      >
        {label}
      </text>
      <SuitShape suit={suit} x={22} y={98} size={50} />
      {court ? (
        <g>
          <rect x="72" y="124" width="112" height="140" rx="12" fill={fill} fillOpacity="0.07" stroke={fill} strokeOpacity="0.35" strokeWidth="2.5" />
          <g transform="translate(103 140) scale(1.25)">
            <Headpiece rank={rank} fill={fill} />
          </g>
          <SuitShape suit={suit} x={94} y={180} size={68} />
        </g>
      ) : rank === 14 ? (
        <SuitShape suit={suit} x={70} y={128} size={120} />
      ) : (
        <SuitShape suit={suit} x={84} y={148} size={102} />
      )}
    </>
  );
}

function Back() {
  const pid = useId().replace(/:/g, '');
  return (
    <>
      <defs>
        <pattern id={`p${pid}`} width="20" height="20" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="20" height="20" fill="#0f3b2b" />
          <path d="M0 10h20M10 0v20" stroke="#1a5a42" strokeWidth="2" />
          <circle cx="10" cy="10" r="2.4" fill="#e9bf5b" opacity="0.5" />
        </pattern>
      </defs>
      <rect x="1.5" y="1.5" width={W - 3} height={H - 3} rx="18" fill="#f3efe4" stroke="rgba(0,0,0,0.3)" strokeWidth="3" />
      <rect x="12" y="12" width={W - 24} height={H - 24} rx="10" fill={`url(#p${pid})`} />
      <rect x="12" y="12" width={W - 24} height={H - 24} rx="10" fill="none" stroke="#e9bf5b" strokeOpacity="0.55" strokeWidth="2" />
      <circle cx={W / 2} cy={H / 2} r="38" fill="#0c3324" stroke="#e9bf5b" strokeWidth="3" />
      <SuitShape suit={3} x={W / 2 - 24} y={H / 2 - 25} size={48} fill="#f3efe4" />
    </>
  );
}

export function PlayingCard({ id, width = 64, highlight, dim, className }: PlayingCardProps) {
  const name = useCardName();
  const face = id !== undefined && isCardId(id);
  const cls = ['pcard', highlight && 'pcard--hi', dim && 'pcard--dim', className].filter(Boolean).join(' ');
  return (
    <svg className={cls} width={width} height={(width * H) / W} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={name(face ? id! : 0)}>
      {face ? <Face id={id!} /> : <Back />}
    </svg>
  );
}

/** Empty board slot. */
export function CardSlot({ width = 64 }: { width?: number }) {
  return <div className="pcard-slot" style={{ width, height: (width * H) / W }} />;
}
