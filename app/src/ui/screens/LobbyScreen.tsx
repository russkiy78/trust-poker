// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby (CLIENT.md §4): the tables where someone sits (PROTOCOL §4.6, live/lobby.ts), public
// tables nobody has sat at for less than the age the player sets (one hour by default), plus
// tables created on this device and tables with an invite. Beta default: private (invite-only)
// tables are promoted in their own section; public tables are labelled "open to anyone". Invite
// join, create-table dialog, preview of the selected table. The header counts the listed tables.
// "Players now" lists everyone seated at the listed tables and what they are doing. The lobby
// chat sits under the preview (LobbyChat.tsx, §4.3).
import { useEffect, useMemo, useState } from 'react';
import type { Hex } from 'viem';
import { parseInviteLink } from '../../live/invites';
import { firstFreeSeat, isStaleTable, parseHideEmptyHours, playersNow, seatedCount, seatsOwner, type PlayerNow } from '../../model/lobby';
import type { LobbyTable } from '../../model/snapshot';
import { HandState, SeatStatus, TableMode, sameAddress } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { SwitchMoneyDialog } from '../app/MoneySwitch';
import { href, navigate, type Route } from '../app/router';
import { Page } from '../app/Shell';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { CopyButton, Dialog, Identicon, Seg } from '../kit/kit';
import { NARROW, useMedia } from '../kit/media';
import { PlayerName, useLabel, useNameOf } from '../names';
import { usePrefs } from '../prefs';
import { clock } from '../../port/clock';
import { seatGeometry } from '../table/geometry';
import { CreateTableDialog } from './CreateTableDialog';
import { PrivateTableActions } from './PrivateTableActions';
import { RulesFilters, RulesIcons, TableRulesBlock, rulesMatch, tableTitle, type RulesFilter } from './TableRules';
import { FinishingHands } from './FinishingHands';
import { LobbyChat } from './LobbyChat';
import { stateLabel } from './handStateLabel';
import { setupGateHref, useSetupProgress } from './SetupWizard';
import { openTable, tableHash } from '../tableWindow';

type SizeFilter = 'all' | 'hu' | 'six' | 'nine';
type Role = 'host' | 'seated' | 'invited';

const tableName = (t: (k: MsgKey) => string, x: LobbyTable) => tableTitle(t, x.tableId, x.info);

function SeatDots({ x, me }: { x: LobbyTable; me: string | undefined }) {
  return (
    <span className="seatdots">
      {x.seats.slice(0, x.info.maxSeats).map((s, i) => (
        <i key={i} className={sameAddress(s.owner, me) ? 'me' : s.status !== SeatStatus.Empty ? 'on' : ''} />
      ))}
    </span>
  );
}

export function LobbyScreen({ create, invite }: { create: boolean; invite?: Extract<Route, { name: 'join' }> }) {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const desktop = state.shell === 'desktop';
  const me = state.account.wallet?.owner;
  const maxEmpty = usePrefs().prefs.hideEmptyHours * 3600;
  const [size, setSize] = useState<SizeFilter>('all');
  // Filter public tables by their rules.
  const [botsFilter, setBotsFilter] = useState<RulesFilter>('all');
  const [chatFilter, setChatFilter] = useState<RulesFilter>('all');
  const [sel, setSel] = useState<bigint | null>(invite?.tableId ?? null);
  // One column (a phone): the selected table's details open as a sheet over the list (CLIENT.md §6).
  const narrow = useMedia(NARROW);
  const [sheet, setSheet] = useState(false);
  const pick = (id: bigint) => {
    setSel(id);
    setSheet(true);
  };
  const [inviteText, setInviteText] = useState('');
  /** A pasted invite to a table of the other money (CLIENT §1.1). */
  const [otherInvite, setOtherInvite] = useState<{ real: boolean; hash: string } | null>(null);

  useEffect(() => {
    if (invite?.key) void port.commands.acceptInvite(invite.tableId, invite.key as Hex);
  }, [invite?.tableId, invite?.key, port]);
  // Creating a table needs a finished setup: the connection wizard opens first (CLIENT §4.1).
  const setup = useSetupProgress();
  useEffect(() => {
    if (create && !setup.complete && state.boot.kind === 'ready' && setup.known) navigate(setupGateHref('#/lobby/create'));
  }, [create, setup.complete, state.boot.kind, setup.known]);

  const isMine = (x: LobbyTable) => seatsOwner(x, me);
  const isHost = (x: LobbyTable) => state.myAddresses.some((a) => sameAddress(a, x.info.host) || sameAddress(a, x.info.hostOperator));
  const roleOf = (x: LobbyTable): Role | null => (isHost(x) ? 'host' : isMine(x) ? 'seated' : state.invites.includes(x.tableId) ? 'invited' : null);

  // Private tables this account can use: hosted, seated or holding an invite; a table closed or
  // removed on this device only while the account sits there (CLIENT §3 "Closing a private table").
  const privateRows = useMemo(
    () => state.lobby.filter((x) => x.info.isPrivate && roleOf(x) !== null && (isMine(x) || !state.hiddenTables.includes(x.tableId))),
    [state.lobby, state.invites, state.hiddenTables, me],
  );
  // Public tables nobody has sat at for longer than the player's age are not listed (CLIENT §4).
  const publicTables = useMemo(() => state.lobby.filter((x) => !x.info.isPrivate && !isStaleTable(x, clock.now(), maxEmpty)), [state.lobby, maxEmpty]);
  const publicRows = useMemo(
    () =>
      publicTables
        .filter((x) => {
          const n = x.info.maxSeats;
          return size === 'all' || (size === 'hu' && n === 2) || (size === 'six' && n >= 3 && n <= 6) || (size === 'nine' && n >= 7);
        })
        .filter((x) => rulesMatch(x.info, botsFilter, chatFilter))
        .sort((a, b) => Number(isMine(b)) - Number(isMine(a)) || Number(a.info.bigBlind - b.info.bigBlind)),
    [publicTables, size, botsFilter, chatFilter, me],
  );
  // The tables both lists show before the size and rules filters.
  const listed = privateRows.length + publicTables.length;
  const selected = state.lobby.find((x) => x.tableId === sel) ?? privateRows[0] ?? publicRows[0];
  // People, not seats: a player at three tables counts once (as in "Players now").
  const players = playersNow(state.lobby).length;
  const running = state.lobby.filter((x) => x.handState !== HandState.Idle).length;
  const ROLE: Record<Role, { key: MsgKey; cls: string }> = {
    host: { key: 'lobby.role.host', cls: 'badge--gold' },
    seated: { key: 'lobby.role.seated', cls: 'badge--ok' },
    invited: { key: 'lobby.role.invited', cls: 'badge--info' },
  };

  return (
    <Page
      title={t('lobby.title')}
      subtitle={t('lobby.subtitle')}
      actions={
        <>
          <div className="stats">
            <div className="stat">
              <b className="num" data-testid="lobby-stat-tables">{listed}</b>
              <span>{t('lobby.stats.tables')}</span>
            </div>
            <button
              className="stat stat--link"
              onClick={() => document.querySelector('[data-testid="players-now"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              title={t('lobby.now.title')}
              data-testid="lobby-stat-players"
            >
              <b className="num">{players}</b>
              <span>{t('lobby.stats.players')}</span>
            </button>
            <div className="stat">
              <b className="num">{running}</b>
              <span>{t('lobby.stats.inHand')}</span>
            </div>
          </div>
          <a className="btn btn--primary btn--lg" href="#/lobby/create">
            <Icon name="plus" size={18} />
            {t('lobby.create')}
          </a>
        </>
      }
    >
      {invite && state.staleInvites.includes(invite.tableId) && (
        <div className="callout" role="alert" style={{ marginBottom: 16 }} data-testid="invite-stale">
          <Icon name="alert" />
          <span className="grow">{t('lobby.invite.stale', { id: String(invite.tableId) })}</span>
        </div>
      )}
      {invite && !state.staleInvites.includes(invite.tableId) && (
        <div className="callout callout--info" style={{ marginBottom: 16 }} data-testid="invite-callout">
          <Icon name="link" />
          <span className="grow">{t(state.setup.wallet === 'connected' ? 'lobby.invited' : 'lobby.invited.connect', { id: String(invite.tableId) })}</span>
          {state.setup.wallet === 'connected' ? (
            <a
              className="btn btn--sm btn--primary"
              href={tableHash(invite.tableId)}
              onClick={(e) => {
                e.preventDefault();
                openTable(invite.tableId, { desktop });
              }}
              data-testid="invite-open"
            >
              {t('lobby.open')}
            </a>
          ) : (
            <a className="btn btn--sm btn--primary" href={setupGateHref(`#/join/${invite.tableId}/${invite.key}`)} data-testid="invite-connect">
              {t('onb.connect')}
            </a>
          )}
        </div>
      )}
      <div className="lobby">
        <div className="stack" style={{ gap: 22 }}>
          <FinishingHands />
          <section className="private">
            <div className="private__head">
              <div className="private__icon">
                <Icon name="lock" size={20} />
              </div>
              <div className="grow">
                <h2>{t('lobby.private.title')}</h2>
                <p>{t('lobby.private.text')}</p>
              </div>
              <form
                className="invite"
                onSubmit={(e) => {
                  e.preventDefault();
                  const m = parseInviteLink(inviteText);
                  if (!m) return;
                  const real = m.mode === null ? state.network.real : m.mode === 'real';
                  if (real === state.network.real) navigate({ name: 'join', tableId: m.tableId, key: m.key });
                  else setOtherInvite({ real, hash: href({ name: 'join', tableId: m.tableId, key: m.key }) });
                }}
              >
                <input className="input" placeholder={t('lobby.invite.placeholder')} value={inviteText} onChange={(e) => (setInviteText(e.target.value), setOtherInvite(null))} />
                <button className="btn" disabled={!inviteText}>
                  <Icon name="link" size={16} />
                  {t('lobby.invite.join')}
                </button>
              </form>
              {otherInvite && state.network.other !== null && (
                <SwitchMoneyDialog real={otherInvite.real} hash={otherInvite.hash} title={t(otherInvite.real ? 'mode.invite.cash' : 'mode.invite.test')} onClose={() => setOtherInvite(null)} />
              )}
            </div>
            {otherInvite && state.network.other === null && (
              <p className="field__error" role="alert" data-testid="invite-no-real">
                {t('mode.invite.none')}
              </p>
            )}
            {privateRows.length === 0 ? (
              <p className="muted">{t('lobby.private.empty')}</p>
            ) : (
              <div className="pcards">
                {privateRows.map((x) => {
                  const p = x.info;
                  const st = stateLabel(t, x);
                  const role = roleOf(x)!;
                  return (
                    <button key={String(x.tableId)} className="pcardrow" aria-pressed={selected?.tableId === x.tableId} onClick={() => pick(x.tableId)} onDoubleClick={() => openTable(x.tableId, { desktop })} data-testid={`private-row-${x.tableId}`}>
                      <div className="row">
                        <b>{tableName(t, x)}</b>
                        <RulesIcons params={p} />
                        <span className={`badge ${ROLE[role].cls}`}>{t(ROLE[role].key)}</span>
                      </div>
                      <div className="row num">
                        <b>
                          {fmt.chips(p.smallBlind)}/{fmt.chips(p.bigBlind)}
                        </b>
                        <span className="muted">
                          {fmt.chips(p.minBuyIn)}–{fmt.chips(p.maxBuyIn)}
                        </span>
                      </div>
                      <div className="row pcardrow__status">
                        <SeatDots x={x} me={me} />
                        <span className="num dim">
                          {seatedCount(x)}/{p.maxSeats}
                        </span>
                        <span className="grow" />
                        <ModeBadge mode={p.mode} />
                        <span className={`badge${st.live ? ' badge--ok' : ''}`}>
                          {st.live && <span className="dot" />}
                          {st.text}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section>
            <div className="toolbar">
              <div>
                <h2 className="row" style={{ gap: 8 }}>
                  <Icon name="globe" size={18} />
                  {t('lobby.public.title')}
                </h2>
                <p className="muted" style={{ marginTop: 4 }}>
                  {t('lobby.public.text')}
                </p>
              </div>
              <span className="grow" />
              {/* The filters wrap as one group, right-aligned, never one of them alone on a line. */}
              <div className="toolbar__filters">
                <HideEmptyField />
                <RulesFilters bots={botsFilter} chat={chatFilter} onBots={setBotsFilter} onChat={setChatFilter} />
                <Seg
                  value={size}
                  onChange={setSize}
                  options={[
                    { value: 'all', label: t('lobby.filter.all') },
                    { value: 'hu', label: t('lobby.filter.hu') },
                    { value: 'six', label: t('lobby.filter.six') },
                    { value: 'nine', label: t('lobby.filter.nine') },
                  ]}
                />
              </div>
            </div>
            <div className="panel">
              <table className="tlist">
                <thead>
                  <tr>
                    <th>{t('lobby.col.table')}</th>
                    <th>{t('lobby.col.stakes')}</th>
                    <th>{t('lobby.col.players')}</th>
                    <th>{t('lobby.col.buyin')}</th>
                    <th>{t('lobby.col.mode')}</th>
                    <th>{t('lobby.col.state')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {publicRows.length === 0 && (
                    <tr>
                      <td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 30 }}>
                        {t('lobby.empty')}
                      </td>
                    </tr>
                  )}
                  {publicRows.map((x) => {
                    const p = x.info;
                    const st = stateLabel(t, x);
                    const mine = isMine(x);
                    // Not seated and a seat is free: "Join" opens the table with the buy-in dialog.
                    const join = mine ? -1 : firstFreeSeat(x);
                    return (
                      <tr key={String(x.tableId)} aria-selected={selected?.tableId === x.tableId} onClick={() => pick(x.tableId)} onDoubleClick={() => openTable(x.tableId, { desktop })}>
                        <td>
                          <div className="tname">
                            <span>
                              <span>
                                {tableName(t, x)}
                                <RulesIcons params={p} />
                              </span>
                              <small>{mine ? t('lobby.mine') : t('lobby.openToAnyone')}</small>
                            </span>
                          </div>
                        </td>
                        <td className="num">
                          <b>
                            {fmt.chips(p.smallBlind)}/{fmt.chips(p.bigBlind)}
                          </b>
                        </td>
                        <td className="num">
                          <SeatDots x={x} me={me} />
                          {seatedCount(x)}/{p.maxSeats}
                        </td>
                        <td className="num dim">
                          {fmt.chips(p.minBuyIn)}–{fmt.chips(p.maxBuyIn)}
                        </td>
                        <td>
                          <ModeBadge mode={p.mode} />
                        </td>
                        <td>
                          <span className={`badge${st.live ? ' badge--ok' : ''}`}>
                            {st.live && <span className="dot" />}
                            {st.text}
                          </span>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <a
                            className={`btn btn--sm${mine ? ' btn--primary' : ''}`}
                            href={join >= 0 ? tableHash(x.tableId, join) : tableHash(x.tableId)}
                            onClick={(e) => {
                              e.stopPropagation();
                              e.preventDefault();
                              openTable(x.tableId, join >= 0 ? { seat: join, desktop } : { desktop });
                            }}
                            data-testid={`lobby-row-${x.tableId}`}
                          >
                            {mine ? t('lobby.open') : join >= 0 ? t('lobby.join') : t('lobby.watch')}
                          </a>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <PlayersNow me={me} selected={selected?.tableId} onSelect={pick} />
        </div>
        <div className="lobby__side">
          {!narrow && <Preview x={selected} me={me} host={!!selected && isHost(selected)} canShare={!!selected && (isHost(selected) || state.invites.includes(selected.tableId))} />}
          <LobbyChat />
        </div>
      </div>
      {narrow && sheet && selected && (
        <Preview x={selected} me={me} host={isHost(selected)} canShare={isHost(selected) || state.invites.includes(selected.tableId)} onClose={() => setSheet(false)} />
      )}
      {create && setup.complete && <CreateTableDialog onClose={() => navigate('#/lobby')} />}
    </Page>
  );
}

/**
 * "Hide empty for more than N h": the age after which
 * public tables nobody has sat at leave the list, a per-device preference (prefs.tsx), one hour by
 * default, at most MAX_HIDE_EMPTY_HOURS. The text is saved as soon as it is a valid age; an invalid
 * one is outlined and restored on blur.
 */
function HideEmptyField() {
  const { t, fmt } = useI18n();
  const { prefs, set } = usePrefs();
  // The language's decimal separator ("1,5" in German), no grouping, every digit kept.
  const dec = new Intl.NumberFormat(fmt.locale).formatToParts(0.5).find((p) => p.type === 'decimal')?.value ?? '.';
  const shown = (h: number) => String(h).replace('.', dec);
  const [text, setText] = useState(() => shown(prefs.hideEmptyHours));
  // Changed in another window (the storage event in prefs.tsx): show the new value.
  useEffect(() => {
    if (parseHideEmptyHours(text) !== prefs.hideEmptyHours) setText(shown(prefs.hideEmptyHours));
  }, [prefs.hideEmptyHours]);
  const valid = parseHideEmptyHours(text) !== null;
  return (
    <label className="hide-empty" title={t('lobby.filter.hideEmpty.title')}>
      <span>{t('lobby.filter.hideEmpty')}</span>
      <span className="input-affix">
        <input
          className={`input${valid ? '' : ' input--invalid'}`}
          inputMode="decimal"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const h = parseHideEmptyHours(e.target.value);
            if (h !== null && h !== prefs.hideEmptyHours) set({ hideEmptyHours: h });
          }}
          onBlur={() => {
            if (!valid) setText(shown(prefs.hideEmptyHours));
          }}
          aria-invalid={!valid}
          data-testid="lobby-hide-empty"
        />
        <span className="input-affix__suffix">{t('lobby.filter.hours')}</span>
      </span>
    </label>
  );
}

/** Rows shown before "Show all". */
const PLAYERS_NOW_SHOWN = 12;
const isBotName = (name: string | null) => !!name?.startsWith('bot_');

/**
 * Everyone seated at the tables this account can see, and what they are doing. People first, bots (names starting with `bot_`, CLIENT §4.2) after them. A click
 * selects the player's table for the preview, a double click opens it.
 */
function PlayersNow({ me, selected, onSelect }: { me: string | undefined; selected: bigint | undefined; onSelect: (id: bigint) => void }) {
  const { t } = useI18n();
  const { state } = useApp();
  const desktop = state.shell === 'desktop';
  const nameOf = useNameOf();
  const [all, setAll] = useState(false);
  const rows = playersNow(state.lobby).sort((a, b) => Number(isBotName(nameOf(a.owner))) - Number(isBotName(nameOf(b.owner))));
  const shown = all ? rows : rows.slice(0, PLAYERS_NOW_SHOWN);
  const activity = (r: PlayerNow): string =>
    r.activity === 'playing' ? stateLabel(t, r.table).text : t(`lobby.now.${r.activity}` as MsgKey);
  return (
    <section data-testid="players-now" style={{ scrollMarginTop: 80 }}>
      <div className="toolbar">
        <div>
          <h2 className="row" style={{ gap: 8 }}>
            <Icon name="users" size={18} />
            {t('lobby.now.title')}
            <span className="badge num">{rows.length}</span>
          </h2>
          <p className="muted" style={{ marginTop: 4 }}>
            {t('lobby.now.text')}
          </p>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="muted">{t('lobby.now.empty')}</p>
      ) : (
        <div className="pnow">
          {shown.map((r) => {
            const bot = isBotName(nameOf(r.owner));
            return (
              <button
                key={r.owner}
                className="pnow__row"
                aria-pressed={selected === r.table.tableId}
                onClick={() => onSelect(r.table.tableId)}
                onDoubleClick={() => openTable(r.table.tableId, { desktop })}
                data-testid="players-now-row"
              >
                <Identicon address={r.owner} size={28} />
                <span className="pnow__who">
                  <span className="row" style={{ gap: 6 }}>
                    <PlayerName address={r.owner} />
                    {sameAddress(r.owner, me) && <span className="badge badge--gold">{t('common.you')}</span>}
                    {bot && <span className="badge">{t('lobby.now.bot')}</span>}
                  </span>
                  <span className={`pnow__what pnow__what--${r.activity}`}>
                    {r.activity === 'playing' && <span className="dot" />}
                    {activity(r)}
                  </span>
                </span>
                <span className="pnow__where num">
                  #{String(r.table.tableId)}
                  {r.moreTables > 0 && <small title={t('lobby.now.moreTables', { n: r.moreTables })}>+{r.moreTables}</small>}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {rows.length > PLAYERS_NOW_SHOWN && (
        <button className="btn btn--sm btn--ghost" style={{ marginTop: 10 }} onClick={() => setAll(!all)} data-testid="players-now-all">
          {all ? t('lobby.now.fewer') : t('lobby.now.all', { n: rows.length })}
        </button>
      )}
    </section>
  );
}

/** PROTOCOL §4.1: the table's mode: what a player who leaves mid-hand does to the hand. */
function ModeBadge({ mode }: { mode: TableMode }) {
  const { t } = useI18n();
  const resilient = mode === TableMode.Resilient;
  return (
    <span className={`badge${resilient ? ' badge--info' : ''}`} title={t(resilient ? 'create.mode.resilient.text' : 'create.mode.strict.text')}>
      {t(resilient ? 'common.resilient' : 'common.strict')}
    </span>
  );
}

/** The selected table: beside the lists, or with `onClose` a sheet over them (one column). */
function Preview({ x, me, host, canShare, onClose }: { x: LobbyTable | undefined; me: string | undefined; host: boolean; canShare: boolean; onClose?: () => void }) {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const desktop = state.shell === 'desktop';
  const label = useLabel();
  const [link, setLink] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const rotate = async (tableId: bigint) => {
    if (!confirm(t('invite.rotate.confirm'))) return;
    setRotating(true);
    try {
      setLink(await port.commands.rotateInvite(tableId));
    } catch {
      // the port shows the error
    } finally {
      setRotating(false);
    }
  };
  useEffect(() => {
    setLink(null);
    if (x && canShare && x.info.isPrivate) void port.commands.inviteLinkFor(x.tableId).then(setLink, () => setLink(null));
  }, [x?.tableId, canShare, port]);
  if (!x) return <aside className="panel preview panel__body muted">{t('lobby.preview.select')}</aside>;
  const p = x.info;
  const seatedPlayers = x.seats.flatMap((st, seat) => (st.status === SeatStatus.Empty ? [] : [{ owner: st.owner, seat }]));
  const mineSeat = x.seats.findIndex((s) => s.status !== SeatStatus.Empty && sameAddress(s.owner, me));
  const join = mineSeat >= 0 ? -1 : firstFreeSeat(x);
  const priv = p.isPrivate;
  const badge = priv ? (
    <span className="badge badge--gold">
      <Icon name="lock" size={12} />
      {t('lobby.inviteOnly')}
    </span>
  ) : (
    <span className="badge">
      <Icon name="globe" size={12} />
      {t('lobby.openToAnyone')}
    </span>
  );
  const body = (
      <div className={`stack${onClose ? '' : ' panel__body'}`}>
        <div className="minitable">
          <div className="minitable__felt" />
          {Array.from({ length: p.maxSeats }, (_, i) => {
            const g = seatGeometry(i, mineSeat >= 0 ? mineSeat : 0, p.maxSeats);
            const s = x.seats[i]!;
            const on = s.status !== SeatStatus.Empty;
            if (!on && mineSeat < 0)
              // A free seat: take it straight from the lobby (the table opens with the buy-in dialog).
              return (
                <a
                  key={i}
                  className="minitable__seat minitable__seat--free"
                  style={{ left: `${g.seat.x}%`, top: `${g.seat.y}%` }}
                  href={tableHash(x.tableId, i)}
                  onClick={(e) => {
                    e.preventDefault();
                    openTable(x.tableId, { seat: i, desktop });
                  }}
                  title={t('lobby.preview.takeSeat', { n: i + 1 })}
                  aria-label={t('lobby.preview.takeSeat', { n: i + 1 })}
                  data-testid={`preview-seat-${i}`}
                >
                  <Icon name="plus" size={13} />
                </a>
              );
            return (
              <span key={i} className={`minitable__seat${on ? ' minitable__seat--on' : ''}${i === mineSeat ? ' minitable__seat--me' : ''}`} style={{ left: `${g.seat.x}%`, top: `${g.seat.y}%` }} title={on ? label(s.owner) : undefined}>
                {on && <Identicon address={s.owner} size={22} />}
              </span>
            );
          })}
        </div>
        {mineSeat < 0 && firstFreeSeat(x) >= 0 && <p className="field__hint" style={{ textAlign: 'center', marginTop: -4 }}>{t('lobby.preview.sitHint')}</p>}
        {seatedPlayers.length > 0 && (
          <div className="preview-players" data-testid="preview-players">
            {seatedPlayers.map(({ owner, seat }) => (
              <span key={seat} className="preview-player">
                <Identicon address={owner} size={16} />
                <PlayerName address={owner} />
              </span>
            ))}
          </div>
        )}
        {/* PROTOCOL §4.1: the creator (owner wallet), bots and chat, and who may change them. */}
        <TableRulesBlock tableId={x.tableId} info={x.info} isHost={host} />
        <dl className="kv">
          <dt>{t('lobby.preview.blinds')}</dt>
          <dd className="num">
            {fmt.chips(p.smallBlind)} / {fmt.chips(p.bigBlind)}
          </dd>
          <dt>{t('lobby.preview.buyin')}</dt>
          <dd className="num">
            {fmt.chips(p.minBuyIn)} – {fmt.chips(p.maxBuyIn)}
          </dd>
          <dt>{t('lobby.preview.bond')}</dt>
          <dd className="num">{fmt.chips(p.bond)}</dd>
          <dt>{t('lobby.preview.mode')}</dt>
          <dd>{p.mode === TableMode.Resilient ? t('common.resilient') : t('common.strict')}</dd>
          {p.dynamicPenalty > 0 && (
            <>
              <dt>{t('table.info.dynamic')}</dt>
              <dd className="num" title={t('create.dynamic.text')}>
                {t('table.info.dynamic.value', { n: p.dynamicPenalty })}
              </dd>
            </>
          )}
          <dt>{t('lobby.preview.action')}</dt>
          <dd className="num">{t('common.seconds', { n: p.actionTimeout })}</dd>
          {/* Known when someone sits there or the table was seen open; else not read (no full view). */}
          {(x.handId > 0n || seatedCount(x) > 0) && (
            <>
              <dt>{t('lobby.preview.hands')}</dt>
              <dd className="num">{String(x.handId)}</dd>
            </>
          )}
        </dl>
        {link && (
          <div className="invite-box" data-testid="preview-invite">
            <Icon name="link" size={16} />
            <code>{link}</code>
            <CopyButton text={link} small />
          </div>
        )}
        {link && host && (
          <button className="btn btn--sm" disabled={rotating} onClick={() => void rotate(x.tableId)} data-testid="preview-rotate">
            {rotating ? <span className="spinner" /> : <Icon name="refresh" size={15} />}
            {t('invite.rotate')}
          </button>
        )}
        {priv && <PrivateTableActions tableId={x.tableId} isHost={host} seated={mineSeat >= 0} />}
        <a
          className="btn btn--primary btn--block"
          href={join >= 0 ? tableHash(x.tableId, join) : tableHash(x.tableId)}
          onClick={(e) => {
            e.preventDefault();
            openTable(x.tableId, join >= 0 ? { seat: join, desktop } : { desktop });
          }}
          data-testid="preview-open"
        >
          {mineSeat >= 0 ? t('lobby.open') : join >= 0 ? t('lobby.join') : t('lobby.watch')}
          <Icon name="chevronRight" size={16} />
        </a>
      </div>
  );
  if (onClose)
    return (
      <Dialog title={tableName(t, x)} subtitle={badge} onClose={onClose} size="narrow">
        <div className="preview" data-testid="preview-sheet">
          {body}
        </div>
      </Dialog>
    );
  return (
    <aside className="panel preview">
      <div className="panel__head">
        <h3>{tableName(t, x)}</h3>
        {badge}
      </div>
      {body}
    </aside>
  );
}
