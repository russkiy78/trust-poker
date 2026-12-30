// SPDX-License-Identifier: MIT OR Apache-2.0
// Settings (CLIENT.md §4, §3.2, §5): RPC endpoints, wallet backup, sessions, prefs.
import { useEffect, useState } from 'react';
import type { RpcEndpoint } from '../../model/snapshot';
import { useI18n } from '../../i18n';
import { clock } from '../../port/clock';
import { MoneySwitch } from '../app/MoneySwitch';
import { LangMenu, Page } from '../app/Shell';
import { isRpcUrl } from '../../model/rpcUrl';
import { useApp } from '../app/store';
import { useGasFmt } from '../kit/money';
import { Icon, type IconName } from '../kit/Icon';
import { Addr, CopyButton, Dialog, Progress, Switch, Tip } from '../kit/kit';
import { SaveFileButton } from '../kit/SaveFileButton';
import { CENTER_MESSAGES, usePrefs } from '../prefs';
import { playCues } from '../sfx';
import { SetupStatus } from './SetupWizard';
import { WalletPanel } from './WalletPanel';
import { SignOutDialog } from '../app/AccountMenu';
import { UnitsToggle } from '../table/UnitsToggle';
import { NicknameField, nameSendable, useNameStatus } from './NicknameField';

const SECTIONS: { id: string; key: Parameters<ReturnType<typeof useI18n>['t']>[0]; icon: IconName }[] = [
  { id: 'setup', key: 'set.setup', icon: 'check' },
  { id: 'nickname', key: 'set.name', icon: 'users' },
  { id: 'network', key: 'set.network', icon: 'globe' },
  { id: 'wallet', key: 'set.wallet', icon: 'wallet' },
  { id: 'sessions', key: 'set.sessions', icon: 'key' },
  { id: 'prefs', key: 'set.prefs', icon: 'sliders' },
  { id: 'diagnostics', key: 'set.diag', icon: 'info' },
];

export function SettingsScreen({ section }: { section: string }) {
  const { t, fmt } = useI18n();
  const gas = useGasFmt();
  const { state, port } = useApp();
  const cmd = port.commands;
  const { prefs, set } = usePrefs();
  const [custom, setCustom] = useState('');
  const [exporting, setExporting] = useState(false);
  const [signingOut, setSigningOut] = useState<null | 'disconnect' | 'forget'>(null);
  const [diagCopied, setDiagCopied] = useState(false);
  const [benching, setBenching] = useState(false);

  useEffect(() => {
    if (section !== 'network' && section !== 'setup') document.getElementById(`s-${section}`)?.scrollIntoView({ block: 'start' });
  }, [section]);

  const move = (i: number, d: -1 | 1) => {
    const list = [...state.rpc];
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    void cmd.setRpc(list);
  };
  const toggle = (i: number, on: boolean) => void cmd.setRpc(state.rpc.map((r, k) => (k === i ? { ...r, enabled: on } : r)));
  const a = state.account;
  const now = clock.now();

  return (
    <Page title={t('set.title')}>
      <div className="settings">
        <nav className="snav">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#/settings/${s.id}`} className={section === s.id ? 'on' : ''}>
              <Icon name={s.icon} size={17} />
              {t(s.key)}
            </a>
          ))}
        </nav>
        <div className="sections">
          <div className="sections__col">
            <section className="panel" id="s-setup">
              <div className="panel__head">
                <div>
                  <h2>{t('set.setup')}</h2>
                  <p className="muted" style={{ marginTop: 4 }}>
                    {t('set.setup.text')}
                  </p>
                </div>
                <SetupStatus />
              </div>
            </section>
            <NicknamePanel />
            <section className="panel" id="s-network">
              <div className="panel__head">
                <div>
                  <h2>{t('set.network')}</h2>
                  <p className="muted" style={{ marginTop: 4 }}>
                    {t('set.network.text')}
                  </p>
                </div>
                <span className={`badge ${state.network.real ? 'badge--gold' : 'badge--ok'}`}>
                  <span className="dot" />
                  {state.network.name} · {state.network.chainId}
                </span>
              </div>
              <div className="panel__body">
                {state.network.other !== null && (
                  <div className="pref" data-testid="settings-money">
                    <div>
                      <b>{t('mode.title')}</b>
                      <p className="field__hint">{t('set.money.text')}</p>
                    </div>
                    <MoneySwitch />
                  </div>
                )}
                {/* THREAT_MODEL §4.5 / residual risk 13: card shares are computed only on data that two endpoints agree on. */}
                {new Set(state.rpc.filter((r) => r.enabled).map((r) => r.url)).size < 2 && (
                  <div className="callout" role="note" data-testid="rpc-single" style={{ marginBottom: 12 }}>
                    <Icon name="alert" />
                    <span>{t('set.rpc.single')}</span>
                  </div>
                )}
                {state.rpc.map((r, i) => (
                  <RpcRow key={r.url} r={r} i={i} n={state.rpc.length} onMove={move} onToggle={toggle} />
                ))}
                <form
                  className="row"
                  style={{ marginTop: 12 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!isRpcUrl(custom)) return;
                    void cmd.setRpc([...state.rpc, { url: custom.trim(), provider: t('set.rpc.custom'), official: false, enabled: true, latencyMs: null }]);
                    setCustom('');
                  }}
                >
                  <input className="input mono" placeholder={t('set.rpc.placeholder')} value={custom} onChange={(e) => setCustom(e.target.value)} />
                  <button className="btn" disabled={!isRpcUrl(custom)}>
                    <Icon name="plus" size={16} />
                    {t('set.rpc.add')}
                  </button>
                </form>
                {/* Web only: the desktop shell opens allow-listed hosts only, and the networks' docs are not among them. */}
                {state.shell === 'web' && state.network.rpcListUrl !== '' && (
                  <p className="field__hint" style={{ marginTop: 10 }} data-testid="rpc-list-source">
                    {t('set.rpc.source')}:{' '}
                    <a href={state.network.rpcListUrl} target="_blank" rel="noreferrer noopener">
                      {state.network.rpcListUrl.replace(/^https:\/\//, '').replace(/\.md$/, '')}
                    </a>
                  </p>
                )}
              </div>
            </section>

            <WalletPanel />
          </div>
          <div className="sections__col">
            <section className="panel" id="s-account">
              <div className="panel__head">
                <h2>{t('set.account')}</h2>
                <div className="row">
                  <button className="btn btn--sm btn--ghost" onClick={() => setSigningOut('disconnect')} data-testid="settings-disconnect">
                    <Icon name="logout" size={15} />
                    {t('account.disconnect')}
                  </button>
                  {a.wallet?.kind === 'builtin' && (
                    <button className="btn btn--sm btn--ghost" onClick={() => setSigningOut('forget')}>
                      <Icon name="trash" size={15} />
                      {t('account.forget')}
                    </button>
                  )}
                </div>
              </div>
              {signingOut && <SignOutDialog forgetWallet={signingOut === 'forget'} onClose={() => setSigningOut(null)} />}
              <div className="panel__body stack">
                {a.wallet && (
                  <dl className="kv">
                    <dt>{t('set.wallet.owner')}</dt>
                    <dd>
                      <Addr address={a.wallet.owner} />
                    </dd>
                    <dt>{t('set.wallet.kind')}</dt>
                    <dd>{a.wallet.kind === 'browser' ? t('set.wallet.browser') : t('set.wallet.builtin')}</dd>
                  </dl>
                )}
                <div className="row">
                  <Tip wrap text={a.wallet?.kind === 'builtin' ? t('set.wallet.export.hint') : t('set.wallet.export.browser')}>
                    <button className="btn btn--sm" disabled={a.wallet?.kind !== 'builtin'} onClick={() => setExporting(true)} data-testid="export-wallet">
                      <Icon name="download" size={15} />
                      {t('set.wallet.export')}
                    </button>
                  </Tip>
                </div>
                <div className="callout callout--info">
                  <Icon name="info" />
                  <span>{t('set.wallet.backupNote')}</span>
                </div>
              </div>
            </section>

            <section className="panel" id="s-sessions">
              <div className="panel__head">
                <div>
                  <h2>{t('set.sessions')}</h2>
                  <p className="muted" style={{ marginTop: 4 }}>
                    {t('set.sessions.text')}
                  </p>
                </div>
              </div>
              <div className="panel__body">
                {a.sessions.map((s) => {
                  const expired = Number(s.grant.expiry) < now;
                  const status = s.revoked ? 'revoked' : expired ? 'expired' : 'active';
                  const used = Number(s.spent) / Number(s.grant.maxLock || 1n);
                  return (
                    <div key={s.address} className={`session${status !== 'active' ? ' session--off' : ''}`}>
                      <div className="row">
                        <b>{t('set.session.key', { k: s.keyNumber })}</b>
                        <Addr address={s.address} size={18} />
                        <span className="grow" />
                        <span className={`badge ${status === 'active' ? 'badge--ok' : status === 'revoked' ? 'badge--danger' : ''}`}>
                          {t(status === 'active' ? 'set.session.active' : status === 'revoked' ? 'set.session.revoked' : 'set.session.expired')}
                        </span>
                      </div>
                      <div className="session__grid">
                        <div>
                          <span>{t('set.session.scope')}</span>
                          <b>{s.grant.tableId === 0n ? t('set.session.anyTable') : t('hist.table', { id: String(s.grant.tableId) })}</b>
                        </div>
                        <div>
                          <span>{t('set.session.budget')}</span>
                          <b className="num">
                            {fmt.chips(s.spent)} / {fmt.chips(s.grant.maxLock)}
                          </b>
                          <Progress value={used} />
                        </div>
                        <div>
                          <span>{t('set.session.expires')}</span>
                          <b className="num">{fmt.dateTime(Number(s.grant.expiry))}</b>
                        </div>
                        <div>
                          <span>{t('set.session.gas')}</span>
                          <b className="num">{gas(s.gas, 'both')}</b>
                        </div>
                      </div>
                      {status === 'active' && (
                        <div className="row">
                          <Tip wrap text={t('set.session.rotate.hint')}>
                            <button className="btn btn--sm" onClick={() => void cmd.rotateSessionKey().catch(() => {})}>
                              <Icon name="refresh" size={15} />
                              {t('set.session.rotate')}
                            </button>
                          </Tip>
                          <Tip wrap text={t('set.session.revoke.hint')}>
                            <button className="btn btn--sm btn--danger" onClick={() => void cmd.revokeGrant(s.grantId).catch(() => {})}>
                              <Icon name="x" size={15} />
                              {t('set.session.revoke')}
                            </button>
                          </Tip>
                          <button className="btn btn--sm btn--ghost" onClick={() => void cmd.fundSession().catch(() => {})}>
                            <Icon name="fuel" size={15} />
                            {t('set.session.fund')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="panel" id="s-prefs">
              <div className="panel__head">
                <h2>{t('set.prefs')}</h2>
              </div>
              <div className="panel__body">
                <div className="pref">
                  <b>{t('set.prefs.language')}</b>
                  <LangMenu full />
                </div>
                <div className="pref">
                  <div>
                    <b>{t('set.prefs.sound')}</b>
                    <p>{t('set.prefs.sound.hint')}</p>
                  </div>
                  <div className="row" style={{ gap: 12 }}>
                    {prefs.sound && (
                      <button className="btn btn--sm btn--ghost" onClick={() => playCues(['turn', 'card', 'card', 'card', 'raise'])} data-testid="settings-sound-test">
                        {t('set.prefs.sound.test')}
                      </button>
                    )}
                    <Switch checked={prefs.sound} onChange={(sound) => set({ sound })} />
                  </div>
                </div>
                <div className="pref">
                  <div>
                    <b>{t('set.prefs.deck')}</b>
                    <p>{t('set.prefs.deck.hint')}</p>
                  </div>
                  <Switch checked={prefs.fourColor} onChange={(fourColor) => set({ fourColor })} />
                </div>
                <div className="pref">
                  <div>
                    <b>{t('units.title')}</b>
                    <p>{t('units.hint')}</p>
                  </div>
                  <UnitsToggle withLabel={false} />
                </div>
                <div className="pref pref--list" data-testid="settings-center">
                  <div>
                    <b>{t('set.prefs.center')}</b>
                    <p>{t('set.prefs.center.hint')}</p>
                  </div>
                  <div className="pref__switches">
                    {CENTER_MESSAGES.map((k) => (
                      <Switch key={k} checked={prefs.center[k]} onChange={(on) => set({ center: { ...prefs.center, [k]: on } })} label={t(`set.prefs.center.${k}`)} />
                    ))}
                  </div>
                </div>
              </div>
            </section>
            <section className="panel" id="s-diagnostics">
              <div className="panel__head">
                <div>
                  <h2>{t('set.diag')}</h2>
                  <p className="muted" style={{ marginTop: 4 }}>
                    {t('set.diag.text')}
                  </p>
                </div>
                <button
                  className="btn btn--sm"
                  data-testid="copy-diagnostics"
                  onClick={() => {
                    void globalThis.navigator?.clipboard?.writeText(cmd.diagnostics()).catch(() => {});
                    setDiagCopied(true);
                    setTimeout(() => setDiagCopied(false), 1500);
                  }}
                >
                  <Icon name={diagCopied ? 'check' : 'copy'} size={15} />
                  {diagCopied ? t('common.copied') : t('set.diag.copy')}
                </button>
              </div>
              <div className="panel__body">
                <dl className="kv">
                  <dt>{t('set.diag.build')}</dt>
                  <dd className="mono">
                    {state.network.version !== '' ? `v${state.network.version} · ` : ''}
                    {state.network.commit || 'dev'}
                  </dd>
                  <dt>{t('set.diag.prover')}</dt>
                  <dd>{state.proverMode}</dd>
                  <dt>{t('onb.device.threads')}</dt>
                  <dd className="num">{state.device.threads}</dd>
                  <dt>{t('onb.device.shuffle')}</dt>
                  <dd className="num">
                    {state.device.shuffleSeconds !== null ? t('common.seconds', { n: state.device.shuffleSeconds }) : '—'}{' '}
                    <button className="btn btn--sm" data-testid="device-benchmark" disabled={benching} onClick={() => {
                      setBenching(true);
                      void cmd.runBenchmark().catch(() => {}).finally(() => setBenching(false));
                    }}>
                      {benching ? <span className="spinner" /> : <Icon name="zap" size={15} />}
                      {t('onb.device.benchmark')}
                    </button>
                  </dd>
                </dl>
              </div>
            </section>
          </div>
        </div>
      </div>
      {exporting && <ExportDialog onClose={() => setExporting(false)} />}
    </Page>
  );
}

function ExportDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [pw, setPw] = useState('');
  const [out, setOut] = useState<{ backup: string; privateKey: string } | null>(null);
  const [reveal, setReveal] = useState(false);
  return (
    <Dialog title={t('set.wallet.export')} size="narrow" onClose={onClose}>
      {!out ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void port.commands.exportWallet(pw).then(setOut, () => {});
          }}
        >
          <p className="dim">{t('set.wallet.export.text')}</p>
          <label className="field">
            <span className="field__label">{t('welcome.password')}</span>
            <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          </label>
          <button className="btn btn--primary" disabled={pw.length < 8}>
            {t('set.wallet.export.unlock')}
          </button>
        </form>
      ) : (
        <div className="stack">
          <SaveFileButton
            fileName="trust-poker-wallet-backup.json"
            text={out.backup}
            label={state.shell === 'desktop' ? t('set.wallet.export.save') : t('set.wallet.export.download')}
            testId="export-download"
            onSaved={() => port.commands.confirmBackup('wallet')}
          />
          <p className="field__hint">{t('set.wallet.export.fileHint')}</p>
          <div className="callout">
            <Icon name="alert" />
            <span>{t('set.wallet.export.keyWarning')}</span>
          </div>
          {reveal ? (
            <div className="invite-box">
              <code>{out.privateKey}</code>
              <CopyButton text={out.privateKey} small />
            </div>
          ) : (
            <button className="btn btn--sm btn--danger" onClick={() => setReveal(true)}>
              <Icon name="eye" size={15} />
              {t('set.wallet.reveal')}
            </button>
          )}
        </div>
      )}
    </Dialog>
  );
}

function RpcRow({ r, i, n, onMove, onToggle }: { r: RpcEndpoint; i: number; n: number; onMove: (i: number, d: -1 | 1) => void; onToggle: (i: number, on: boolean) => void }) {
  const { t } = useI18n();
  return (
    <div className="rpc">
      <span className="rpc__n num">{i + 1}</span>
      <div className="rpc__url">
        {r.url}
        <small>
          {r.provider} · {r.official ? t('set.rpc.official') : t('set.rpc.custom')}
        </small>
      </div>
      {r.lastError ? (
        <span className="badge badge--warn">{t('set.rpc.error', { code: r.lastError })}</span>
      ) : r.latencyMs !== null && r.enabled ? (
        <span className="badge badge--ok num">{t('set.rpc.latency', { ms: r.latencyMs })}</span>
      ) : (
        <span className="badge">{t('common.off')}</span>
      )}
      <div className="row" style={{ gap: 2 }}>
        <button className="btn btn--ghost btn--icon" disabled={i === 0} onClick={() => onMove(i, -1)} aria-label={t('set.rpc.up')}>
          <Icon name="arrowUp" size={16} />
        </button>
        <button className="btn btn--ghost btn--icon" disabled={i === n - 1} onClick={() => onMove(i, 1)} aria-label={t('set.rpc.down')}>
          <Icon name="arrowDown" size={16} />
        </button>
      </div>
      <Switch checked={r.enabled} onChange={(on) => onToggle(i, on)} />
    </div>
  );
}

/** Settings → Nickname (CLIENT §4.2): change (the old name is released) or clear; one owner transaction each. */
function NicknamePanel() {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState<'set' | 'clear' | null>(null);
  const status = useNameStatus(value);
  const current = state.setup.nickname;
  const connected = state.setup.wallet === 'connected';
  const run = async (what: 'set' | 'clear', f: () => Promise<void>) => {
    setBusy(what);
    try {
      await f();
      setValue('');
    } catch {
      // the port shows the error
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="panel" id="s-nickname">
      <div className="panel__head">
        <div>
          <h2>{t('set.name')}</h2>
          <p className="muted" style={{ marginTop: 4 }}>
            {t('set.name.text')}
          </p>
        </div>
        <span className={`badge ${current ? 'badge--ok' : ''}`} data-testid="settings-nickname">
          {current ? `@${current}` : t('set.name.none')}
        </span>
      </div>
      <div className="panel__body stack">
        {!state.network.names ? (
          <p className="field__hint">{t('wiz.name.none')}</p>
        ) : state.setup.wallet === 'locked' ? (
          <p className="field__hint">
            {t('set.name.locked')} <a href="#/setup/1">{t('welcome.unlock')}</a>
          </p>
        ) : (
          <>
            <NicknameField value={value} onChange={setValue} status={status} label={current ? t('set.name.new') : t('name.label')} />
            <div className="row">
              <button className="btn btn--primary btn--sm" disabled={!connected || busy !== null || !nameSendable(status)} onClick={() => void run('set', () => port.commands.setNickname(value))} data-testid="settings-name-save">
                {busy === 'set' && <span className="spinner" />}
                {current ? t('set.name.change') : t('set.name.register')}
              </button>
              {current && (
                <button
                  className="btn btn--ghost btn--sm"
                  disabled={!connected || busy !== null}
                  onClick={() => {
                    if (confirm(t('set.name.clear.confirm', { name: current }))) void run('clear', () => port.commands.clearNickname());
                  }}
                  data-testid="settings-name-clear"
                >
                  {busy === 'clear' && <span className="spinner" />}
                  {t('set.name.clear')}
                </button>
              )}
              <span className="field__hint">{t('set.name.fee')}</span>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
