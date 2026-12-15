// SPDX-License-Identifier: MIT OR Apache-2.0
// "Where is my money?": the game balance with Add money / Withdraw, money at
// tables (with Leave), the owner wallet's dollars and (where gas is a separate token) its gas for
// network fees, and the session key's money for move fees (with "Return to wallet"). TokenBank
// (PROTOCOL §3.1): a deposit takes the network's dollar token from the wallet; a seat locks buy-in
// + bond and leaving releases them back to the game balance; withdraw() sends the tokens to the
// owner wallet or any address the player chooses. Amounts are dollars (one chip = one cent); gas is
// shown in the gas token (kit/money.tsx).
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { CopyButton, Identicon } from '../kit/kit';
import { PlayerName } from '../names';
import { openTable, tableHash } from '../tableWindow';
import { FaucetLinks, useGasFmt } from '../kit/money';
import { DepositForm, GasLow, WithdrawForm } from './MoneyForms';

export function WalletPanel() {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const gas = useGasFmt();
  const separateGas = !state.network.money.sharesNativeBalance;
  const cmd = port.commands;
  const a = state.account;
  const su = state.setup;
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<'deposit' | 'withdraw' | null>(null);
  const run = (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    void f()
      .catch(() => {})
      .finally(() => setBusy(null));
  };
  if (!a.wallet) return null;
  const seats = a.seats ?? [];
  const atTables = seats.reduce((x, s) => x + s.stack + s.bond, 0n);
  return (
    <section className="panel wallet-panel" id="s-wallet" data-testid="wallet-panel">
      <div className="panel__head">
        <div>
          <h2>{t('wallet.title')}</h2>
          <p className="muted" style={{ marginTop: 4 }}>
            {t('wallet.lead')}
          </p>
        </div>
        <span className="addr">
          <Identicon address={a.wallet.owner} size={20} />
          <PlayerName address={a.wallet.owner} />
        </span>
      </div>
      <div className="panel__body stack">
        <div className="wallet-hero">
          <span className="wallet-card__label">
            <Icon name="coins" size={15} />
            {t('wallet.free')}
          </span>
          <b className="num wallet-hero__amount" data-testid="wallet-free">
            {fmt.chips(a.chips)}
          </b>
          <span className="field__hint">{t('wallet.free.hint')}</span>
          <div className="row">
            <button className="btn btn--primary" aria-pressed={form === 'deposit'} onClick={() => setForm(form === 'deposit' ? null : 'deposit')} data-testid="wallet-deposit">
              <Icon name="arrowDown" size={16} />
              {t('wallet.deposit')}
            </button>
            <button className="btn" aria-pressed={form === 'withdraw'} disabled={a.chips === 0n} onClick={() => setForm(form === 'withdraw' ? null : 'withdraw')} data-testid="wallet-withdraw">
              <Icon name="arrowUp" size={16} />
              {t('wallet.withdraw')}
            </button>
          </div>
        </div>

        {form === 'deposit' && <DepositForm onDone={() => setForm(null)} />}
        {form === 'withdraw' && <WithdrawForm onDone={() => setForm(null)} />}

        <GasLow />

        {!state.network.local && state.network.faucets.length > 0 && (
          <div className="wallet-faucet-address" data-testid="wallet-faucet-address">
            <span className="field__hint">{t('wallet.faucet.address')}</span>
            <code className="mono">{a.wallet.owner}</code>
            <CopyButton text={a.wallet.owner} small />
          </div>
        )}

        <div className={`wallet-grid ${separateGas ? 'wallet-grid--four' : 'wallet-grid--three'}`}>
          <div className="wallet-card">
            <span className="wallet-card__label">
              <Icon name="grid" size={15} />
              {t('wallet.atTables')}
            </span>
            <b className="num" data-testid="wallet-at-tables">{fmt.chips(atTables)}</b>
            <span className="field__hint">{t('wallet.atTables.hint')}</span>
          </div>
          <div className="wallet-card">
            <span className="wallet-card__label">
              <Icon name="wallet" size={15} />
              {t('wallet.owner')}
            </span>
            <b className="num" data-testid="wallet-owner">{fmt.chips(a.money)}</b>
            <span className="field__hint">{t('wallet.owner.hint')}</span>
            <div className="wallet-card__faucets">
              <span className="wallet-card__faucet-title">{t('wallet.faucet.money')}</span>
              <FaucetLinks asset="money" testId="wallet-money-faucet" />
            </div>
          </div>
          {separateGas && (
            <div className="wallet-card">
              <span className="wallet-card__label">
                <Icon name="fuel" size={15} />
                {t('wallet.ownerGas')}
              </span>
              <b className="num" data-testid="wallet-owner-gas">{gas(a.gas, 'both')}</b>
              <span className="field__hint">{t('wallet.ownerGas.hint')}</span>
              <div className="wallet-card__faucets">
                <span className="wallet-card__faucet-title">{t('wallet.faucet.gas')}</span>
                <FaucetLinks asset="gas" testId="wallet-gas-faucet" />
              </div>
            </div>
          )}
          <div className="wallet-card">
            <span className="wallet-card__label">
              <Icon name="key" size={15} />
              {t('wallet.session')}
            </span>
            <b className="num" data-testid="wallet-session-gas">{gas(su.sessionGas, 'both')}</b>
            <span className="field__hint">{t('wallet.session.hint')}</span>
            <div className="row">
              <button
                className="btn btn--sm btn--ghost"
                disabled={busy !== null || state.stayOnline || su.sessionGas === 0n || !su.masterReady}
                onClick={() => run('sweep', cmd.returnSessionGas)}
                data-testid="return-session-gas"
                title={state.stayOnline ? t('wallet.session.returnInHand') : undefined}
              >
                {busy === 'sweep' ? <span className="spinner" /> : <Icon name="arrowDown" size={14} />}
                {t('wallet.session.return')}
              </button>
            </div>
            {state.stayOnline && <span className="field__hint">{t('wallet.session.returnInHand')}</span>}
          </div>
        </div>

        {seats.length > 0 && (
          <table className="wallet-seats" data-testid="wallet-seats">
            <thead>
              <tr>
                <th>{t('wallet.seats.table')}</th>
                <th>{t('wallet.seats.stack')}</th>
                <th>{t('wallet.seats.bond')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {seats.map((s) => (
                <tr key={`${s.tableId}:${s.seat}`}>
                  <td>
                    <a
                      href={tableHash(s.tableId)}
                      onClick={(e) => {
                        e.preventDefault();
                        openTable(s.tableId, { desktop: state.shell === 'desktop' });
                      }}
                    >
                      #{String(s.tableId)}
                    </a>{' '}
                    · {t('common.seat', { n: s.seat + 1 })}
                  </td>
                  <td className="num">{fmt.chips(s.stack)}</td>
                  <td className="num">{fmt.chips(s.bond)}</td>
                  <td style={{ textAlign: 'right' }}>
                    {s.leaving ? (
                      <span className="badge">{t('table.leaving')}</span>
                    ) : (
                      <button className="btn btn--sm btn--danger" disabled={busy !== null} title={t('cost.leave')} onClick={() => run(`leave:${s.tableId}`, () => cmd.leaveSeatAt(s.tableId))} data-testid={`wallet-leave-${s.tableId}`}>
                        {busy === `leave:${s.tableId}` ? <span className="spinner" /> : <Icon name="logout" size={14} />}
                        {s.inHand ? t('table.leaveAfter') : t('table.leave')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="callout callout--info">
          <Icon name="info" />
          <span>
            {t('wallet.explain.leave')}
            <br />
            {t('wallet.explain.bank')}
          </span>
        </div>
      </div>
    </section>
  );
}
