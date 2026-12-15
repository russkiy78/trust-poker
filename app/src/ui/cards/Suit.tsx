// SPDX-License-Identifier: MIT OR Apache-2.0
// Suit symbols drawn in-house (100 × 100 box). No third-party art.
import type { Suit } from '../../model/cards';

export const SUIT_FILL = ['var(--suit-clubs)', 'var(--suit-diamonds)', 'var(--suit-hearts)', 'var(--suit-spades)'] as const;

const HEART = 'M50 92C44 86 6 60 6 33 6 18 17 8 30 8c9 0 16 5 20 13 4-8 11-13 20-13 13 0 24 10 24 25 0 27-38 53-44 59Z';
const DIAMOND = 'M50 4c10 18 22 34 40 46-18 12-30 28-40 46-10-18-22-34-40-46C28 38 40 22 50 4Z';
const SPADE =
  'M50 4c6 10 44 34 44 58 0 14-10 23-22 23-9 0-15-4-18-10 1 9 5 16 13 21H33c8-5 12-12 13-21-3 6-9 10-18 10C16 85 6 76 6 62 6 38 44 14 50 4Z';

/** Suit glyph positioned in a parent SVG at (x, y) with the given size. */
export function SuitShape({ suit, x = 0, y = 0, size = 100, fill }: { suit: Suit; x?: number; y?: number; size?: number; fill?: string }) {
  const f = fill ?? SUIT_FILL[suit];
  const s = size / 100;
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`} fill={f}>
      {suit === 0 ? (
        <>
          <circle cx="50" cy="27" r="20" />
          <circle cx="26" cy="57" r="20" />
          <circle cx="74" cy="57" r="20" />
          <circle cx="50" cy="52" r="13" />
          <path d="M45.5 52h9c0 20 4 34 13 44h-35c9-10 13-24 13-44Z" />
        </>
      ) : (
        <path d={suit === 1 ? DIAMOND : suit === 2 ? HEART : SPADE} />
      )}
    </g>
  );
}

/** Stand-alone inline suit icon (for text such as the hand log). */
export function SuitIcon({ suit, size = 12 }: { suit: Suit; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" style={{ verticalAlign: '-1px' }}>
      <SuitShape suit={suit} />
    </svg>
  );
}
