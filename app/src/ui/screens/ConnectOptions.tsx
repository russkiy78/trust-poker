// SPDX-License-Identifier: MIT OR Apache-2.0
// Step 1 of the connection wizard (docs/CLIENT.md §3.1, §4.1): connect a browser wallet, or unlock /
// create / import / restore the built-in wallet.
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon, type IconName } from '../kit/Icon';
import { shortAddr } from '../kit/kit';

type Mode = null | 'builtin' | 'import' | 'restore';

function Opt({ icon, title, text, onClick, primary, disabled, testId }: { icon: IconName; title: string; text: string; onClick: () => void; primary?: boolean; disabled?: boolean; testId?: string }) {
  return (
    <button className={`auth__opt${primary ? ' auth__opt--primary' : ''}`} onClick={onClick} disabled={disabled} data-testid={testId}>
      <span className="auth__icon">
        <Icon name={icon} size={22} />
      </span>
      <span>
        <b>{title}</b>
        <span className="auth__desc">{text}</span>
      </span>
      <Icon name="chevronRight" size={18} />
    </button>
  );
}

/** The wallet choices; `onDone` runs after a wallet is connected or unlocked. */
export function ConnectOptions({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const cmd = port.commands;
  const [mode, setMode] = useState<Mode>(null);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [key, setKey] = useState('');
  const [backup, setBackup] = useState('');
  const [busy, setBusy] = useState(false);
  const keyOk = /^(0x)?[0-9a-fA-F]{64}$/.test(key.trim());
  const pwOk = pw.length >= 8 && pw === pw2;
  const setup = state.setup;

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
      onDone();
    } catch {
      // the port shows the error (or the "declined" note)
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      {setup.wallet === 'locked' && setup.lockedAddress && (
        <form
          className="auth__form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => cmd.unlockBuiltInWallet(pw));
          }}
        >
          <b className="row" style={{ gap: 8 }}>
            <Icon name="lock" size={16} />
            {t('welcome.unlock.title', { address: shortAddr(setup.lockedAddress) })}
          </b>
          <label className="field">
            <span className="field__label">{t('welcome.password')}</span>
            <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="unlock-password" />
          </label>
          <div className="row">
            <button className="btn btn--primary" disabled={busy || pw.length < 8} data-testid="unlock-submit">
              {busy && <span className="spinner" />}
              {t('welcome.unlock')}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                if (confirm(t('welcome.forget.confirm'))) void cmd.forgetBuiltInWallet();
              }}
            >
              {t('welcome.forget')}
            </button>
          </div>
        </form>
      )}
      {setup.browserWallets.length > 0 ? (
        setup.browserWallets.map((w, i) => (
          <Opt
            key={w.id}
            primary={i === 0 && setup.wallet === 'none'}
            icon="wallet"
            title={setup.browserWallets.length > 1 ? t('welcome.browser.named', { name: w.name }) : t('welcome.browser.title')}
            text={t('welcome.browser.text')}
            disabled={busy}
            testId={i === 0 ? 'connect-browser' : undefined}
            onClick={() => void run(() => cmd.connectBrowserWallet(w.id))}
          />
        ))
      ) : (
        <Opt icon="wallet" title={t('welcome.browser.title')} text={t('welcome.browser.none')} disabled onClick={() => {}} />
      )}
      <Opt icon="plus" title={t('welcome.builtin.title')} text={t('welcome.builtin.text')} onClick={() => setMode(mode === 'builtin' ? null : 'builtin')} testId="opt-builtin" />
      {mode === 'builtin' && (
        <form
          className="auth__form"
          onSubmit={(e) => {
            e.preventDefault();
            if (pwOk) void run(() => cmd.createBuiltInWallet(pw));
          }}
        >
          <p className="field__hint">{t('wiz.connect.builtinNote')}</p>
          <label className="field">
            <span className="field__label">{t('welcome.password')}</span>
            <input className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="create-password" />
          </label>
          <label className="field">
            <span className="field__label">{t('welcome.password.repeat')}</span>
            <input className="input" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} data-testid="create-password2" />
            <span className="field__hint">{t('welcome.password.hint')}</span>
          </label>
          <button className="btn btn--primary" disabled={!pwOk || busy} data-testid="create-submit">
            {busy && <span className="spinner" />}
            {t('welcome.create')}
          </button>
        </form>
      )}
      <Opt icon="key" title={t('welcome.import.title')} text={t('welcome.import.text')} onClick={() => setMode(mode === 'import' ? null : 'import')} testId="opt-import" />
      {mode === 'import' && (
        <form
          className="auth__form"
          onSubmit={(e) => {
            e.preventDefault();
            if (keyOk && pw.length >= 8) void run(() => cmd.importKey(key.trim(), pw));
          }}
        >
          <label className="field">
            <span className="field__label">{t('welcome.key')}</span>
            <input className="input mono" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} data-testid="import-key" />
            <span className="field__hint">{t('welcome.key.hint')}</span>
          </label>
          <label className="field">
            <span className="field__label">{t('welcome.password')}</span>
            <input className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="import-password" />
          </label>
          <div className="row">
            <button className="btn btn--primary" disabled={!keyOk || pw.length < 8 || busy} data-testid="import-submit">
              {busy && <span className="spinner" />}
              {t('welcome.importBtn')}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setMode('restore')}>
              {t('welcome.restore')}
            </button>
          </div>
        </form>
      )}
      {mode === 'restore' && (
        <form
          className="auth__form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => cmd.restoreBackup(backup, pw));
          }}
        >
          <label className="field">
            <span className="field__label">{t('welcome.restore.file')}</span>
            <input
              className="input"
              type="file"
              accept="application/json,.json"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void f.text().then(setBackup);
              }}
            />
          </label>
          <label className="field">
            <span className="field__label">{t('welcome.password')}</span>
            <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          </label>
          <button className="btn btn--primary" disabled={!backup || pw.length < 8 || busy}>
            {t('welcome.restore')}
          </button>
        </form>
      )}
    </div>
  );
}
