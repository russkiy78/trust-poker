// SPDX-License-Identifier: MIT OR Apache-2.0
// Hand log (from the current hand's events), the table's hand history, and table information.
import { Fragment, useState } from 'react';
import type { CardId } from '../../model/cards';
import { deckSlot, penaltyShares, type PokerEvent } from '../../model/events';
import type { TableSnapshot } from '../../model/snapshot';
import { Action, HandState, NONE, SeatStatus, Street, TableMode, isZeroAddress, sameAddress } from '../../model/types';
import { PlayerName } from '../names';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { useWho } from './Center';
import { MiniCard } from './Seat';
import { TableHistoryTab } from './TableHistoryTab';
import { TableChatPanel } from './TableChatPanel';
import { tableInfoFromView } from '../../model/lobby';
import { PrivateTableActions } from '../screens/PrivateTableActions';
import { TableRulesBlock } from '../screens/TableRules';
import { useApp } from '../app/store';

export interface LogEntry {
  kind: 'line' | 'street' | 'win' | 'bad';
  key: MsgKey;
  vars: Record<string, string | number | bigint>;
  /** Seat whose label fills `{who}`. */
  who?: number;
  cards?: CardId[];
}

/** Structured log lines from the events of one hand (pure; rendering adds labels and cards). */
export function logEntries(events: readonly PokerEvent[], blinds: { sb: bigint; bb: bigint }): LogEntry[] {
  const out: LogEntry[] = [];
  let n = 0;
  let street: Street = Street.Preflop;
  let betOpened = false;
  // StateChanged(Bet, s) repeats whenever the player to act changes: a round starts only on a change.
  let last: { state: number; street: number } | null = null;
  const board: { pos: number; card: CardId }[] = [];
  const holes = new Map<number, CardId[]>();
  let roster: number[] = [];
  // A new deck's check (PROTOCOL §9.3): one line per holder and step of a pass, however many
  // transactions it took.
  const checked = new Set<string>();
  // PROTOCOL §9.2: every holder shuffles the new deck in roster order, folded or not; the log counts
  // the holders still in the pot (folds, mucks and offenders so far in the hand).
  let shufflers: number[] = [];
  const folded = new Set<number>();
  const flushBoard = () => {
    if (board.length === 0) return;
    const pos = board[0]!.pos;
    const s = pos < 3 ? 1 : pos === 3 ? 2 : 3;
    out.push({ kind: 'line', key: 'log.card', vars: { street: s }, cards: board.map((b) => b.card) });
    board.length = 0;
  };
  const flushHoles = () => {
    for (const [seat, cs] of holes) out.push({ kind: 'line', key: 'log.shows', vars: {}, who: seat, cards: cs });
    holes.clear();
  };
  for (const e of events) {
    if (e.type !== 'CardRevealed') {
      flushBoard();
      flushHoles();
    }
    switch (e.type) {
      case 'HandStarted':
        last = null;
        folded.clear();
        n = e.roster.length;
        roster = e.roster;
        out.push({ kind: 'line', key: 'log.handStarted', vars: { id: String(e.handId) }, who: e.buttonSeat }); // text: a bigint var is an amount
        if (e.sbSeat !== NONE) out.push({ kind: 'line', key: 'log.blind.sb', vars: { amount: blinds.sb }, who: e.sbSeat });
        else out.push({ kind: 'line', key: 'log.noSb', vars: {} });
        out.push({ kind: 'line', key: 'log.blind.bb', vars: { amount: blinds.bb }, who: e.bbSeat });
        for (const seat of e.posters ?? []) out.push({ kind: 'line', key: 'log.blind.post', vars: { amount: blinds.bb, dead: blinds.sb }, who: seat });
        break;
      case 'StateChanged': {
        const repeated = last !== null && last.state === e.state && last.street === e.street;
        last = { state: e.state, street: e.street };
        if (repeated) break;
        if (e.state === HandState.KeyGen) out.push({ kind: 'line', key: 'log.state.keys', vars: {} });
        else if (e.state === HandState.Shuffle) out.push({ kind: 'line', key: 'log.state.shuffle', vars: {} });
        else if (e.state === HandState.DealHole) out.push({ kind: 'line', key: 'log.state.deal', vars: {} });
        else if (e.state === HandState.Bet) {
          street = e.street;
          betOpened = false;
          out.push({ kind: 'street', key: 'log.state.bet', vars: { street: e.street } });
        } else if (e.state === HandState.Runout) out.push({ kind: 'line', key: 'log.state.runout', vars: {} });
        else if (e.state === HandState.Showdown) out.push({ kind: 'street', key: 'log.state.showdown', vars: {} });
        break;
      }
      case 'ActionTaken': {
        const timed: Record<string, number> = e.timedOut ? { timedOut: 1 } : {};
        if (e.action === Action.Fold) {
          folded.add(e.seat);
          out.push({ kind: 'line', key: 'log.fold', vars: { ...timed }, who: e.seat });
        }
        else if (e.action === Action.Check) out.push({ kind: 'line', key: 'log.check', vars: { ...timed }, who: e.seat });
        else if (e.action === Action.Call) out.push({ kind: 'line', key: 'log.call', vars: { amount: e.streetTotal }, who: e.seat });
        else {
          const isBet = street !== Street.Preflop && !betOpened;
          betOpened = true;
          out.push({ kind: 'line', key: isBet ? 'log.bet' : 'log.raise', vars: { amount: e.streetTotal }, who: e.seat });
        }
        break;
      }
      case 'CardRevealed': {
        const slot = deckSlot(n, e.deckIndex);
        if (slot.kind === 'board') board.push({ pos: slot.position, card: e.cardId });
        else if (slot.kind === 'hole') {
          flushBoard();
          const seat = roster[slot.rosterIndex]!;
          holes.set(seat, [...(holes.get(seat) ?? []), e.cardId]);
        }
        break;
      }
      case 'Mucked':
        folded.add(e.seat);
        out.push({ kind: 'line', key: e.forced ? 'log.forcedMuck' : 'log.muck', vars: {}, who: e.seat });
        break;
      case 'OffenderPenalized':
        folded.add(e.seat);
        out.push({ kind: 'bad', key: 'log.penalty', vars: { amount: e.penalty }, who: e.seat });
        if (e.folded) out.push({ kind: 'bad', key: 'log.offenderFolded', vars: {}, who: e.seat });
        break;
      case 'Designated':
        out.push({ kind: 'line', key: 'log.designated', vars: {}, who: e.seat });
        break;
      case 'RecoveryStarted':
        out.push({ kind: 'line', key: 'log.recovery', vars: {}, who: e.seat });
        break;
      case 'RecoverySharesSubmitted':
        out.push({ kind: 'line', key: 'log.recoveryShares', vars: {}, who: e.seat });
        break;
      case 'EscrowComplaint':
        // A prepared hand's complaint only discards its preparation: nothing happened in a hand.
        if (!e.prepared) out.push({ kind: 'bad', key: 'log.complaint', vars: {}, who: e.dealerSeat });
        break;
      case 'RedealStarted': {
        checked.clear();
        shufflers = e.holders;
        const k = e.holders.filter((seat) => !folded.has(seat)).length;
        if (k === e.holders.length) out.push({ kind: 'line', key: 'log.redeal', vars: { n: k } });
        else out.push({ kind: 'line', key: 'log.redealFolded', vars: { n: e.holders.length, k } });
        break;
      }
      case 'HolesReencrypted':
        out.push({ kind: 'line', key: 'log.reencrypted', vars: {}, who: e.seat });
        break;
      case 'RedealRound': {
        const seat = shufflers[e.round];
        out.push({ kind: 'line', key: 'log.redealRound', vars: {}, ...(seat !== undefined ? { who: seat } : {}) });
        break;
      }
      case 'Blinded':
      case 'Opened': {
        const tag = `${e.type}/${e.seat}`;
        if (checked.has(tag)) break;
        checked.add(tag);
        out.push({ kind: 'line', key: e.type === 'Blinded' ? 'log.blinded' : 'log.opened', vars: {}, who: e.seat });
        break;
      }
      case 'PassTested': {
        checked.clear();
        let clean = 0;
        for (let k = e.passStart; k < e.passEnd; k++) if ((e.cleanMask >>> k) & 1) clean++;
        out.push({ kind: 'line', key: 'log.passTested', vars: { n: clean } });
        break;
      }
      case 'PenaltiesShared':
        if (e.seats.length === 0) out.push({ kind: 'bad', key: 'log.penaltyForfeited', vars: { amount: e.amount } });
        for (const p of penaltyShares(e.amount, e.seats)) out.push({ kind: 'win', key: 'log.penaltyShare', vars: { amount: p.amount }, who: p.seat });
        break;
      case 'PotAwarded':
        for (const w of e.winners) out.push({ kind: 'win', key: 'log.pot', vars: { amount: e.amount / BigInt(e.winners.length) }, who: w });
        break;
      case 'HandEnded':
        out.push({ kind: 'line', key: `log.ended.${e.outcome}` as MsgKey, vars: {} });
        break;
    }
  }
  flushBoard();
  flushHoles();
  return out;
}

export function HandLog({ s }: { s: TableSnapshot }) {
  const { t, fmt } = useI18n();
  const who = useWho(s);
  const entries = logEntries(s.events, { sb: s.table.params.smallBlind, bb: s.table.params.bigBlind });
  if (entries.length === 0) return <p className="muted">{t('table.log.empty')}</p>;
  return (
    <div className="log">
      {entries.map((e, i) => {
        const vars: Record<string, string | number> = {};
        for (const [k, v] of Object.entries(e.vars)) vars[k] = typeof v === 'bigint' ? fmt.amount(v, s.table.params.bigBlind) : v;
        if (e.key === 'log.state.bet' || e.key === 'log.card') vars.street = t(`street.${e.vars.street}` as MsgKey);
        if (e.key === 'log.handStarted') vars.button = t('common.seat', { n: (e.who ?? 0) + 1 });
        const text = t(e.key, { ...vars, card: '\u0001', cards: '\u0001' });
        const body = text.split('\u0001').flatMap((p, k) =>
          k === 0
            ? [p]
            : [
                <span key={k} className="mini-cards">
                  {e.cards?.map((c, j) => <MiniCard key={j} id={c} />)}
                </span>,
                p,
              ],
        );
        const cls = e.kind === 'street' ? ' log__line--street' : e.kind === 'win' ? ' log__line--win' : e.kind === 'bad' ? ' log__line--bad' : '';
        return (
          <div key={i} className={`log__line${cls}`}>
            {e.who !== undefined && e.key !== 'log.handStarted' && <span className="log__who">{who(e.who)}</span>}
            <span>
              {body}
              {e.vars.timedOut ? ` ${t('log.timedOut')}` : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** `treasury`: the address that receives penalties (`NetworkInfo.treasury`; '' hides the row). */
export function TableInfo({ s, treasury = '' }: { s: TableSnapshot; treasury?: string }) {
  const { t, fmt } = useI18n();
  const { state } = useApp();
  const p = s.table.params;
  const isPrivate = !isZeroAddress(s.table.inviteSigner);
  const isHost = state.myAddresses.some((a) => sameAddress(a, s.table.host) || sameAddress(a, s.table.hostOperator));
  return (
    <>
    <TableRulesBlock tableId={s.tableId} info={tableInfoFromView(s.table)} isHost={isHost} />
    <dl className="kv">
      <dt>{t('table.info.contract')}</dt>
      <dd className="num">#{String(s.tableId)}</dd>
      <dt>{t('table.info.blinds')}</dt>
      <dd className="num">
        {fmt.chips(p.smallBlind)} / {fmt.chips(p.bigBlind)}
      </dd>
      <dt>{t('table.info.buyin')}</dt>
      <dd className="num">
        {fmt.chips(p.minBuyIn)} – {fmt.chips(p.maxBuyIn)}
      </dd>
      <dt>{t('table.info.bond')}</dt>
      <dd className="num">{fmt.chips(p.bond)}</dd>
      <dt>{t('table.info.mode')}</dt>
      <dd>{p.mode === TableMode.Resilient ? t('common.resilient') : t('common.strict')}</dd>
      {p.dynamicPenalty > 0 && (
        <>
          <dt>{t('table.info.dynamic')}</dt>
          <dd className="num" title={t('create.dynamic.text')}>
            {t('table.info.dynamic.value', { n: p.dynamicPenalty })}
          </dd>
        </>
      )}
      {/* PROTOCOL §6.1: a hand of two players is strict at any table. */}
      {s.hand.state !== HandState.Idle && p.mode === TableMode.Resilient && (
        <>
          <dt>{t('table.info.handMode')}</dt>
          <dd>{s.hand.resilient ? t('common.resilient') : t('common.strict')}</dd>
        </>
      )}
      <dt>{t('table.info.privacy')}</dt>
      <dd>{isPrivate ? t('common.private') : t('common.public')}</dd>
      <dt>{t('table.info.timeouts')}</dt>
      <dd className="num">
        {t('common.seconds', { n: p.timeouts.action })} · {t('common.seconds', { n: p.timeouts.shuffleRound })}
      </dd>
      <dt>{t('cost.perHand')}</dt>
      <dd className="num" title={t('cost.hand')}>
        {t('cost.perHand.value')}
      </dd>
      <dt>{t('table.info.penalties')}</dt>
      <dd className="num">
        {fmt.chips(p.penalties.pre)} / {fmt.chips(p.penalties.deal)} / {fmt.chips(p.penalties.mid)}
      </dd>
      {/* Penalties are not burned: they go to this public address (PROTOCOL §10.4). */}
      {treasury !== '' && (
        <>
          <dt>{t('table.info.treasury')}</dt>
          <dd className="seat-detail" data-testid="table-treasury" title={t('table.info.treasury.hint')}>
            <span className="mono seat-detail__addr">{treasury}</span>
          </dd>
        </>
      )}
      {/* Seat details: nickname and the owner's full address (CLIENT §4.2). */}
      {s.table.seats.map((x, i) =>
        x.status === SeatStatus.Empty ? null : (
          <Fragment key={i}>
            <dt>{t('common.seat', { n: i + 1 })}</dt>
            <dd className="seat-detail" data-testid={`seat-detail-${i}`}>
              <PlayerName address={x.owner} />
              <span className="mono seat-detail__addr">{x.owner}</span>
            </dd>
          </Fragment>
        ),
      )}
    </dl>
    {isPrivate && <PrivateTableActions tableId={s.tableId} isHost={isHost} seated={s.mySeat !== null} />}
    </>
  );
}

export type SideTab = 'log' | 'history' | 'info' | 'chat';

/** `open`: shown over the table in a window too narrow for the panel beside it (TableScreen). */
export function SidePanel({ s, treasury = '', initialTab, open = false }: { s: TableSnapshot; treasury?: string; initialTab?: SideTab; open?: boolean }) {
  const { t } = useI18n();
  // CLIENT §4.4: at a table with chat on, the chat is the tab that opens first. Watchers read it
  // too; only seated players write (the panel and the TableChat contract).
  const chatOn = s.table.params.chat;
  const [tab, setTab] = useState<SideTab>(initialTab ?? (chatOn ? 'chat' : 'log'));
  const tabs: { id: SideTab; key: MsgKey }[] = [
    ...(chatOn ? [{ id: 'chat' as const, key: 'tableChat.title' as const }] : []),
    { id: 'log', key: 'table.log' },
    { id: 'history', key: 'table.history' },
    { id: 'info', key: 'table.info' },
  ];
  const shown = tab === 'chat' && !chatOn ? 'log' : tab;
  return (
    <aside className={`tside${open ? ' tside--open' : ''}`} id="tside">
      <div className="tside__tabs" role="tablist">
        {tabs.map((x) => (
          <button key={x.id} role="tab" aria-selected={shown === x.id} onClick={() => setTab(x.id)} data-testid={`side-tab-${x.id}`}>
            {t(x.key)}
          </button>
        ))}
      </div>
      <div className="tside__body">{shown === 'chat' ? <TableChatPanel s={s} /> : shown === 'log' ? <HandLog s={s} /> : shown === 'history' ? <TableHistoryTab s={s} /> : <TableInfo s={s} treasury={treasury} />}</div>
    </aside>
  );
}
