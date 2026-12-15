// SPDX-License-Identifier: MIT OR Apache-2.0
// Saving an encrypted backup file (docs/CLIENT.md §3.1): a native "Save as" dialog in the desktop
// app, the browser's download on the web. `onSaved` (recording the backup) runs only once the
// file was saved, never when the player cancelled or saving failed.
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { saveThenRecord } from '../../wallet/backup';
import { saveJsonFile } from '../../wallet/desktop';
import { Icon } from './Icon';

export function SaveFileButton({ fileName, text, label, testId, onSaved }: { fileName: string; text: string; label: string; testId: string; onSaved: () => Promise<void> }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn btn--primary"
        disabled={busy}
        data-testid={testId}
        onClick={() => {
          setBusy(true);
          setError(null);
          void saveThenRecord(() => saveJsonFile(fileName, text), onSaved)
            .then((ok) => ok && setSaved(true))
            .catch((e: unknown) => setError((e as Error)?.message?.split('\n')[0] || String(e)))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? <span className="spinner" /> : <Icon name="download" size={16} />}
        {label}
      </button>
      {saved && !error && (
        <span className="field__hint row" data-testid={`${testId}-saved`}>
          <Icon name="check" size={14} />
          {t('wiz.backup.saved')}
        </span>
      )}
      {error && (
        <span className="field__error" role="alert" data-testid={`${testId}-error`}>
          {t('wiz.backup.saveFailed', { message: error })}
        </span>
      )}
    </>
  );
}
