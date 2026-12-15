// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby chat panel (docs/CLIENT.md §4.3): the messages of the last minutes from public Nostr
// relays, newest at the bottom; names of verified senders from the nickname registry. Text is
// shown as plain text (no links, no markup). Writing needs the master secret on this device.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CHAT_MAX_CHARS, chatLength } from '@trust-poker/core';
import { useI18n } from '../../i18n';
import type { ChatLine } from '../../port/port';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { PlayerName } from '../names';
import { setupGateHref } from './SetupWizard';

/** Show the character counter from this length on. */
const COUNT_FROM = CHAT_MAX_CHARS - 40;

export function LobbyChat() {
  const { t, lang, fmt } = useI18n();
  const { state, port } = useApp();
  const chat = state.chat;
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  /** The list is scrolled to the bottom: new lines keep it there. */
  const stick = useRef(true);

  useEffect(() => {
    port.commands.watchChat(true);
    return () => port.commands.watchChat(false);
  }, [port]);

  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [chat.lines.length]);

  if (!chat.enabled) return null;
  const canWrite = state.setup.masterReady && state.setup.wallet !== 'none';
  const length = chatLength(text);
  const tooLong = length > CHAT_MAX_CHARS;
  const time = (at: number) => new Date(at).toLocaleTimeString(lang === 'en' ? 'en-GB' /* 24-hour clock */ : fmt.locale, { hour: '2-digit', minute: '2-digit' });

  const send = async () => {
    if (!text.trim() || tooLong || sending) return;
    setSending(true);
    try {
      await port.commands.sendChat(text);
      setText('');
      stick.current = true;
    } catch {
      // The port showed a toast; the text stays for another try.
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="panel chat" data-testid="lobby-chat">
      <div className="panel__head chat__head">
        <h3 className="row" style={{ gap: 8 }}>
          <Icon name="chat" size={17} />
          {t('chat.title')}
        </h3>
        <span className="grow" />
        <span className={`chat__status${chat.connected > 0 ? ' chat__status--on' : ''}`} title={t('chat.relays.title')} data-testid="chat-status">
          <span className="dot" />
          {chat.connected > 0 ? t('chat.relays', { n: chat.connected, m: chat.relays }) : t('chat.connecting')}
        </span>
      </div>
      <div
        className="chat__list"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
        }}
        aria-live="polite"
        data-testid="chat-list"
      >
        {chat.lines.length === 0 ? <p className="muted chat__empty">{t('chat.empty')}</p> : chat.lines.map((l) => <Line key={l.id} l={l} time={time(l.at)} />)}
      </div>
      {canWrite ? (
        <form
          className="chat__form"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            className={`input${tooLong ? ' input--invalid' : ''}`}
            value={text}
            placeholder={t('chat.placeholder')}
            onChange={(e) => setText(e.target.value)}
            aria-label={t('chat.placeholder')}
            aria-invalid={tooLong}
            data-testid="chat-input"
          />
          <button className="btn btn--primary btn--icon" disabled={!text.trim() || tooLong || sending} title={t('chat.send')} aria-label={t('chat.send')} data-testid="chat-send">
            <Icon name="send" size={16} />
          </button>
          {length >= COUNT_FROM && (
            <span className={`chat__count num${tooLong ? ' chat__count--over' : ''}`} data-testid="chat-count">
              {length}/{CHAT_MAX_CHARS}
            </span>
          )}
        </form>
      ) : (
        <p className="chat__connect muted">
          {t('chat.connectToWrite')}{' '}
          <a href={setupGateHref('#/lobby')} data-testid="chat-connect">
            {t('chat.connect')}
          </a>
        </p>
      )}
      <p className="chat__note dim">{t('chat.note')}</p>
    </section>
  );
}

function Line({ l, time }: { l: ChatLine; time: string }) {
  const { t } = useI18n();
  return (
    <div className={`chat-line${l.mine ? ' chat-line--mine' : ''}${l.state !== 'sent' ? ` chat-line--${l.state}` : ''}`} data-testid="chat-line">
      <time className="chat-line__time num dim">{time}</time>
      {l.owner ? (
        <PlayerName address={l.owner} className="chat-line__name" />
      ) : (
        <span className="pname pname--addr mono chat-line__name" title={t('chat.unverified.title')}>
          {t('chat.unverified', { id: l.pubkey.slice(0, 6) })}
        </span>
      )}
      <span className="chat-line__text">{l.text}</span>
      {l.state === 'sending' && <span className="dim" title={t('chat.sending')}> …</span>}
      {l.state === 'failed' && (
        <span className="chat-line__failed" title={t('chat.failed')}>
          <Icon name="alert" size={14} />
        </span>
      )}
    </div>
  );
}
