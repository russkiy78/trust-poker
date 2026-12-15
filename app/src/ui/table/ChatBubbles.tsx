// SPDX-License-Identifier: MIT OR Apache-2.0
// Chat bubbles at the seats (CLIENT §4.4): a new table chat message or
// reaction pops up next to the seat that sent it for a few seconds. Lines that were already there
// when the table opened (the backlog) do not pop up. Watchers get no chat, hence no bubbles.
import { useEffect, useRef, useState } from 'react';
import { TABLE_CHAT_REACTIONS } from '@trust-poker/core';
import type { TableChatLine, TableSnapshot } from '../../model/snapshot';
import { seatGeometry, type TableShape } from './geometry';

/** How long a bubble stays: a message is read, a reaction is glanced at. */
export const BUBBLE_MS = { text: 8000, reaction: 5000 } as const;

/** The newest line of each seat that arrived after the first read, while it is shown. */
export function useChatBubbles(lines: readonly TableChatLine[] | undefined): ReadonlyMap<number, TableChatLine> {
  const seen = useRef<Set<string> | null>(null);
  const [shown, setShown] = useState<ReadonlyMap<number, TableChatLine>>(new Map());
  useEffect(() => {
    if (!lines) return;
    if (seen.current === null) {
      seen.current = new Set(lines.map((l) => l.id));
      return;
    }
    const known = seen.current;
    const fresh = lines.filter((l) => !known.has(l.id));
    if (fresh.length === 0) return;
    for (const l of fresh) known.add(l.id);
    setShown((m) => {
      const next = new Map(m);
      for (const l of fresh) next.set(l.seat, l);
      return next;
    });
    for (const l of fresh) {
      setTimeout(
        () =>
          setShown((m) => {
            if (m.get(l.seat)?.id !== l.id) return m;
            const next = new Map(m);
            next.delete(l.seat);
            return next;
          }),
        l.text !== null ? BUBBLE_MS.text : BUBBLE_MS.reaction,
      );
    }
  }, [lines]);
  return shown;
}

export function ChatBubbles({ s, anchor, shape = 'wide', edge = 0 }: { s: TableSnapshot; anchor: number; shape?: TableShape; edge?: number }) {
  const shown = useChatBubbles(s.chat);
  if (shown.size === 0) return null;
  return (
    <>
      {[...shown.values()].map((l) => {
        const g = seatGeometry(l.seat, anchor, s.table.params.maxSeats, shape, edge);
        // Toward the table's middle: seats on the right side get the bubble on their left.
        const toLeft = g.side === 'right';
        return (
          <div
            key={l.id}
            className={`chat-bubble${toLeft ? ' chat-bubble--left' : ''}${l.text === null ? ' chat-bubble--reaction' : ''}`}
            style={{ left: `${g.seat.x}%`, top: `${g.seat.y}%` }}
            role="status"
            data-testid="chat-bubble"
          >
            {l.text ?? TABLE_CHAT_REACTIONS[l.reaction ?? 0] ?? '?'}
          </div>
        );
      })}
    </>
  );
}
