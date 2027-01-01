// SPDX-License-Identifier: MIT OR Apache-2.0
// Table rules (PROTOCOL §4.1–§4.3, CLIENT §4): the table's name, bot limits per kind and chat
// switch, shown where a player chooses a table (lobby row, preview, table header) and set in the
// create form; the host of a private table changes the chat later (TableRulesDialog). Private tables
// admit no bots.
import { useState } from 'react';
import { isZeroAddress, type TableInfo, type TableParams } from '../../model/types';
import { botLimitsFit } from '../../model/tableParams';
import type { TableRules } from '../../port/port';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { Dialog, Seg, Switch, Tip } from '../kit/kit';
import { PlayerName } from '../names';
import './tableRules.css';

/** "Name · #id", or "#id · 6-max" without a name. */
export function tableTitle(t: (k: MsgKey) => string, tableId: bigint, p: Pick<TableParams, 'name' | 'maxSeats'>): string {
  if (p.name) return `${p.name} · #${tableId}`;
  return `#${tableId} · ${p.maxSeats === 2 ? t('lobby.filter.hu') : `${p.maxSeats}-max`}`;
}

/** One plain sentence about bots and chat: the create form's summary and the preview's line. */
export function rulesSummary(t: (k: MsgKey, vars?: Record<string, string | number>) => string, r: TableRules): string {
  const bots = r.maxMediumBots + r.maxStrongBots === 0 ? t('rules.summary.noBots') : t('rules.summary.bots', { m: r.maxMediumBots, s: r.maxStrongBots });
  return `${bots} ${t(r.chat ? 'rules.summary.chatOn' : 'rules.summary.chatOff')}`;
}

/** Lobby filters by the rules (CLIENT §4): any table, only tables with it, only without. */
export type RulesFilter = 'all' | 'yes' | 'no';

export const botsAllowed = (p: Pick<TableParams, 'maxMediumBots' | 'maxStrongBots'>) => p.maxMediumBots + p.maxStrongBots > 0;

/** The rules a table shows: bot limits and chat (a lobby summary or the table's parameters). */
type Rules = Pick<TableParams, 'maxMediumBots' | 'maxStrongBots' | 'chat'>;

/** What the "Table rules" block shows: a lobby summary, or the open table's (`tableInfoFromView`). */
export type RulesInfo = Pick<TableInfo, 'maxSeats' | 'isPrivate' | 'host' | 'maxMediumBots' | 'maxStrongBots' | 'chat'>;

export function rulesMatch(p: Rules, bots: RulesFilter, chat: RulesFilter): boolean {
  return (bots === 'all' || (bots === 'yes') === botsAllowed(p)) && (chat === 'all' || (chat === 'yes') === p.chat);
}

/**
 * Small icons in the lobby's table lists: a robot where bots may sit, a speech
 * bubble where the chat is on, each with a tooltip; nothing where they are not allowed.
 */
export function RulesIcons({ params }: { params: Rules }) {
  const { t } = useI18n();
  const bots = botsAllowed(params);
  if (!bots && !params.chat) return null;
  return (
    <span className="rules-icons" data-testid="rules-icons">
      {bots && (
        <Tip text={t('rules.summary.bots', { m: params.maxMediumBots, s: params.maxStrongBots })}>
          <span className="rules-icon" aria-label={t('rules.summary.bots', { m: params.maxMediumBots, s: params.maxStrongBots })} data-testid="rules-icon-bots">
            <Icon name="bot" size={15} />
          </span>
        </Tip>
      )}
      {params.chat && (
        <Tip text={t('rules.summary.chatOn')}>
          <span className="rules-icon" aria-label={t('rules.summary.chatOn')} data-testid="rules-icon-chat">
            <Icon name="chat" size={15} />
          </span>
        </Tip>
      )}
    </span>
  );
}

/**
 * The lobby's two rule filters: bots and chat, each any / with / without. Tables with real money
 * admit no bots (CLIENT §1.1): no filter for them there.
 */
export function RulesFilters({ bots, chat, onBots, onChat }: { bots: RulesFilter; chat: RulesFilter; onBots: (v: RulesFilter) => void; onChat: (v: RulesFilter) => void }) {
  const { t } = useI18n();
  const { state } = useApp();
  return (
    <>
      {!state.network.real && (
        <Seg
          label={t('rules.bots')}
          value={bots}
          onChange={onBots}
          options={[
            { value: 'all', label: <Icon name="bot" size={15} aria-label={t('lobby.filter.bots.all')} /> },
            { value: 'yes', label: t('lobby.filter.bots.yes') },
            { value: 'no', label: t('lobby.filter.bots.no') },
          ]}
        />
      )}
      <Seg
        label={t('rules.chat')}
        value={chat}
        onChange={onChat}
        options={[
          { value: 'all', label: <Icon name="chat" size={15} aria-label={t('lobby.filter.chat.all')} /> },
          { value: 'yes', label: t('lobby.filter.chat.yes') },
          { value: 'no', label: t('lobby.filter.chat.no') },
        ]}
      />
    </>
  );
}

/** Short badges for the table header: bots allowed (or none) and chat. */
export function RulesBadges({ params }: { params: Rules }) {
  const { t } = useI18n();
  const bots = params.maxMediumBots + params.maxStrongBots;
  return (
    <span className="rules-badges" data-testid="rules-badges">
      <span className={`badge${bots ? ' badge--info' : ''}`} title={bots ? t('rules.bots.upTo', { m: params.maxMediumBots, s: params.maxStrongBots }) : t('rules.bots.none')}>
        <Icon name="bot" size={12} />
        {bots ? t('rules.badge.bots', { n: bots }) : t('rules.bots.none')}
      </span>
      <span className={`badge${params.chat ? ' badge--ok' : ''}`}>
        <Icon name="chat" size={12} />
        {t(params.chat ? 'rules.chat.on' : 'rules.chat.off')}
      </span>
    </span>
  );
}

/** A 0..max number with − and + buttons; `disabled` turns both off. */
export function Counter({ label, value, max, onChange, disabled = false, testId }: { label: string; value: number; max: number; onChange: (v: number) => void; disabled?: boolean; testId?: string }) {
  return (
    <div className="counter" role="group" aria-label={label} data-testid={testId}>
      <button type="button" className="btn btn--sm btn--ghost" disabled={disabled || value <= 0} onClick={() => onChange(value - 1)} aria-label={`${label} −`}>
        −
      </button>
      <span className="counter__value num">{value}</span>
      <button type="button" className="btn btn--sm btn--ghost" disabled={disabled || value >= max} onClick={() => onChange(value + 1)} aria-label={`${label} +`}>
        +
      </button>
    </div>
  );
}

/** The line about bots: what the limits mean, or why there are none (a private table; real money). */
function BotsNote({ isPrivate }: { isPrivate: boolean }) {
  const { t } = useI18n();
  const { state } = useApp();
  if (!isPrivate || state.network.real) return <p className="field__hint">{t('rules.bots.hint')}</p>;
  return (
    <div className="callout callout--info" data-testid="rules-bots-private">
      <Icon name="bot" />
      <span>{t('rules.bots.private')}</span>
    </div>
  );
}

function ChatSwitch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const { t } = useI18n();
  return (
    <div className="toggle-row">
      <div>
        <b className="row" style={{ gap: 8 }}>
          <Icon name="chat" size={16} />
          {t('rules.chat')}
        </b>
        <p>{t('rules.chat.text')}</p>
      </div>
      <span data-testid="rules-chat">
        <Switch checked={checked} onChange={onChange} />
      </span>
    </div>
  );
}

/**
 * The create form's bot counters and chat switch with the plain summary under them. The counters
 * never let the sum pass `maxSeats − 1`. At a private table they are off, with a note that says so;
 * with real money there are none: a table there admits no bots (CLIENT §1.1).
 */
export function RulesFields({ maxSeats, isPrivate, value, onChange }: { maxSeats: number; isPrivate: boolean; value: TableRules; onChange: (v: TableRules) => void }) {
  const { t } = useI18n();
  const { state } = useApp();
  const room = maxSeats - 1;
  const set = (patch: Partial<TableRules>) => onChange({ ...value, ...patch });
  // The reason stands above the counters it turns off: on a phone they may be all that is in view.
  const locked = isPrivate && !state.network.real;
  const row = `rules-fields__row${locked ? ' rules-fields__row--off' : ''}`;
  return (
    <div className="rules-fields">
      {locked && <BotsNote isPrivate />}
      {!state.network.real && (
        <>
          <div className={row}>
            <span>
              <b>{t('rules.bots.medium')}</b>
            </span>
            <Counter label={t('rules.bots.medium')} value={value.maxMediumBots} max={room - value.maxStrongBots} onChange={(n) => set({ maxMediumBots: n })} disabled={locked} testId="rules-medium" />
          </div>
          <div className={row}>
            <span>
              <b>{t('rules.bots.strong')}</b>
            </span>
            <Counter label={t('rules.bots.strong')} value={value.maxStrongBots} max={room - value.maxMediumBots} onChange={(n) => set({ maxStrongBots: n })} disabled={locked} testId="rules-strong" />
          </div>
        </>
      )}
      {!locked && <BotsNote isPrivate={false} />}
      {!botLimitsFit(maxSeats, value.maxMediumBots, value.maxStrongBots) && <p className="field__error">{t('rules.err.bots', { max: room })}</p>}
      <ChatSwitch checked={value.chat} onChange={(chat) => set({ chat })} />
      <p className="rules-summary" data-testid="rules-summary">
        {rulesSummary(t, value)}
      </p>
    </div>
  );
}

/** The preview's and the table's "Table rules" block: creator, bots, chat, who may change them. */
export function TableRulesBlock({ tableId, info, isHost }: { tableId: bigint; info: RulesInfo; isHost: boolean }) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const p = info;
  const priv = info.isPrivate;
  return (
    <div className="rules-block" data-testid="rules-block">
      <div className="section-title" style={{ margin: 0 }}>
        {t('rules.title')}
      </div>
      <dl className="kv">
        <dt>{t('lobby.preview.host')}</dt>
        <dd>{isZeroAddress(info.host) ? '—' : <PlayerName address={info.host} />}</dd>
        <dt>{t('rules.bots')}</dt>
        <dd>{p.maxMediumBots + p.maxStrongBots === 0 ? t('rules.bots.none') : t('rules.bots.upTo', { m: p.maxMediumBots, s: p.maxStrongBots })}</dd>
        <dt>{t('rules.chat')}</dt>
        <dd>{t(p.chat ? 'rules.chat.on' : 'rules.chat.off')}</dd>
      </dl>
      <p className="field__hint">{t(priv ? 'rules.hostCanChange' : 'rules.fixed')}</p>
      {p.maxMediumBots + p.maxStrongBots > 0 && <p className="field__hint">{t('rules.bots.untracked')}</p>}
      {priv && isHost && (
        <button className="btn btn--sm" onClick={() => setEditing(true)} data-testid="rules-edit">
          <Icon name="sliders" size={15} />
          {t('rules.edit')}
        </button>
      )}
      {editing && <TableRulesDialog tableId={tableId} info={info} onClose={() => setEditing(false)} />}
    </div>
  );
}

/**
 * PROTOCOL §4.3: the host of a private table changes the chat switch. Private tables admit no bots:
 * saving also clears the limits of a table that has them.
 */
export function TableRulesDialog({ tableId, info, onClose }: { tableId: bigint; info: RulesInfo; onClose: () => void }) {
  const { t } = useI18n();
  const { port } = useApp();
  const [chat, setChat] = useState(info.chat);
  const [busy, setBusy] = useState(false);
  const same = chat === info.chat && !botsAllowed(info);
  return (
    <Dialog
      title={t('rules.chat')}
      subtitle={t('rules.dialog.text')}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn btn--primary"
            disabled={same || busy}
            data-testid="rules-save"
            onClick={async () => {
              setBusy(true);
              try {
                await port.commands.setTableRules(tableId, { maxMediumBots: 0, maxStrongBots: 0, chat });
                onClose();
              } catch {
                // the port shows the error
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <span className="spinner" />}
            {t('rules.save')}
          </button>
        </>
      }
    >
      <div className="rules-fields">
        <BotsNote isPrivate />
        <ChatSwitch checked={chat} onChange={setChat} />
      </div>
    </Dialog>
  );
}
