// SPDX-License-Identifier: MIT OR Apache-2.0
// The connection wizard (docs/CLIENT.md §4.1): an overview, then seven numbered steps with a
// persistent "Step N of 7" header and progress bar, each explaining BEFORE its button what the
// wallet will show, why it is needed, what it cannot do and which warnings are expected on this
// beta. Completion comes from chain and device state, so the wizard resumes where the player left.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { MASTER_KEY_PURPOSE, dollarsInput, parseDollars } from '@trust-poker/core';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { SETUP_STEP_COUNT, expectedConfirmations, isUserRejection, resumeStep, setupInputsKnown, setupProgress, type SetupProgress, type SetupStepId } from '../../model/setup';
import type { AppState } from '../../port/port';
import { clock } from '../../port/clock';
import { navigate, setupHref, type SetupRoute } from '../app/router';
import { useApp } from '../app/store';
import { Icon, type IconName } from '../kit/Icon';
import { Addr, CopyButton } from '../kit/kit';
import { SaveFileButton } from '../kit/SaveFileButton';
import { ConnectOptions } from './ConnectOptions';
import { NicknameField, nameSendable, useNameStatus } from './NicknameField';
import { MoneyInput, NoFunds, amountError, useDepositLimit } from './MoneyForms';
import { FaucetLinks, useGasFmt } from '../kit/money';
import { ACTION_GAS } from '../../model/costs';

const ICON: Record<SetupStepId, IconName> = { connect: 'wallet', network: 'globe', name: 'users', master: 'key', grant: 'shield', gas: 'zap', deposit: 'coins' };
/**
 * Owner gas the nickname step asks for: setName's gas at four times the current price (a node wants
 * gas limit × maxFeePerGas up front, and maxFeePerGas is about twice the base fee); 1 wei while
 * the price is unknown.
 */
const nameGasMin = (state: AppState): bigint => {
  const g = ACTION_GAS.name * state.network.gasPrice * 4n;
  return g > 0n ? g : 1n;
};

export const stepName = (id: SetupStepId): MsgKey => `wiz.s.${id}` as MsgKey;

/** Progress of the connection wizard for the current app state. */
export function useSetupProgress(): SetupProgress & { known: boolean } {
  const { state } = useApp();
  return { ...setupProgress(state, clock.now()), known: setupInputsKnown(state) };
}

/**
 * The page still shows the wizard: a step that finishes after the player went elsewhere (a
 * transaction waiting out an RPC rate limit, live lobby run on Plasma Testnet 2026-12-02) does
 * not navigate.
 */
export function wizardStillOpen(hash: string): boolean {
  return hash === '#/setup' || hash.startsWith('#/setup/') || hash.startsWith('#/setup?');
}

/** Where to send a player who must finish setup before `ret` (create or join a table). */
export function setupGateHref(ret: string): string {
  return setupHref(null, { ret });
}

// ------------------------------------------------------------------ progress header

function WizardBar({ progress, active, onJump }: { progress: SetupProgress; active: number | null; onJump: (n: number) => void }) {
  const { t } = useI18n();
  return (
    <ol className="wiz-bar" aria-label={t('wiz.done.count', { n: progress.doneCount, total: SETUP_STEP_COUNT })}>
      {progress.steps.map((s) => {
        const st = s.n === active ? 'current' : s.done ? 'done' : 'todo';
        const reachable = s.done || s.n === progress.current;
        return (
          <li key={s.id} className={`wiz-bar__seg wiz-bar__seg--${st}`} data-testid={`wiz-seg-${s.n}`} data-state={st} aria-current={s.n === active ? 'step' : undefined}>
            <button type="button" disabled={!reachable} onClick={() => onJump(s.n)} title={t(stepName(s.id))}>
              <span className="wiz-bar__line" />
              <span className="wiz-bar__label">
                <span className="wiz-bar__num">{s.done && s.n !== active ? <Icon name="check" size={12} /> : s.n}</span>
                <span className="wiz-bar__name">{t(stepName(s.id))}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

// ------------------------------------------------------------------ building blocks

type PromptKind = 'connect' | 'network' | 'signature' | 'transaction' | 'none';
type Row = readonly [label: string, value: ReactNode, copy?: string];

function WalletShows({ kind, text, rows, note }: { kind: PromptKind; text: string; rows?: readonly Row[]; note?: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="wiz-box wiz-box--prompt" data-testid="wiz-shows">
      <div className="wiz-box__head">
        <Icon name={kind === 'transaction' ? 'zap' : kind === 'none' ? 'cpu' : kind === 'network' ? 'globe' : kind === 'connect' ? 'link' : 'key'} size={16} />
        <b>{t('wiz.shows')}</b>
        <span className={`badge ${kind === 'transaction' ? 'badge--warn' : 'badge--info'}`}>{t(`wiz.kind.${kind}` as MsgKey)}</span>
      </div>
      <p>{text}</p>
      {rows && rows.length > 0 && (
        <dl className="wiz-kv">
          {rows.map(([label, value, copy]) => (
            <div key={label} className="wiz-kv__row">
              <dt>{label}</dt>
              <dd>
                <span className="wiz-kv__val">{value}</span>
                {copy && <CopyButton text={copy} small />}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {note && <div className="wiz-box__note">{note}</div>}
    </section>
  );
}

function Warnings({ items }: { items: readonly string[] }) {
  const { t } = useI18n();
  return (
    <section className="wiz-box wiz-box--warn" data-testid="wiz-warnings">
      <div className="wiz-box__head">
        <Icon name="alert" size={16} />
        <b>{t('wiz.warnings')}</b>
      </div>
      <ul>
        {items.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
      <p className="wiz-stop">
        <Icon name="x" size={14} />
        {t('wiz.stop')}
      </p>
    </section>
  );
}

function Cannot({ text }: { text: string }) {
  const { t } = useI18n();
  return (
    <p className="wiz-cannot">
      <Icon name="shield" size={16} />
      <span>
        <b>{t('wiz.cannot')}: </b>
        {text}
      </span>
    </p>
  );
}

// ------------------------------------------------------------------ overview

/** All seven steps, one line each, with totals (also the welcome screen's right column). */
export function WizardOverview({ compact, route }: { compact?: boolean; route?: SetupRoute }) {
  const { t } = useI18n();
  const { state } = useApp();
  const progress = useSetupProgress();
  const kind = state.account.wallet?.kind ?? null;
  const next = resumeStep(progress, state.setup.wallet) ?? SETUP_STEP_COUNT;
  return (
    <div className={`wiz-overview${compact ? ' wiz-overview--compact' : ''}`} data-testid="wiz-overview">
      {!compact && <p className="wiz-lead">{t('wiz.overview.lead')}</p>}
      <ol className="wiz-list">
        {progress.steps.map((s) => (
          <li key={s.id} className={s.done ? 'is-done' : ''}>
            <span className="wiz-list__n">{s.done ? <Icon name="check" size={13} /> : s.n}</span>
            <span>
              <b>{t(stepName(s.id))}</b>
              <span className="wiz-list__text">{t(`wiz.o.${s.id}` as MsgKey, { name: state.network.name })}</span>
            </span>
          </li>
        ))}
      </ol>
      <div className="wiz-facts">
        <span>
          <Icon name="check" size={15} />
          {kind === 'builtin' ? t('wiz.fact.confirm.builtin') : t('wiz.fact.confirm', { n: expectedConfirmations(kind, state.network.names !== '') })}
        </span>
        <span>
          <Icon name="clock" size={15} />
          {t('wiz.fact.time')}
        </span>
      </div>
      {progress.complete ? (
        <a className="btn btn--primary btn--lg btn--block" href={route?.ret ?? '#/lobby'} data-testid="wiz-start">
          {t('wiz.ready.go')}
          <Icon name="chevronRight" size={18} />
        </a>
      ) : (
        <a className="btn btn--primary btn--lg btn--block" href={setupHref(next, { check: route?.check ?? false, ret: route?.ret ?? null })} data-testid="wiz-start">
          {progress.doneCount === 0 ? t('wiz.start') : t('wiz.continue', { n: next })}
          <Icon name="chevronRight" size={18} />
        </a>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ the wizard

interface StepError {
  step: number;
  declined: boolean;
  message: string;
}

export function SetupWizard({ route }: { route: SetupRoute }) {
  const { t, fmt } = useI18n();
  const gas = useGasFmt();
  const { state, port } = useApp();
  const cmd = port.commands;
  const progress = useSetupProgress();
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<StepError | null>(null);
  const [budget, setBudget] = useState('');
  // The amount typed in the "Add money" step; null = the suggestion (it follows the wallet balance).
  const [depositIn, setDepositIn] = useState<{ v: bigint | null } | null>(null);
  const limit = useDepositLimit();
  const depositAmount = depositIn ? depositIn.v : limit.suggested;
  const depositErr = amountError(depositAmount, limit.max);
  const [nameInput, setNameInput] = useState('');
  const nameStatus = useNameStatus(nameInput);
  const attempted = useRef(new Set<number>());
  const kind = state.account.wallet?.kind ?? null;
  const builtin = kind === 'builtin';
  const su = state.setup;
  const a = state.account;

  // Which page: an explicit step, or the first unfinished one (overview on a first visit).
  const view: 'overview' | 'ready' | number =
    route.step !== null
      ? route.step
      : progress.complete
        ? route.check
          ? 'overview'
          : 'ready'
        : progress.doneCount === 0 && su.wallet === 'none'
          ? 'overview'
          : resumeStep(progress, su.wallet)!;
  const go = (v: SetupRoute['step']) => navigate(setupHref(v, { check: route.check, ret: route.ret }));
  const step = typeof view === 'number' ? progress.steps[view - 1]! : null;

  const run = async (n: number, f: () => Promise<unknown>, advance = true) => {
    setBusy(n);
    setError(null);
    try {
      await f();
      // Resume at the next unfinished step (or "ready"), unless the player has left the wizard
      // while the step was running: a late step must not pull them back from the lobby.
      if (advance && wizardStillOpen(location.hash)) go(null);
    } catch (e) {
      setError({ step: n, declined: isUserRejection(e), message: (e as Error).message?.split('\n')[0] ?? String(e) });
    } finally {
      setBusy(null);
    }
  };

  const ownerGasOk = a.gas >= su.ownerGasMin;
  const actionFor = (id: SetupStepId): (() => Promise<unknown>) | null => {
    switch (id) {
      case 'network':
        return cmd.switchNetwork;
      case 'name':
        return nameSendable(nameStatus) && a.gas >= nameGasMin(state) ? () => cmd.setNickname(nameInput) : null;
      case 'master':
        return cmd.unlockMaster;
      case 'grant': {
        const b = budget ? parseDollars(budget) : null;
        return () => cmd.signGrant(b ?? undefined);
      }
      case 'gas':
        return ownerGasOk && su.masterReady ? cmd.fundSession : null;
      case 'deposit':
        return depositErr === null && depositAmount! > 0n ? () => cmd.deposit(depositAmount!) : null;
      default:
        return null;
    }
  };

  // Built-in wallet: steps 2–6 complete silently, one after another (not in check mode, and
  // each step only once per visit: a failure stops and shows the reason with a retry).
  useEffect(() => {
    if (!builtin || route.check || !step || step.done || busy !== null || error) return;
    if (step.n !== progress.current || attempted.current.has(step.n)) return;
    // Steps that need the player: the wallet choice, the nickname, the amount of money.
    if (step.id === 'connect' || step.id === 'network' || step.id === 'name' || step.id === 'deposit') return;
    const f = actionFor(step.id);
    if (!f) return;
    attempted.current.add(step.n);
    void run(step.n, f);
  });

  // Built-in wallet sent here by a gate (create / join) and every missing step completed silently
  // (e.g. the session gas ran low after a few hands): straight back, no extra click.
  useEffect(() => {
    // Also when nothing was missing after all (the gate decided on values a fresh window had not
    // read yet): the ready page would only ask for a click back.
    if (builtin && route.ret && progress.complete && busy === null) navigate(route.ret);
  });

  if (view === 'overview') {
    return (
      <main className="page wiz">
        <WizardHeader kicker={route.check ? t('wiz.check') : t('wiz.kicker')} title={t('wiz.overview.title')} progress={progress} active={null} onJump={go} />
        <div className="wiz-card">
          <WizardOverview route={route} />
        </div>
      </main>
    );
  }

  if (view === 'ready') {
    const g = su.grant;
    return (
      <main className="page wiz">
        <WizardHeader kicker={t('wiz.done.count', { n: progress.doneCount, total: SETUP_STEP_COUNT })} title={progress.complete ? t('wiz.ready.title') : t('wiz.ready.notYet')} progress={progress} active={null} onJump={go} />
        <div className="wiz-card wiz-ready" data-testid="wiz-ready">
          <div className="wiz-ready__icon">
            <Icon name={progress.complete ? 'check' : 'alert'} size={30} />
          </div>
          <p className="wiz-lead">{progress.complete ? t('wiz.ready.lead') : t('wiz.continue', { n: resumeStep(progress, su.wallet) ?? 1 })}</p>
          <dl className="wiz-kv">
            {a.wallet && (
              <div className="wiz-kv__row">
                <dt>{t(stepName('connect'))}</dt>
                <dd>
                  <Addr address={a.wallet.owner} size={18} />
                </dd>
              </div>
            )}
            {su.nickname && (
              <div className="wiz-kv__row">
                <dt>{t(stepName('name'))}</dt>
                <dd className="mono" data-testid="ready-nickname">{su.nickname}</dd>
              </div>
            )}
            {su.session && (
              <div className="wiz-kv__row">
                <dt>{t('wiz.row.session')}</dt>
                <dd className="mono">{su.session}</dd>
              </div>
            )}
            {g && (
              <div className="wiz-kv__row">
                <dt>{t(stepName('grant'))}</dt>
                <dd>{t('wiz.grant.done', { until: fmt.dateTime(Number(g.expiry)), spent: fmt.chips(g.spent), max: fmt.chips(g.maxLock) })}</dd>
              </div>
            )}
            <div className="wiz-kv__row">
              <dt>{t(stepName('gas'))}</dt>
              <dd className="num">{gas(su.sessionGas, 'both')}</dd>
            </div>
            <div className="wiz-kv__row">
              <dt>{t('wallet.free')}</dt>
              <dd className="num">{fmt.chips(a.chips)}</dd>
            </div>
          </dl>
          <div className="row wiz-nav">
            {progress.complete ? (
              <a className="btn btn--primary btn--lg" href={route.ret ?? '#/lobby'} data-testid="to-lobby">
                {route.ret?.startsWith('#/table') ? t('wiz.ready.back') : route.ret?.startsWith('#/lobby/create') ? t('wiz.ready.create') : t('wiz.ready.go')}
                <Icon name="chevronRight" size={18} />
              </a>
            ) : (
              <button className="btn btn--primary btn--lg" onClick={() => go(resumeStep(progress, su.wallet))}>
                {t('wiz.continue', { n: resumeStep(progress, su.wallet) ?? 1 })}
              </button>
            )}
          </div>
        </div>
      </main>
    );
  }

  const s = step!;
  const n = s.n;
  const isBusy = busy === n;
  const err = error?.step === n ? error : null;
  const origin = typeof location !== 'undefined' ? location.origin + location.pathname.replace(/index\.html$/, '') : '';
  const net = state.network;
  const chainRows: Row[] = [
    [t('wiz.row.network'), `${net.name} · ${t('wiz.row.chainId')} ${net.chainId}`],
    [t('wiz.row.site'), origin],
  ];
  const scan = t('wiz.warn.scan', { name: net.name });
  // A wallet may show a contract call as an unknown method. The registry (nickname step) and the
  // bank (deposit step) have verified sources on the explorer (docs/DEPLOYMENT.md A8).
  const method = t('wiz.warn.method');
  const owner = a.wallet?.owner ?? '';

  let why: string;
  let shows: ReactNode = null;
  let cannot: string | null = null;
  let warnings: string[] = [];
  let body: ReactNode = null;
  let action: { label: string; testId: string; f: (() => Promise<unknown>) | null } | null = null;
  let doneText: ReactNode = null;

  const silent = <p className="wiz-silent" data-testid="wiz-silent"><Icon name="check" size={15} />{t('wiz.builtin.silent')}</p>;
  /** Owner gas for this step's transaction, with the faucet (and the anvil dev faucet) when short. */
  const funds = (min: bigint) => {
    const ok = a.gas >= min;
    return (
      <div className={`wiz-funds${ok ? ' is-ok' : ''}`} data-testid="wiz-funds">
        <div className="row">
          <Icon name={ok ? 'check' : 'wallet'} size={16} />
          <span>{ok ? t('wiz.gas.balance', { have: gas(a.gas, 'both') }) : t('wiz.gas.needFunds', { have: gas(a.gas, 'both'), min: gas(min, 'both'), name: net.name })}</span>
        </div>
        {!ok && (
          <div className="row">
            {owner && (
              <span className="invite-box">
                <code>{owner}</code>
                <CopyButton text={owner} small />
              </span>
            )}
            {!net.local && <FaucetLinks asset="gas" />}
            {net.local && (
              <button className="btn btn--sm" disabled={busy !== null} onClick={() => void run(n, cmd.devFaucet, false)} data-testid="dev-faucet">
                <Icon name="zap" size={15} />
                {t('onb.gas.devFaucet')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  switch (s.id) {
    case 'connect': {
      // A built-in wallet whose key exists only on this device: the step offers its backup file,
      // and "Next" stays available without it (CLIENT §3.1). A locked wallet also shows the
      // unlock form: the next steps need it unlocked.
      const backup = su.walletBackup === 'needed';
      why = backup ? t('wiz.backup.why') : t('wiz.connect.why');
      shows = <WalletShows kind="connect" text={t('wiz.connect.shows')} rows={[[t('wiz.row.site'), origin]]} />;
      cannot = t('wiz.connect.cannot');
      doneText = a.wallet ? (
        <span className="row" style={{ gap: 10 }}>
          {t('wiz.connect.done', { name: a.wallet.kind === 'browser' ? a.wallet.name : t('set.wallet.builtin') })}
          <Addr address={a.wallet.owner} size={20} />
        </span>
      ) : null;
      // After connecting: a wallet without its backup stays here so the file is offered once.
      const afterConnect = () => go(port.getState().setup.walletBackup === 'needed' ? 1 : null);
      body = (
        <>
          {backup && <WalletBackupBox onSaved={() => port.getState().setup.wallet !== 'locked' && go(null)} />}
          {s.done && su.wallet !== 'locked' ? (
            <button className="btn btn--ghost btn--sm" onClick={() => cmd.disconnect()}>
              {t('wiz.connect.other')}
            </button>
          ) : (
            <ConnectOptions onDone={afterConnect} />
          )}
        </>
      );
      break;
    }
    case 'network':
      why = t('wiz.network.why', { name: net.name });
      shows = builtin ? (
        silent
      ) : (
        <WalletShows
          kind="network"
          text={t('wiz.network.shows', { name: net.name })}
          rows={[
            [t('wiz.row.network'), net.name],
            [t('wiz.row.chainId'), String(net.chainId)],
            [t('wiz.row.currency'), net.gas.symbol],
            [t('wiz.row.rpc'), net.rpcUrl],
            [t('wiz.row.site'), origin],
          ]}
          note={su.walletChainId !== null && !su.walletChainOk ? t('wiz.network.now', { id: su.walletChainId }) : undefined}
        />
      );
      cannot = t('wiz.network.cannot');
      if (!builtin) warnings = [t('wiz.network.warn', { chainId: net.chainId, symbol: net.gas.symbol })];
      doneText = builtin ? t('wiz.network.builtin', { name: net.name }) : t('wiz.network.ok', { name: net.name });
      action = { label: t('wiz.network.switch', { name: net.name }), testId: 'wiz-network', f: actionFor('network') };
      break;
    case 'name': {
      why = t('wiz.name.why');
      const shown = nameSendable(nameStatus) ? nameInput : t('wiz.name.yourName');
      if (!net.names) {
        doneText = t('wiz.name.none');
        break;
      }
      shows = builtin ? (
        silent
      ) : (
        <WalletShows
          kind="transaction"
          text={t('wiz.name.shows')}
          rows={[
            ...chainRows,
            [t('wiz.row.from'), owner],
            [t('wiz.row.contract'), net.names, net.names],
            [t('wiz.row.function'), <span className="mono">setName("{shown}")</span>],
            [t('wiz.row.amount'), gas(0n, 'token')],
            [t('wiz.row.fee'), t('wiz.name.fee')],
          ]}
        />
      );
      cannot = t('wiz.name.cannot');
      warnings = builtin ? [] : [method, scan];
      body = !s.done && (
        <div className="stack">
          <NicknameField value={nameInput} onChange={setNameInput} status={nameStatus} />
          {funds(nameGasMin(state))}
        </div>
      );
      doneText = t('wiz.name.done', { name: su.nickname ?? '' });
      action = { label: nameSendable(nameStatus) ? t('wiz.name.register', { name: nameInput }) : t('wiz.name.registerEmpty'), testId: 'register-name', f: actionFor('name') };
      break;
    }
    case 'master':
      if (su.masterBackup === 'needed') {
        // The wallet signed MasterKey differently twice: S is random and needs its backup now.
        why = t('wiz.mbackup.why');
        body = <MasterBackupBox onSaved={() => go(null)} />;
        break;
      }
      why = t('wiz.master.why');
      if (!builtin) body = !s.done && <MasterRestore />;
      shows = builtin ? (
        silent
      ) : (
        <WalletShows
          kind="signature"
          text={t('wiz.master.shows')}
          rows={[...chainRows, [t('wiz.row.account'), owner], [t('wiz.row.contract'), net.core], [t('wiz.row.message'), <span className="wiz-quote">“{MASTER_KEY_PURPOSE}”</span>]]}
          note={
            <span className="badge badge--gold">
              <Icon name="info" size={12} />
              {t('wiz.master.twiceBadge')}
            </span>
          }
        />
      );
      cannot = t('wiz.master.cannot');
      warnings = builtin ? [] : [t('wiz.master.phishing'), scan];
      doneText = su.session ? t('wiz.master.done', { address: su.session }) : t('wiz.stepDone');
      action = { label: builtin ? t('wiz.builtin.continue') : t('wiz.master.sign'), testId: 'sign-master', f: actionFor('master') };
      break;
    case 'grant': {
      why = t('wiz.grant.why');
      const max = (budget ? parseDollars(budget) : null) ?? su.defaultBudget;
      const expiry = Math.floor(clock.now()) + 86_400;
      shows = builtin ? (
        silent
      ) : (
        <WalletShows
          kind="signature"
          text={t('wiz.grant.shows')}
          rows={[
            ...chainRows,
            [t('wiz.row.contract'), net.core],
            ['owner', owner],
            ['session', su.session ?? '—', su.session ?? undefined],
            ['tableId', t('wiz.grant.tableAny')],
            ['maxLock', t('wiz.grant.maxLock', { n: fmt.chips(max) })],
            ['expiry', t('wiz.grant.expiry', { at: fmt.dateTime(expiry) })],
            ['salt', t('wiz.grant.salt')],
          ]}
        />
      );
      cannot = t('wiz.grant.cannot', { budget: fmt.chips(max) });
      warnings = builtin ? [] : [t('wiz.grant.permit'), scan];
      body = !s.done && (
        <label className="field wiz-budget">
          <span className="field__label">{t('wiz.grant.budget')}</span>
          <input className="input num" inputMode="decimal" placeholder={dollarsInput(su.defaultBudget)} value={budget} onChange={(e) => setBudget(e.target.value.replace(/[^\d.,]/g, ''))} data-testid="grant-budget" />
        </label>
      );
      doneText = su.grant ? t('wiz.grant.done', { until: fmt.dateTime(Number(su.grant.expiry)), spent: fmt.chips(su.grant.spent), max: fmt.chips(su.grant.maxLock) }) : null;
      action = { label: builtin ? t('wiz.builtin.continue') : t('wiz.grant.sign'), testId: 'sign-grant', f: actionFor('grant') };
      break;
    }
    case 'gas': {
      why = t('wiz.gas.why');
      const topUp = su.sessionGasTarget > su.sessionGas ? su.sessionGasTarget - su.sessionGas : 0n;
      shows = builtin ? (
        silent
      ) : (
        <WalletShows
          kind="transaction"
          text={t('wiz.gas.shows')}
          rows={[...chainRows, [t('wiz.row.from'), owner], [t('wiz.row.to'), su.session ?? '—', su.session ?? undefined], [t('wiz.row.amount'), <b>{gas(topUp, 'token')}</b>], [t('wiz.row.fee'), t('wiz.fee.small')]]}
        />
      );
      cannot = t('wiz.gas.cannot');
      warnings = builtin ? [] : [scan];
      body = !s.done && funds(su.ownerGasMin);
      doneText = t('wiz.gas.done', { amount: gas(su.sessionGas, 'both') });
      action = { label: builtin ? t('wiz.builtin.continue') : t('wiz.gas.send', { amount: gas(topUp) }), testId: 'fund-session', f: actionFor('gas') };
      break;
    }
    case 'deposit': {
      why = t('wiz.deposit.why');
      const amt = depositAmount ?? 0n;
      shows = builtin ? (
        silent
      ) : (
        <WalletShows
          kind="transaction"
          text={t('wiz.deposit.shows')}
          rows={[...chainRows, [t('wiz.row.from'), owner], [t('wiz.row.contract'), net.bank, net.bank], [t('wiz.row.function'), <span className="mono">depositWithPermit()</span>], [t('wiz.row.amount'), <b>{fmt.chips(amt)}</b>], [t('wiz.row.fee'), t('wiz.fee.small')]]}
        />
      );
      cannot = t('wiz.deposit.cannot');
      warnings = builtin ? [] : [method, scan];
      body =
        !s.done &&
        (limit.max > 0n ? (
          <label className="field wiz-budget">
            <span className="field__label">{t('wallet.amount')}</span>
            <MoneyInput label={t('wallet.amount')} value={depositAmount} onChange={(v) => setDepositIn({ v })} invalid={depositAmount !== null && depositErr !== null} testId="deposit-amount" />
            {depositErr && depositAmount !== null ? <span className="field__error">{t(depositErr)}</span> : <span className="field__hint">{limit.reserve > 0n ? t('wallet.deposit.textReserve', { have: fmt.chips(limit.have), reserve: fmt.chips(limit.reserve) }) : t('wallet.deposit.text', { have: fmt.chips(limit.have) })}</span>}
          </label>
        ) : (
          <NoFunds />
        ));
      doneText = t('wiz.deposit.done', { amount: fmt.chips(a.chips) });
      action = { label: t('wiz.deposit.send', { amount: fmt.chips(amt) }), testId: 'deposit-send', f: actionFor('deposit') };
      break;
    }
  }

  const autoRunning = builtin && isBusy;
  // What a step needs before its button makes sense (the wallet, then the master key).
  const connected = su.wallet === 'connected';
  const blocked = s.id === 'grant' || s.id === 'gas' ? !connected || !su.masterReady || su.masterBackup === 'needed' : !connected;
  const nextView = n < SETUP_STEP_COUNT ? n + 1 : 'ready';

  return (
    <main className="page wiz">
      <WizardHeader kicker={route.check ? t('wiz.check') : t('wiz.kicker')} title={t('wiz.stepOf', { n, total: SETUP_STEP_COUNT, name: t(stepName(s.id)) })} progress={progress} active={n} onJump={go} />
      <div className="wiz-card" data-testid="wiz-step" data-step={n} data-id={s.id} data-done={s.done ? 'true' : 'false'}>
        <div className="wiz-step__head">
          <span className={`wiz-step__icon${s.done ? ' is-done' : ''}`}>
            <Icon name={s.done ? 'check' : ICON[s.id]} size={22} />
          </span>
          <div>
            <h2>{t(stepName(s.id))}</h2>
            <p className="wiz-why">{why}</p>
          </div>
          {s.done && <span className="badge badge--ok">{t('wiz.stepDone')}</span>}
        </div>

        {s.done && doneText && (
          <div className="wiz-done" data-testid="wiz-done">
            <Icon name="check" size={16} />
            <span>{doneText}</span>
          </div>
        )}

        {(!s.done || s.id === 'connect') && body}
        {!s.done && shows}
        {!s.done && cannot && <Cannot text={cannot} />}
        {!s.done && warnings.length > 0 && <Warnings items={warnings} />}
        {!s.done && blocked && su.wallet === 'locked' && (
          <div className="callout callout--info" data-testid="wiz-locked">
            <Icon name="lock" />
            <span>{t('wiz.locked.text')}</span>
            <button className="btn btn--sm" onClick={() => go(1)}>
              {t('wiz.locked.toStep1')}
            </button>
          </div>
        )}

        {err && (
          <div className={`callout${err.declined ? ' callout--info' : ''}`} role="alert" data-testid={err.declined ? 'wiz-declined' : 'wiz-error'}>
            <Icon name={err.declined ? 'info' : 'alert'} />
            <span>{err.declined ? t('wiz.declined') : t('wiz.failed', { message: err.message })}</span>
          </div>
        )}
        {autoRunning && (
          <p className="wiz-silent">
            <span className="spinner" />
            {t('wiz.builtin.running')}
          </p>
        )}

        <div className="row wiz-nav">
          {n > 1 ? (
            <button className="btn btn--ghost" onClick={() => go(n - 1)}>
              <Icon name="chevronLeft" size={16} />
              {t('wiz.back')}
            </button>
          ) : (
            <button className="btn btn--ghost" onClick={() => go('overview')}>
              <Icon name="chevronLeft" size={16} />
              {t('wiz.back')}
            </button>
          )}
          <span className="grow" />
          {!s.done && s.id !== 'connect' && (
            <a className="btn btn--ghost btn--sm" href="#/lobby">
              {t('wiz.skip')}
            </a>
          )}
          {s.done ? (
            <button className="btn btn--primary" onClick={() => go(route.check ? nextView : null)} data-testid="wiz-next">
              {t('wiz.next')}
              <Icon name="chevronRight" size={16} />
            </button>
          ) : (
            action && (
              <button className="btn btn--primary" disabled={!action.f || busy !== null || blocked} onClick={() => action.f && void run(n, action.f)} data-testid={action.testId}>
                {isBusy ? <span className="spinner" /> : null}
                {err ? t('wiz.retry') : action.label}
              </button>
            )
          )}
        </div>
      </div>
    </main>
  );
}

/**
 * Step 1, built-in wallet: its key lives only on this device, so the step offers an encrypted
 * backup file (optional, CLIENT §3.1). It counts as saved once the file is: in the desktop app
 * when the "Save as" dialog wrote it, not when the dialog was cancelled.
 */
function WalletBackupBox({ onSaved }: { onSaved: () => void }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [pw, setPw] = useState('');
  const [file, setFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="wiz-box wiz-box--warn" data-testid="wallet-backup">
      <div className="wiz-box__head">
        <Icon name="download" size={16} />
        <b>{t('wiz.backup.title')}</b>
      </div>
      <p>{t('wiz.backup.text')}</p>
      {file === null ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            void port.commands
              .exportWallet(pw)
              .then((r) => setFile(r.backup), () => {})
              .finally(() => setBusy(false));
          }}
        >
          <label className="field">
            <span className="field__label">{t('wiz.backup.password')}</span>
            <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="backup-password" />
          </label>
          <button className="btn btn--primary" disabled={busy || pw.length < 8} data-testid="backup-export">
            {busy && <span className="spinner" />}
            {t('wiz.backup.create')}
          </button>
        </form>
      ) : (
        <div className="stack">
          <SaveFileButton
            fileName="trust-poker-wallet-backup.json"
            text={file}
            label={state.shell === 'desktop' ? t('wiz.backup.save') : t('wiz.backup.download')}
            testId="backup-download"
            onSaved={() => port.commands.confirmBackup('wallet').then(onSaved)}
          />
          <p className="field__hint">{t('wiz.backup.hint')}</p>
        </div>
      )}
    </section>
  );
}

/**
 * Step 4, a wallet that signs non-deterministically (PROTOCOL §11): the random master secret
 * exists only on this device, so its encrypted backup file is saved before any deposit.
 */
function MasterBackupBox({ onSaved }: { onSaved: () => void }) {
  const { t } = useI18n();
  const { port } = useApp();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [file, setFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="wiz-box wiz-box--warn" data-testid="master-backup">
      <div className="wiz-box__head">
        <Icon name="key" size={16} />
        <b>{t('wiz.mbackup.title')}</b>
      </div>
      <p>{t('wiz.mbackup.text')}</p>
      {file === null ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            void port.commands
              .backupMaster(pw)
              .then(setFile, () => {})
              .finally(() => setBusy(false));
          }}
        >
          <label className="field">
            <span className="field__label">{t('wiz.mbackup.password')}</span>
            <input className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="mbackup-password" />
          </label>
          <label className="field">
            <span className="field__label">{t('welcome.password.repeat')}</span>
            <input className="input" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} data-testid="mbackup-password2" />
          </label>
          <button className="btn btn--primary" disabled={busy || pw.length < 8 || pw !== pw2} data-testid="mbackup-create">
            {busy && <span className="spinner" />}
            {t('wiz.backup.create')}
          </button>
        </form>
      ) : (
        <div className="stack">
          <SaveFileButton fileName="trust-poker-master-key-backup.json" text={file} label={t('wiz.mbackup.download')} testId="mbackup-download" onSaved={() => port.commands.confirmBackup('master').then(onSaved)} />
          <p className="field__hint">{t('wiz.mbackup.hint')}</p>
        </div>
      )}
    </section>
  );
}

/** Step 4 on another device of a wallet with a random master secret: restore it from its backup file. */
function MasterRestore() {
  const { t } = useI18n();
  const { port } = useApp();
  const [json, setJson] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <details className="wiz-restore" data-testid="mrestore">
      <summary>{t('wiz.mrestore.open')}</summary>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void port.commands
            .restoreMaster(json, pw)
            .catch(() => {})
            .finally(() => setBusy(false));
        }}
      >
        <p className="field__hint">{t('wiz.mrestore.text')}</p>
        <label className="field">
          <span className="field__label">{t('welcome.restore.file')}</span>
          <input
            className="input"
            type="file"
            accept="application/json,.json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void f.text().then(setJson);
            }}
            data-testid="mrestore-file"
          />
        </label>
        <label className="field">
          <span className="field__label">{t('wiz.mbackup.password')}</span>
          <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="mrestore-password" />
        </label>
        <button className="btn" disabled={busy || !json || pw.length < 8} data-testid="mrestore-submit">
          {busy && <span className="spinner" />}
          {t('wiz.mrestore.submit')}
        </button>
      </form>
    </details>
  );
}

function WizardHeader({ kicker, title, progress, active, onJump }: { kicker: string; title: string; progress: SetupProgress; active: number | null; onJump: (n: number) => void }) {
  return (
    <header className="wiz-head">
      <div className="wiz-head__kicker">{kicker}</div>
      <h1 data-testid="wiz-title">{title}</h1>
      <WizardBar progress={progress} active={active} onJump={onJump} />
    </header>
  );
}

/** Settings → Setup: how far the wizard is, and a link back into it. */
export function SetupStatus() {
  const { t } = useI18n();
  const progress = useSetupProgress();
  return (
    <div className="row" style={{ gap: 14 }}>
      <span className={`badge ${progress.complete ? 'badge--ok' : 'badge--warn'}`}>{t('set.setup.status', { n: progress.doneCount })}</span>
      <a className="btn btn--sm" href={setupHref('overview', { check: true })} data-testid="open-setup">
        <Icon name="sliders" size={15} />
        {t('set.setup.open')}
      </a>
    </div>
  );
}
