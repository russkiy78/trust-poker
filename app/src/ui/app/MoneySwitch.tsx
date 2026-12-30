// SPDX-License-Identifier: MIT OR Apache-2.0
// Test money or real money (CLIENT §1.1): the switch, shown where the network is shown, and the
// dialog before real money. Switching loads the app again on the other network.
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import { Icon } from '../kit/Icon';
import { Dialog, Seg } from '../kit/kit';
import { useApp } from './store';

/**
 * Asks before the other money opens, at the route `hash` ('' the first screen); if this window is
 * needed where it is (Commands.switchMoney), says so instead. `title`: why it opens (an invite).
 */
export function SwitchMoneyDialog({ real, hash = '', title, onClose }: { real: boolean; hash?: string; title?: ReactNode; onClose: () => void }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [phase, setPhase] = useState<'ask' | 'switching' | 'needed'>('ask');
  const go = async () => {
    setPhase('switching');
    if (!(await port.commands.switchMoney(real, hash).catch(() => false))) setPhase('needed');
  };
  // In the page's body: the top bar's blur would otherwise hold a fixed box inside the bar.
  return createPortal(
    <Dialog
      title={phase === 'needed' ? t('mode.needed.title') : (title ?? t(real ? 'mode.toCash.title' : 'mode.toTest.title'))}
      size="narrow"
      onClose={onClose}
      footer={
        phase === 'needed' ? (
          <button className="btn btn--primary" onClick={onClose} data-testid="money-needed-close">
            {t('common.close')}
          </button>
        ) : (
          <>
            <button className="btn btn--ghost" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button className="btn btn--primary" disabled={phase === 'switching'} onClick={() => void go()} data-testid="money-confirm">
              {phase === 'switching' && <span className="spinner" />}
              {t(real ? 'mode.toCash.confirm' : 'mode.toTest.confirm')}
            </button>
          </>
        )
      }
    >
      {phase === 'needed' ? (
        <div className="callout" role="alert" data-testid="money-needed">
          <Icon name="alert" />
          <span>{t('mode.needed.text')}</span>
        </div>
      ) : (
        <div className="stack" data-testid={real ? 'money-to-real' : 'money-to-test'}>
          <p>{t(real ? 'mode.toCash.text' : 'mode.toTest.text', { name: state.network.other ?? '' })}</p>
          <p className="dim">{t('mode.separate')}</p>
        </div>
      )}
    </Dialog>,
    document.body,
  );
}

/** The switch itself; nothing in an app with one network. */
export function MoneySwitch({ className }: { className?: string }) {
  const { t } = useI18n();
  const { state } = useApp();
  const [asking, setAsking] = useState(false);
  const net = state.network;
  if (net.other === null) return null;
  const label = (full: string, short: string) => (
    <>
      <span className="money-switch__full">{full}</span>
      <span className="money-switch__short">{short}</span>
    </>
  );
  return (
    <div className={`money-switch${net.real ? ' money-switch--real' : ''}${className ? ` ${className}` : ''}`} data-testid="money-switch">
      <Seg
        value={net.real ? 'real' : 'test'}
        label={t('mode.title')}
        options={[
          { value: 'test', label: label(t('mode.test'), t('mode.test.short')) },
          { value: 'real', label: label(t('mode.cash'), t('mode.cash.short')) },
        ]}
        onChange={(v) => (v === 'real') !== net.real && setAsking(true)}
      />
      {asking && <SwitchMoneyDialog real={!net.real} onClose={() => setAsking(false)} />}
    </div>
  );
}

/** "Real money", wherever the switch is not on the screen (a table); nothing for test money. */
export function RealMoneyBadge() {
  const { t } = useI18n();
  const { state } = useApp();
  if (!state.network.real) return null;
  return (
    <span className="badge badge--gold badge--real" title={t('mode.cash')} data-testid="real-money-badge">
      <Icon name="coins" size={14} />
      <span className="badge--real__text">{t('mode.cash')}</span>
    </span>
  );
}
