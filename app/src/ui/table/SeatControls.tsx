// SPDX-License-Identifier: MIT OR Apache-2.0
// Sit out / sit in, top up, leave (PROTOCOL.md §4.2) and the join and top-up dialogs.
import { setupHref } from '../app/router';
import { useState } from 'react';
import type { TableSnapshot } from '../../model/snapshot';
import { HandState, SeatStatus } from '../../model/types';
import { useI18n } from '../../i18n';
import type { Commands } from '../../port/port';
import { Icon } from '../kit/Icon';
import { Dialog, Switch, Tip } from '../kit/kit';
import { UnitsToggle } from './UnitsToggle';
import { useApp } from '../app/store';
import { NoFunds, UnlockHere, needsOwnerFor, useDepositLimit } from '../screens/MoneyForms';
import { clock } from '../../port/clock';

/**
 * While the seat is in a hand: which app window runs this table's protocol, and whether closing
 * this one is safe (another window takes over) — the browser's own close prompt cannot say it.
 */
function WindowNote({ inHand }: { inHand: boolean }) {
  const { t } = useI18n();
  const { state } = useApp();
  const w = state.tableWindow;
  if (!inHand || !w || state.shell === 'desktop') return null;
  const key = !w.leader ? 'window.otherRuns' : w.otherWindowContinues ? 'window.handover' : w.otherWindowContinues === false ? 'window.keepOpen' : null;
  if (!key) return null;
  return (
    <p className={`window-note${key === 'window.keepOpen' ? ' window-note--warn' : ''}`} data-testid="window-note" data-state={key}>
      <Icon name={key === 'window.keepOpen' ? 'alert' : 'info'} size={13} />
      {t(key)}
    </p>
  );
}

/** `onLeave`: sends the leave (default `cmd.leaveTable`); the table window watches it to close afterwards. */
export function SeatControls({ s, cmd, onLeave }: { s: TableSnapshot; cmd: Commands; onLeave?: () => void }) {
  const { t, fmt } = useI18n();
  const leave = onLeave ?? (() => void cmd.leaveTable().catch(() => {}));
  const [topUp, setTopUp] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  if (s.mySeat === null)
    return (
      <div className="seatctl">
        <div className="seatctl__row">
          <UnitsToggle />
        </div>
      </div>
    );
  const seat = s.table.seats[s.mySeat]!;
  const p = s.table.params;
  const inHand = s.hand.state !== HandState.Idle && s.hand.players.some((x) => x.seat === s.mySeat);
  const sittingOut = seat.status === SeatStatus.SittingOut;
  const bondShort = seat.bond < p.bond;
  const canTopUp = !inHand && (seat.stack < p.maxBuyIn || bondShort);
  // PROTOCOL §5 rule 5a: a seat waiting for the big blind may post both blinds and play the next
  // hand. Before the table's first hand every ready seat plays anyway.
  const waiting = seat.status === SeatStatus.Ready && !seat.established && !inHand && s.table.hasHistory;
  const postCost = p.bigBlind + p.smallBlind;
  const postBlocked = seat.strikes > 0 ? 'table.post.strikes' : seat.stack < postCost ? 'table.post.stack' : null;

  return (
    <div className="seatctl">
      <div className="seatctl__row">
        {sittingOut ? (
          <Tip text={bondShort ? t('table.sitIn.needBond') : seat.stack === 0n ? t('table.sitIn.needStack') : t('table.sitIn')}>
            <button className="btn btn--green" disabled={bondShort || seat.stack === 0n} onClick={() => void cmd.sitIn().catch(() => {})}>
              <Icon name="play" size={16} />
              {t('table.sitIn')}
            </button>
          </Tip>
        ) : (
          <Switch checked={seat.sitOutNext} onChange={(on) => void cmd.setSitOutNext(on).catch(() => {})} label={t('table.sitOutNext')} />
        )}
        <UnitsToggle />
      </div>
      {waiting && (
        <div className="seatctl__row" data-testid="post-to-enter">
          <Tip wrap text={postBlocked ? t(postBlocked) : t('table.post.tip', { bb: fmt.chips(p.bigBlind), sb: fmt.chips(p.smallBlind) })}>
            <Switch
              checked={seat.postToEnter}
              disabled={postBlocked !== null && !seat.postToEnter}
              onChange={(on) => void cmd.setPostToEnter(on).catch(() => {})}
              label={t('table.post', { amount: fmt.chips(postCost) })}
            />
          </Tip>
        </div>
      )}
      <WindowNote inHand={inHand} />
      <div className="seatctl__row">
        <Tip text={inHand ? t('table.topUp.inHand') : t('table.topUp')}>
          <button className="btn btn--sm" disabled={!canTopUp} onClick={() => setTopUp(true)}>
            <Icon name="plus" size={15} />
            {t('table.topUp')}
          </button>
        </Tip>
        <button className="btn btn--sm btn--danger" disabled={seat.leaveRequested} title={t('cost.leave')} onClick={() => (inHand ? setConfirmLeave(true) : leave())} data-testid="leave-table">
          <Icon name="logout" size={15} />
          {seat.leaveRequested ? t('table.leaving') : inHand ? t('table.leaveAfter') : t('table.leave')}
        </button>
      </div>
      {topUp && <TopUpDialog s={s} cmd={cmd} onClose={() => setTopUp(false)} />}
      {confirmLeave && (
        <Dialog
          title={t('leave.title')}
          size="narrow"
          onClose={() => setConfirmLeave(false)}
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setConfirmLeave(false)}>
                {t('common.cancel')}
              </button>
              <button
                className="btn btn--danger"
                data-testid="leave-confirm"
                onClick={() => {
                  leave();
                  setConfirmLeave(false);
                }}
              >
                {t('table.leaveAfter')}
              </button>
            </>
          }
        >
          <div className="callout">
            <Icon name="alert" />
            <span>{t('leave.text')}</span>
          </div>
          <p className="field__hint">{t('cost.leave')}</p>
        </Dialog>
      )}
    </div>
  );
}

function TopUpDialog({ s, cmd, onClose }: { s: TableSnapshot; cmd: Commands; onClose: () => void }) {
  const { t, fmt } = useI18n();
  const { state } = useApp();
  const seat = s.table.seats[s.mySeat!]!;
  const p = s.table.params;
  const room = p.maxBuyIn - seat.stack;
  const [amount, setAmount] = useState<bigint>(room);
  const bondShort = seat.bond < p.bond;
  const locked = state.setup.wallet === 'locked' && needsOwnerFor(amount + (bondShort ? p.bond - seat.bond : 0n), state.account.chips, state.setup.grant, clock.now());
  return (
    <Dialog
      title={t('table.topUp.title')}
      onClose={onClose}
      size="narrow"
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn btn--primary"
            disabled={(amount <= 0n && !bondShort) || locked}
            onClick={() => {
              if (bondShort) cmd.topUpBond();
              if (amount > 0n) cmd.topUp(amount);
              onClose();
            }}
          >
            {t('table.topUp.submit')}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="field">
          <span className="field__label">{t('table.topUp.amount')}</span>
          <input
            type="range"
            min={0}
            max={Number(room)}
            value={Number(amount)}
            onChange={(e) => setAmount(BigInt(e.target.value))}
            style={{ accentColor: 'var(--gold)' }}
            aria-label={t('table.topUp.amount')}
          />
          <div className="row">
            <b className="num" style={{ fontSize: 20 }}>
              +{fmt.chips(amount)}
            </b>
            <span className="grow" />
            <span className="field__hint">{t('table.topUp.max', { max: fmt.chips(p.maxBuyIn) })}</span>
          </div>
          <div className="field__hint" data-testid="topup-cost">
            {t('cost.topUp')}
          </div>
        </div>
        {bondShort && (
          <div className="callout">
            <Icon name="alert" />
            <span>{t('table.topUp.bond', { bond: fmt.chips(p.bond) })}</span>
          </div>
        )}
        {locked && <UnlockHere />}
      </div>
    </Dialog>
  );
}

export function JoinDialog({ s, seat, cmd, chips, ready, setupStep = null, onClose }: { s: TableSnapshot; seat: number; cmd: Commands; chips: bigint; ready: boolean; setupStep?: number | null; onClose: () => void }) {
  const { t, fmt } = useI18n();
  const p = s.table.params;
  const [buyIn, setBuyIn] = useState<bigint>(p.minBuyIn + (p.maxBuyIn - p.minBuyIn) / 2n);
  const [busy, setBusy] = useState(false);
  const step = p.bigBlind;
  // Short of game balance: the rest comes from the wallet first (livePort prepareLock), if it can.
  const limit = useDepositLimit();
  const short = buyIn + p.bond > chips ? buyIn + p.bond - chips : 0n;
  const unfunded = short > limit.max;
  // A new window's built-in wallet is locked: a deposit or a new session permission needs it first.
  const { state } = useApp();
  const locked = ready && state.setup.wallet === 'locked' && needsOwnerFor(buyIn + p.bond, chips, state.setup.grant, clock.now());
  return (
    <Dialog
      title={t('join.title', { n: seat + 1 })}
      onClose={onClose}
      size="narrow"
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          {ready ? (
            <button
              className="btn btn--primary"
              disabled={busy || unfunded || locked}
              data-testid="join-submit"
              onClick={() => {
                setBusy(true);
                cmd.joinSeat(seat, buyIn).then(onClose, () => setBusy(false));
              }}
            >
              {busy && <span className="spinner" />}
              {t('join.submit')}
            </button>
          ) : (
            <a className="btn btn--primary" href={setupHref(null, { ret: `#/table/${s.tableId}?seat=${seat}` })} data-testid="join-setup">
              {t('join.finishSetup', { n: setupStep ?? 1 })}
            </a>
          )}
        </>
      }
    >
      <div className="stack">
        <div className="field">
          <span className="field__label">{t('join.buyIn')}</span>
          <input
            type="range"
            min={Number(p.minBuyIn / step)}
            max={Number(p.maxBuyIn / step)}
            value={Number(buyIn / step)}
            onChange={(e) => setBuyIn(BigInt(e.target.value) * step)}
            style={{ accentColor: 'var(--gold)' }}
            aria-label={t('join.buyIn')}
          />
          <div className="row">
            <b className="num" style={{ fontSize: 22 }}>
              {fmt.chips(buyIn)}
            </b>
            <span className="muted num">{t('create.inBB', { n: fmt.num(buyIn / p.bigBlind) })}</span>
            <span className="grow" />
            <span className="field__hint num">
              {fmt.chips(p.minBuyIn)} – {fmt.chips(p.maxBuyIn)}
            </span>
          </div>
        </div>
        <dl className="kv">
          <dt>{t('join.bond')}</dt>
          <dd className="num">{fmt.chips(p.bond)}</dd>
          <dt>{t('join.total')}</dt>
          <dd className="num">
            <b>{fmt.chips(buyIn + p.bond)}</b>
          </dd>
          <dt>{t('join.availableLabel')}</dt>
          <dd className="num">{fmt.chips(chips)}</dd>
        </dl>
        <div className="callout callout--info">
          <Icon name="key" />
          <span>{t('join.session', { budget: fmt.chips(p.maxBuyIn + p.bond) })}</span>
        </div>
        <div className="callout callout--info" data-testid="join-costs">
          <Icon name="info" />
          <span>
            {t('cost.join')} {t('cost.hand')}
          </span>
        </div>
        {short > 0n && !unfunded && <div className="field__hint">{t('join.depositFirst', { amount: fmt.chips(short) })}</div>}
        {unfunded && ready && <NoFunds />}
        {locked && !unfunded && <UnlockHere />}
        {busy && <div className="field__hint">{t('join.proving')}</div>}
        {s.hand.state !== HandState.Idle && <div className="field__hint">{t('join.waitBB')}</div>}
      </div>
    </Dialog>
  );
}
