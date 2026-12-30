// SPDX-License-Identifier: MIT OR Apache-2.0
import { useEffect, useRef, useState } from 'react';
import { protocolStatus } from '../../model/status';
import { HandState, SeatStatus, Street, isZeroAddress } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { navigate } from '../app/router';
import { RealMoneyBadge } from '../app/MoneySwitch';
import { NetworkBadge } from '../app/Shell';
import { useApp } from '../app/store';
import { setupGateHref, useSetupProgress } from './SetupWizard';
import { Icon } from '../kit/Icon';
import { ActionBar } from '../table/ActionBar';
import { JoinDialog, SeatControls } from '../table/SeatControls';
import { LeftTableDialog } from '../table/LeftTableDialog';
import { LEAVE_WATCH_START, watchLeave } from '../table/leaveWatch';
import { SidePanel } from '../table/SidePanel';
import { SoundToggle } from '../table/SoundToggle';
import { TableScene } from '../table/TableScene';
import { useTableSounds } from '../table/useTableSounds';
import { RulesBadges, tableTitle } from './TableRules';

const RAIL: { key: MsgKey; id: string }[] = [
  { key: 'phase.rail.keys', id: 'keys' },
  { key: 'phase.rail.shuffle', id: 'shuffle' },
  { key: 'phase.rail.deal', id: 'deal' },
  { key: 'phase.rail.preflop', id: 'p0' },
  { key: 'phase.rail.flop', id: 'p1' },
  { key: 'phase.rail.turn', id: 'p2' },
  { key: 'phase.rail.river', id: 'p3' },
  { key: 'phase.rail.showdown', id: 'showdown' },
];

function railIndex(state: HandState, street: Street): number {
  switch (state) {
    case HandState.KeyGen:
      return 0;
    case HandState.Shuffle:
      return 1;
    case HandState.DealHole:
      return 2;
    case HandState.Bet:
      return 3 + street;
    case HandState.Reveal:
    // PROTOCOL §9: a new deck for the street whose reveal failed.
    case HandState.Redeal:
      return 3 + street;
    case HandState.Runout:
    case HandState.Showdown:
    case HandState.Settle:
      return 7;
    default:
      return -1;
  }
}

/**
 * What a `?seat=n` link does: nothing while the seat is taken or the table not loaded; once the
 * seat is free, wait until the wizard's inputs were read (a window opened from the lobby knows
 * the table first and would otherwise send a set-up player to the wizard: live lobby run on
 * Plasma Testnet, 2026-12-02; model/setup.ts setupInputsKnown), then sit (which opens the wizard if setup is really unfinished).
 * Only once per screen (`used`): after the player left, the seat is free again and the buy-in
 * dialog must not open a second time (it kept a table window from closing itself, live lobby run,
 * 2026-12-02).
 */
export function seatParamIntent(seatFree: boolean, setupKnown: boolean, used = false): 'none' | 'wait' | 'sit' {
  if (!seatFree || used) return 'none';
  return setupKnown ? 'sit' : 'wait';
}

/**
 * `windowed`: this is the table's own window (CLIENT §4): no app menu (the network badge with the
 * version stays in the header), and it closes itself after the player left the table.
 */
export function TableScreen({ tableId, frame, seat, windowed = false }: { tableId: bigint; frame: number; seat?: number; windowed?: boolean }) {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const cmd = port.commands;
  const [joinSeat, setJoinSeat] = useState<number | null>(null);
  // Below 1200 px the side panel (chat, hand log, history, table) opens over the table (CLIENT.md §6).
  const [panel, setPanel] = useState(false);
  useEffect(() => {
    if (!panel) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.dialog') && setPanel(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel]);
  const setup = useSetupProgress();
  // Taking a seat needs a finished setup: otherwise the connection wizard opens first and leads
  // back here with the seat preselected (CLIENT §4.1).
  const sit = (n: number) => (setup.complete ? setJoinSeat(n) : navigate(setupGateHref(`#/table/${tableId}?seat=${n}`)));
  const loaded = state.table?.tableId === tableId ? state.table : null;
  useTableSounds(loaded);
  const seatFree = seat !== undefined && !!loaded && loaded.mySeat === null && loaded.table.seats[seat]?.status === SeatStatus.Empty;
  const seatParamUsed = useRef(false);
  const intent = seatParamIntent(seatFree, setup.known, seatParamUsed.current);
  useEffect(() => {
    // `?seat=n` (a free seat clicked in the lobby, or the wizard's way back): ask for the buy-in, once.
    if (intent !== 'sit') return;
    seatParamUsed.current = true;
    sit(seat!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent, seat]);

  useEffect(() => {
    cmd.openTable(tableId, frame);
  }, [cmd, tableId, frame]);
  useEffect(() => () => cmd.closeTable(), [cmd, tableId]);
  useEffect(() => {
    if (!windowed) return;
    const before = document.title;
    document.title = `#${tableId} · ${t('app.name')}`;
    return () => {
      document.title = before;
    };
  }, [windowed, tableId, t]);

  // Leave clicked here (until its transaction fails), and whether the seat it asked to leave is gone.
  const [leaveAsked, setLeaveAsked] = useState(false);
  const [left, setLeft] = useState(false);
  const watch = useRef(LEAVE_WATCH_START);
  const leave = () => {
    setLeaveAsked(true);
    cmd.leaveTable().catch(() => setLeaveAsked(false));
  };
  const mine = loaded?.mySeat ?? null;
  const leaveRequested = mine !== null && !!loaded?.table.seats[mine]?.leaveRequested;
  useEffect(() => {
    if (!loaded) return;
    const r = watchLeave(watch.current, { mySeat: mine, leaveRequested }, leaveAsked);
    watch.current = r.next;
    if (r.left) {
      setLeft(true);
      setLeaveAsked(false);
      // The web app goes back to the lobby; a hand still running finishes there in the background
      // (CLIENT §4 "Finishing hands"). A table window shows LeftTableDialog and closes itself.
      if (!windowed) navigate('#/lobby');
    } else if (mine !== null && !leaveRequested) setLeft(false);
  }, [loaded, mine, leaveRequested, leaveAsked, windowed]);

  const s = state.table;
  if (!s || s.tableId !== tableId)
    return (
      <div className={`tscreen${windowed ? ' tscreen--window' : ''}`}>
        <div className="boot" style={{ minHeight: 0 }}>
          <span className="spinner" style={{ color: 'var(--gold)', width: 22, height: 22 }} />
          <p className="dim">{t('table.loading', { id: String(tableId) })}</p>
        </div>
      </div>
    );
  const p = s.table.params;
  const isPrivate = !isZeroAddress(s.table.inviteSigner);
  const live = s.hand.state !== HandState.Idle;
  const ri = railIndex(s.hand.state, s.hand.street);
  const st = protocolStatus(s);

  return (
    <div className={`tscreen${windowed ? ' tscreen--window' : ''}`}>
      <header className="tbar">
        {/* Phones hide the app's top bar at a table (CLIENT.md §6): this leads back to the lobby. */}
        {!windowed && (
          <a className="btn btn--ghost btn--sm btn--icon tbar__back" href="#/lobby" title={t('nav.lobby')} aria-label={t('nav.lobby')} data-testid="table-back">
            <Icon name="chevronLeft" size={18} />
          </a>
        )}
        <div className="tbar__title">
          <h1>{tableTitle(t, s.tableId, p)}</h1>
          <span className="tbar__meta num">
            {fmt.chips(p.smallBlind)}/{fmt.chips(p.bigBlind)}
          </span>
        </div>
        {isPrivate && (
          <span className="badge badge--gold">
            <Icon name="lock" size={12} />
            {t('common.private')}
          </span>
        )}
        <RulesBadges params={p} />
        {live && <span className="tbar__meta">{t('table.hand', { id: String(s.hand.handId) })}</span>}
        <nav className="rail-steps" aria-label={t('table.rail')}>
          {RAIL.map((r, i) => (
            <span key={r.id} style={{ display: 'contents' }}>
              {i > 0 && <span className="rail-sep" />}
              <span className={`rail-step${live && i < ri ? ' rail-step--done' : ''}${live && i === ri ? ' rail-step--now' : ''}`} title={t(r.key)}>
                {live && i === ri && st.phase !== 'betting' && <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.6 }} />}
                <span className="rail-step__label">{t(r.key)}</span>
              </span>
            </span>
          ))}
        </nav>
        <RealMoneyBadge />
        <SoundToggle />
        <button
          type="button"
          className={`btn btn--ghost btn--sm btn--icon tbar__panel${panel ? ' tbar__panel--on' : ''}`}
          title={t('table.panel')}
          aria-label={t('table.panel')}
          aria-expanded={panel}
          aria-controls="tside"
          onClick={() => setPanel(!panel)}
          data-testid="table-panel"
        >
          <Icon name={panel ? 'x' : 'chat'} size={17} />
        </button>
        {windowed && <NetworkBadge />}
      </header>
      <div className="tmain">
        <div className="stage">
          <TableScene s={s} onSit={sit} />
        </div>
        {panel && <button type="button" className="tside-backdrop" aria-label={t('common.close')} tabIndex={-1} onClick={() => setPanel(false)} />}
        <SidePanel s={s} open={panel} />
      </div>
      <footer className={`tfoot${s.mySeat !== null ? ' tfoot--seated' : ''}`}>
        <SeatControls s={s} cmd={cmd} onLeave={leave} />
        <ActionBar s={s} onAct={cmd.act} />
      </footer>
      {windowed && left && <LeftTableDialog inHand={mine !== null} onStay={() => setLeft(false)} />}
      {joinSeat !== null && <JoinDialog s={s} seat={joinSeat} cmd={cmd} chips={state.account.chips} ready={setup.complete} setupStep={setup.current} onClose={() => setJoinSeat(null)} />}
    </div>
  );
}
