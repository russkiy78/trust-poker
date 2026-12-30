// SPDX-License-Identifier: MIT OR Apache-2.0
// Account menu on the header's avatar / nickname: wallet, nickname,
// revoke the session on chain, disconnect this device, forget the built-in wallet.
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import { grantUsable } from '../../model/setup';
import { clock } from '../../port/clock';
import { Icon } from '../kit/Icon';
import { Dialog, Identicon, useDismiss } from '../kit/kit';
import { PlayerName } from '../names';
import { MoneySwitch } from './MoneySwitch';
import { NetworkBadge } from './NetworkBadge';
import { useApp } from './store';

/** "Disconnect" / "Forget wallet" confirmation, with a warning while a seat is in a hand. */
export function SignOutDialog({ forgetWallet, onClose }: { forgetWallet: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      title={forgetWallet ? t('account.forget.title') : t('account.disconnect.title')}
      size="narrow"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn btn--danger"
            disabled={busy}
            data-testid="signout-confirm"
            onClick={() => {
              setBusy(true);
              void port.commands.signOut({ forgetWallet }).finally(() => {
                setBusy(false);
                onClose();
                location.hash = '#/welcome';
              });
            }}
          >
            {busy && <span className="spinner" />}
            {forgetWallet ? t('account.forget') : t('account.disconnect')}
          </button>
        </>
      }
    >
      <div className="stack">
        {state.stayOnline && (
          <div className="callout" role="alert" data-testid="signout-in-hand">
            <Icon name="alert" />
            <span>{t('account.disconnect.inHand')}</span>
          </div>
        )}
        <p className="dim">{t('account.disconnect.text')}</p>
        {forgetWallet && (
          <div className="callout" role="alert">
            <Icon name="alert" />
            <span>{t('account.forget.text')}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function AccountMenu() {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<null | 'disconnect' | 'forget'>(null);
  const [revoking, setRevoking] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, ref, () => setOpen(false));
  const a = state.account;
  if (!a.wallet) return null;
  const g = state.setup.grant;
  const canRevoke = !!g && grantUsable(g, clock.now());
  return (
    <div className="account-menu" ref={ref}>
      <button className="account" title={a.wallet.owner} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="top-account">
        <Identicon address={a.wallet.owner} size={24} />
        <PlayerName address={a.wallet.owner} />
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="account-menu__list" role="menu" data-testid="account-menu">
          <a role="menuitem" href="#/settings/wallet" onClick={() => setOpen(false)}>
            <Icon name="coins" size={15} />
            {t('account.wallet')}
          </a>
          <a role="menuitem" href="#/settings/nickname" onClick={() => setOpen(false)}>
            <Icon name="users" size={15} />
            {t('set.name')}
          </a>
          <button
            role="menuitem"
            disabled={!canRevoke || revoking}
            onClick={() => {
              if (!g || !confirm(t('account.revoke.confirm'))) return;
              setRevoking(true);
              void port.commands.revokeGrant(g.grantId).finally(() => {
                setRevoking(false);
                setOpen(false);
              });
            }}
            data-testid="account-revoke"
          >
            {revoking ? <span className="spinner" /> : <Icon name="shield" size={15} />}
            {t('account.revoke')}
          </button>
          <div className="account-menu__sep" />
          <button role="menuitem" onClick={() => (setDialog('disconnect'), setOpen(false))} data-testid="account-disconnect">
            <Icon name="logout" size={15} />
            {t('account.disconnect')}
          </button>
          {a.wallet.kind === 'builtin' && (
            <button role="menuitem" className="danger" onClick={() => (setDialog('forget'), setOpen(false))} data-testid="account-forget">
              <Icon name="trash" size={15} />
              {t('account.forget')}
            </button>
          )}
          {/* A phone's top bar has no room for the switch, the network and the version (CLIENT.md §6). */}
          <div className="account-menu__net">
            {state.network.other !== null && <span className="field__hint">{t('mode.title')}</span>}
            <MoneySwitch />
            <NetworkBadge />
          </div>
        </div>
      )}
      {/* In the page's body: the top bar's blur would otherwise hold a fixed box inside the bar. */}
      {dialog && createPortal(<SignOutDialog forgetWallet={dialog === 'forget'} onClose={() => setDialog(null)} />, document.body)}
    </div>
  );
}
