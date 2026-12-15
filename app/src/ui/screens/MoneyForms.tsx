// SPDX-License-Identifier: MIT OR Apache-2.0
// Adding money to the game balance and withdrawing it (TokenBank, PROTOCOL §3.1: one chip = one
// cent of the network's dollar token). Used by the Wallet panel and the wizard's "Add money" step.
// Amounts are typed in dollars.
import { useEffect, useState } from 'react';
import { isAddress, type Address } from 'viem';
import { dollarsInput, parseDollars } from '@trust-poker/core';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { FaucetLinks, useGasFmt } from '../kit/money';
import { Seg } from '../kit/kit';

/** A first deposit suggestion: $10, or less if the wallet holds less. */
const DEFAULT_DEPOSIT = 1000n;

/** A dollar amount field. `onChange` gets cents, or null while the text is not an amount. */
export function MoneyInput({ value, onChange, invalid, testId, label }: { value: bigint | null; onChange: (v: bigint | null) => void; invalid?: boolean; testId?: string; label: string }) {
  const [text, setText] = useState(value === null ? '' : dollarsInput(value));
  // Follow a value set from outside ("All", a new suggestion) unless the text already means it.
  useEffect(() => {
    if (value !== null && parseDollars(text) !== value) setText(dollarsInput(value));
  }, [value]);
  return (
    <div className="input-affix money-input">
      <span className="input-affix__prefix">$</span>
      <input
        className={`input num${invalid ? ' input--invalid' : ''}`}
        inputMode="decimal"
        aria-label={label}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parseDollars(e.target.value));
        }}
        data-testid={testId}
      />
    </div>
  );
}

/**
 * Whether sending `lock` (buy-in and bond, or a top-up) needs the owner wallet: the game balance is
 * short (the rest is deposited from the wallet first), or the session permission does not cover it
 * (a new SessionGrant is signed). Mirrors livePort's prepareLock; `nowS` is chain time in seconds.
 */
export function needsOwnerFor(lock: bigint, chips: bigint, grant: { maxLock: bigint; spent: bigint; expiry: bigint; revoked: boolean } | null, nowS: number): boolean {
  if (chips < lock) return true;
  // The session renews a grant that expires within 10 minutes (session.ts GRANT_RENEW_MARGIN).
  return !grant || grant.revoked || grant.expiry <= BigInt(Math.floor(nowS)) + 600n || grant.spent + lock > grant.maxLock;
}

/**
 * A built-in wallet locked in this window (every app window unlocks on its own) when a step needs
 * it: unlock it in place. A table window has no menu to reach the setup wizard.
 */
export function UnlockHere() {
  const { t } = useI18n();
  const { port } = useApp();
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="callout callout--info unlock-here"
      data-testid="unlock-here"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        port.commands
          .unlockBuiltInWallet(pw)
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    >
      <Icon name="lock" />
      <div className="stack" style={{ gap: 8, flex: 1 }}>
        <span>{t('unlock.here')}</span>
        <div className="row">
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            aria-label={t('welcome.password')}
            placeholder={t('welcome.password')}
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            data-testid="unlock-here-password"
          />
          <button className="btn btn--primary btn--sm" disabled={busy || pw.length < 8} data-testid="unlock-here-submit">
            {busy && <span className="spinner" />}
            {t('welcome.unlock')}
          </button>
        </div>
      </div>
    </form>
  );
}

/**
 * How much the owner wallet can move to the game balance, in chips (cents): its dollar tokens; where
 * money and gas are one balance, all but the gas reserve kept for fees (`reserve`, in chips).
 */
export function useDepositLimit(): { max: bigint; suggested: bigint; have: bigint; reserve: bigint } {
  const { state } = useApp();
  const net = state.network;
  const have = state.account.money;
  // Gas units → cents of the same token (shared balance only): the reserve is in the gas token's decimals.
  const reserve = net.money.sharesNativeBalance ? state.setup.ownerGasMin / 10n ** BigInt(Math.max(0, net.gas.decimals - 2)) : 0n;
  const max = have > reserve ? have - reserve : 0n;
  return { max, suggested: max < DEFAULT_DEPOSIT ? max : DEFAULT_DEPOSIT, have, reserve };
}

/** The amount's problem, or null when it can be sent. */
export function amountError(v: bigint | null, max: bigint): 'wallet.amount.bad' | 'wallet.amount.tooMuch' | null {
  if (v === null) return 'wallet.amount.bad';
  if (v > max) return 'wallet.amount.tooMuch';
  return null;
}

/** No money to add: the wallet holds no dollar tokens (or no more than the fee reserve). Faucet links. */
export function NoFunds() {
  const { t, fmt } = useI18n();
  const { state } = useApp();
  const { have, reserve } = useDepositLimit();
  const owner = state.account.wallet?.owner;
  return (
    <div className="wiz-funds" data-testid="deposit-no-funds">
      <div className="row">
        <Icon name="alert" size={16} />
        <span>{reserve > 0n ? t('wallet.deposit.noFundsReserve', { have: fmt.chips(have), reserve: fmt.chips(reserve) }) : t('wallet.deposit.noFunds', { have: fmt.chips(have) })}</span>
      </div>
      <div className="row">
        {owner && <code className="mono">{owner}</code>}
        <FaucetLinks asset="money" />
      </div>
    </div>
  );
}

/**
 * The owner wallet is short of gas (network fees): what it has, what it needs, faucet links. Null
 * when the gas suffices or money and gas are one balance (NoFunds covers that case).
 */
export function GasLow() {
  const { t } = useI18n();
  const { state } = useApp();
  const gas = useGasFmt();
  const a = state.account;
  const min = state.setup.ownerGasMin;
  if (state.network.money.sharesNativeBalance || !a.wallet || min === 0n || a.gas >= min) return null;
  return (
    <div className="wiz-funds" data-testid="gas-low">
      <div className="row">
        <Icon name="alert" size={16} />
        <span>{t('wallet.gasLow', { have: gas(a.gas, 'both'), min: gas(min, 'both') })}</span>
      </div>
      <div className="row">
        <code className="mono">{a.wallet.owner}</code>
        <FaucetLinks asset="gas" />
      </div>
    </div>
  );
}

function useRun(): [boolean, (f: () => Promise<unknown>, then?: () => void) => void] {
  const [busy, setBusy] = useState(false);
  return [
    busy,
    (f, then) => {
      setBusy(true);
      void f()
        .then(() => then?.())
        .catch(() => {}) // the port shows the error (or "declined") as a toast
        .finally(() => setBusy(false));
    },
  ];
}

/** Wallet → game balance. */
export function DepositForm({ onDone }: { onDone: () => void }) {
  const { t, fmt } = useI18n();
  const { port } = useApp();
  const { max, suggested, have, reserve } = useDepositLimit();
  const [amount, setAmount] = useState<bigint | null>(suggested);
  const [busy, run] = useRun();
  if (max <= 0n) return <NoFunds />;
  const err = amountError(amount, max);
  return (
    <div className="money-form" data-testid="deposit-form">
      <h3>{t('wallet.deposit.title')}</h3>
      <p className="muted">{reserve > 0n ? t('wallet.deposit.textReserve', { have: fmt.chips(have), reserve: fmt.chips(reserve) }) : t('wallet.deposit.text', { have: fmt.chips(have) })}</p>
      <label className="field">
        <span className="field__label">{t('wallet.amount')}</span>
        <div className="row">
          <MoneyInput label={t('wallet.amount')} value={amount} onChange={setAmount} invalid={amount !== null && err !== null} testId="deposit-amount" />
          <button className="btn btn--sm btn--ghost" type="button" onClick={() => setAmount(max)}>
            {t('wallet.amount.all')} · {fmt.chips(max)}
          </button>
        </div>
        {err && amount !== null && <span className="field__error">{t(err)}</span>}
      </label>
      <div className="row">
        <button className="btn btn--primary" disabled={busy || err !== null || amount === 0n} onClick={() => run(() => port.commands.deposit(amount!), onDone)} data-testid="deposit-send">
          {busy ? <span className="spinner" /> : <Icon name="arrowDown" size={16} />}
          {t('wallet.deposit.send', { amount: fmt.chips(amount ?? 0n) })}
        </button>
        <button className="btn btn--ghost" disabled={busy} onClick={onDone}>
          {t('common.cancel')}
        </button>
        <span className="field__hint">{t('cost.moneyMove')}</span>
      </div>
    </div>
  );
}

/** Game balance → the owner wallet or another address. */
export function WithdrawForm({ onDone }: { onDone: () => void }) {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const max = state.account.chips;
  const [amount, setAmount] = useState<bigint | null>(max);
  const [dest, setDest] = useState<'mine' | 'other'>('mine');
  const [addr, setAddr] = useState('');
  const [busy, run] = useRun();
  const err = amountError(amount, max);
  const addrOk = dest === 'mine' || isAddress(addr.trim());
  const to = dest === 'other' ? (addr.trim() as Address) : undefined;
  return (
    <div className="money-form" data-testid="withdraw-form">
      <h3>{t('wallet.withdraw.title')}</h3>
      <p className="muted">{t('wallet.withdraw.text', { max: fmt.chips(max) })}</p>
      <label className="field">
        <span className="field__label">{t('wallet.amount')}</span>
        <div className="row">
          <MoneyInput label={t('wallet.amount')} value={amount} onChange={setAmount} invalid={amount !== null && err !== null} testId="withdraw-amount" />
          <button className="btn btn--sm btn--ghost" type="button" onClick={() => setAmount(max)}>
            {t('wallet.amount.all')} · {fmt.chips(max)}
          </button>
        </div>
        {err && amount !== null && <span className="field__error">{t(err)}</span>}
      </label>
      <div className="field">
        <span className="field__label">{t('wallet.withdraw.to')}</span>
        <Seg
          value={dest}
          onChange={setDest}
          label={t('wallet.withdraw.to')}
          options={[
            { value: 'mine', label: t('wallet.withdraw.toMine') },
            { value: 'other', label: t('wallet.withdraw.toOther') },
          ]}
        />
        {dest === 'other' && (
          <>
            <input className={`input mono${addr && !addrOk ? ' input--invalid' : ''}`} placeholder={t('wallet.withdraw.address')} value={addr} onChange={(e) => setAddr(e.target.value)} spellCheck={false} data-testid="withdraw-to" />
            {addr && !addrOk && <span className="field__error">{t('wallet.withdraw.badAddress')}</span>}
          </>
        )}
      </div>
      <div className="row">
        <button className="btn btn--primary" disabled={busy || err !== null || amount === 0n || !addrOk} onClick={() => run(() => port.commands.withdraw(amount!, to), onDone)} data-testid="withdraw-send">
          {busy ? <span className="spinner" /> : <Icon name="arrowUp" size={16} />}
          {t('wallet.withdraw.send', { amount: fmt.chips(amount ?? 0n) })}
        </button>
        <button className="btn btn--ghost" disabled={busy} onClick={onDone}>
          {t('common.cancel')}
        </button>
        <span className="field__hint">{t('cost.moneyMove')}</span>
      </div>
    </div>
  );
}
