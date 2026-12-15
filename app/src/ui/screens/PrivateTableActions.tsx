// SPDX-License-Identifier: MIT OR Apache-2.0
// CLIENT §3 "Closing a private table": the host's "Close table" (every invite link stops working)
// and an invited player's "Remove from list" (this device only), in the lobby's table preview and
// in the table's Table tab. An account seated at the table is asked to leave first.
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';

export function PrivateTableActions({ tableId, isHost, seated }: { tableId: bigint; isHost: boolean; seated: boolean }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const [busy, setBusy] = useState(false);
  if (state.hiddenTables.includes(tableId)) {
    return (
      <p className="field__hint" data-testid="private-hidden">
        {t(isHost ? 'privateTable.closed' : 'privateTable.hidden')}
      </p>
    );
  }
  if (!isHost && !state.invites.includes(tableId)) return null;
  const run = async () => {
    if (!confirm(t(isHost ? 'privateTable.close.confirm' : 'privateTable.hide.confirm'))) return;
    setBusy(true);
    try {
      await (isHost ? port.commands.closePrivateTable(tableId) : port.commands.hidePrivateTable(tableId));
    } catch {
      // the port shows the error
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack" style={{ gap: 6 }}>
      <button
        className={`btn btn--sm${isHost ? ' btn--danger' : ' btn--ghost'}`}
        disabled={busy || seated}
        onClick={() => void run()}
        data-testid={isHost ? 'private-close' : 'private-hide'}
      >
        {busy ? <span className="spinner" /> : <Icon name={isHost ? 'lock' : 'x'} size={15} />}
        {t(isHost ? 'privateTable.close' : 'privateTable.hide')}
      </button>
      <p className="field__hint">{t(seated ? 'privateTable.leaveFirst' : isHost ? 'privateTable.close.hint' : 'privateTable.hide.hint')}</p>
    </div>
  );
}
