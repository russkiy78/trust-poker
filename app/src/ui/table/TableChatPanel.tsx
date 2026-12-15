// SPDX-License-Identifier: MIT OR Apache-2.0
// Table chat (docs/CLIENT.md §4.4): messages and quick reactions of the players seated at this
// table, from the TableChat contract's events (public and permanent). Shown in the side panel of a
// table whose chat is on, opened by default, to seated players and watchers; only seated players
// write (the contract reverts NotSeated for anyone else). Plain text only.
// A click on a name hides that player's lines on this device (and shows them again).
import { useLayoutEffect, useRef, useState } from 'react';
import { TABLE_CHAT_MAX_CHARS, TABLE_CHAT_REACTIONS, tableChatChars } from '@trust-poker/core';
import type { TableSnapshot } from '../../model/snapshot';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { PlayerName } from '../names';
import '../screens/tableRules.css';

/** Show the character counter from this length on. */
const COUNT_FROM = TABLE_CHAT_MAX_CHARS - 30;

export function TableChatPanel({ s }: { s: TableSnapshot }) {
  const { t } = useI18n();
  const { port } = useApp();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  /** The reaction on its way (a click must show that something happens). */
  const [reacting, setReacting] = useState<number | null>(null);
  const [muted, setMuted] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLDivElement>(null);
  const lines = s.chat ?? [];

  useLayoutEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);

  const canWrite = s.mySeat !== null;
  const length = tableChatChars(text);
  const tooLong = length > TABLE_CHAT_MAX_CHARS;
  const toggleMute = (owner: string) =>
    setMuted((m) => {
      const k = owner.toLowerCase();
      const next = new Set(m);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const send = async () => {
    if (!text.trim() || tooLong || sending) return;
    setSending(true);
    try {
      await port.commands.sendTableChat(text);
      setText('');
    } catch {
      // The port showed a toast; the text stays for another try.
    } finally {
      setSending(false);
    }
  };

  const react = async (code: number) => {
    if (reacting !== null) return;
    setReacting(code);
    try {
      await port.commands.sendTableReaction(code); // failures end in a toast
    } finally {
      setReacting(null);
    }
  };

  return (
    <div className="tchat" data-testid="table-chat">
      <div className="tchat__lines" ref={list}>
        {lines.length === 0 && <p className="muted">{t('tableChat.empty')}</p>}
        {lines.map((l) => {
          const hidden = muted.has(l.owner.toLowerCase());
          return (
            <div key={l.id} className={`tchat__line${hidden ? ' tchat__line--muted' : ''}`} data-testid="table-chat-line">
              <span className="tchat__who" role="button" tabIndex={0} title={t(hidden ? 'tableChat.unmute' : 'tableChat.mute')} onClick={() => toggleMute(l.owner)} onKeyDown={(e) => e.key === 'Enter' && toggleMute(l.owner)}>
                <PlayerName address={l.owner} />
              </span>
              {hidden ? t('tableChat.hidden') : l.text !== null ? <span>{l.text}</span> : <span className="tchat__reaction">{TABLE_CHAT_REACTIONS[l.reaction ?? 0] ?? '?'}</span>}
            </div>
          );
        })}
      </div>
      {canWrite ? (
        <>
          <div className={`tchat__reactions${reacting !== null ? ' tchat__reactions--busy' : ''}`} role="group" aria-label={t('tableChat.reaction')} aria-busy={reacting !== null}>
            {TABLE_CHAT_REACTIONS.map((r, i) => (
              <button
                key={i}
                type="button"
                className={reacting === i ? 'tchat__react--sending' : undefined}
                disabled={reacting !== null}
                aria-pressed={reacting === i}
                onClick={() => void react(i)}
                data-testid={`table-chat-reaction-${i}`}
              >
                {r}
              </button>
            ))}
          </div>
          {reacting !== null && (
            <span className="field__hint tchat__sending" role="status">
              <span className="spinner" /> {t('tableChat.sending')}
            </span>
          )}
          <form
            className="tchat__form"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <input className={`input${tooLong ? ' input--invalid' : ''}`} value={text} placeholder={t('tableChat.placeholder')} aria-label={t('tableChat.placeholder')} onChange={(e) => setText(e.target.value)} data-testid="table-chat-input" />
            <button className="btn btn--sm btn--primary" type="submit" disabled={!text.trim() || tooLong || sending} aria-label={t('tableChat.send')} data-testid="table-chat-send">
              {sending ? <span className="spinner" /> : <Icon name="send" size={15} />}
            </button>
          </form>
          {length >= COUNT_FROM && <span className={tooLong ? 'field__error' : 'field__hint'}>{t('tableChat.count', { n: length, max: TABLE_CHAT_MAX_CHARS })}</span>}
        </>
      ) : (
        <p className="field__hint">{t('tableChat.seatedOnly')}</p>
      )}
      <p className="field__hint">{t('tableChat.public')}</p>
    </div>
  );
}
