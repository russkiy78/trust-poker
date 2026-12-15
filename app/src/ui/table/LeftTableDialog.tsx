// SPDX-License-Identifier: MIT OR Apache-2.0
// A table window after the player left the table (CLIENT §4): once nothing in this
// window is needed any more (`canCloseWindow`: no transaction, proof or prompt in progress, other
// tables taken over by other windows) it counts down and closes itself. "Keep open" stays.
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { Dialog } from '../kit/kit';
import { closeTableWindow } from '../tableWindow';

export const CLOSE_AFTER_S = 5;
const RECHECK_MS = 2000;

/** `inHand`: the player left during a hand that is still running (it finishes in the background). */
export function LeftTableDialog({ inHand = false, onStay }: { inHand?: boolean; onStay: () => void }) {
  const { t } = useI18n();
  const { port } = useApp();
  // checking → closing (counting down) → closed; or checking → waiting (re-checked) → closing; or
  // manual when the browser kept the window open.
  const [phase, setPhase] = useState<'checking' | 'waiting' | 'closing' | 'manual'>('checking');
  const [n, setN] = useState(CLOSE_AFTER_S);
  useEffect(() => {
    if (phase !== 'checking' && phase !== 'waiting') return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const ok = await port.commands.canCloseWindow().catch(() => false);
      if (stop) return;
      if (ok) setPhase('closing');
      else {
        setPhase('waiting');
        timer = setTimeout(() => void check(), RECHECK_MS);
      }
    };
    void check();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [phase, port]);
  useEffect(() => {
    if (phase !== 'closing') return;
    if (n <= 0) {
      void closeTableWindow().then((closed) => !closed && setPhase('manual'));
      return;
    }
    const id = setTimeout(() => setN((x) => x - 1), 1000);
    return () => clearTimeout(id);
  }, [phase, n]);

  return (
    <Dialog
      title={t('window.left.title')}
      size="narrow"
      onClose={onStay}
      footer={
        phase === 'manual' ? (
          <button className="btn btn--primary" onClick={onStay}>
            {t('common.close')}
          </button>
        ) : (
          <>
            <button className="btn btn--ghost" onClick={onStay} data-testid="window-stay">
              {t('window.stay')}
            </button>
            {phase === 'closing' && (
              <button className="btn btn--primary" onClick={() => setN(0)} data-testid="window-close-now">
                {t('window.closeNow')}
              </button>
            )}
          </>
        )
      }
    >
      <div className="stack" data-testid="left-table" data-phase={phase}>
        <div className="callout callout--info">
          <Icon name="check" />
          <span>{t(inHand ? 'window.left.inHand' : 'window.left.text')}</span>
        </div>
        <p className="dim row">
          {phase !== 'manual' && <span className="spinner" style={{ width: 12, height: 12, borderWidth: 1.6 }} />}
          {phase === 'waiting' ? t('window.finishing') : phase === 'manual' ? t('window.closeYourself') : t('window.closingIn', { n })}
        </p>
      </div>
    </Dialog>
  );
}
