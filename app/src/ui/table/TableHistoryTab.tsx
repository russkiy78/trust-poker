// SPDX-License-Identifier: MIT OR Apache-2.0
// The table's History tab (CLIENT.md §4): every finished hand at this table, newest
// first, and the details of one hand, in the side panel next to the hand log. Earlier hands load
// page by page; hands that end while the tab is open are added.
import { useEffect, useState } from 'react';
import type { HandRecord } from '../../model/events';
import type { TableSnapshot } from '../../model/snapshot';
import { HandState } from '../../model/types';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { HandDetail, HandItem } from '../history/HandHistory';
import { Icon } from '../kit/Icon';

/** The viewer's seat in a past hand: the seat whose owner at hand start is the viewer (-1: none or unknown). */
export function viewerSeat(r: HandRecord, owner: string | null | undefined): number {
  if (!owner || !r.owners) return -1;
  const o = owner.toLowerCase();
  const hit = Object.entries(r.owners).find(([seat, a]) => a.toLowerCase() === o && r.roster.includes(Number(seat)));
  return hit ? Number(hit[0]) : -1;
}

export function TableHistoryTab({ s }: { s: TableSnapshot }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const load = port.commands.loadTableHistory;
  const h = state.tableHistory?.tableId === s.tableId ? state.tableHistory : null;
  const [sel, setSel] = useState<bigint | null>(null);
  // Read on open, and again whenever a hand ends (the table returns to Idle).
  const ended = s.hand.state === HandState.Idle ? `${s.hand.handId}` : `${s.hand.handId - 1n}`;
  useEffect(() => {
    void load(s.tableId);
  }, [load, s.tableId, ended]);
  const owner = state.account.wallet?.owner;
  const rec = sel !== null ? h?.records.find((r) => r.handId === sel) : undefined;

  if (rec)
    return (
      <div className="thist" data-testid="table-history">
        <button className="btn btn--ghost btn--sm thist__back" onClick={() => setSel(null)} data-testid="table-history-back">
          <Icon name="chevronLeft" size={15} />
          {t('table.history.back')}
        </button>
        <HandDetail rec={rec} mySeat={viewerSeat(rec, owner)} compact />
      </div>
    );
  return (
    <div className="thist" data-testid="table-history">
      {h?.error && (
        <p className="field__hint" role="alert">
          {t('table.history.error', { message: h.error })}
        </p>
      )}
      {h && h.records.length > 0 && (
        <div className="hlist" role="listbox">
          {h.records.map((r) => (
            <HandItem key={String(r.handId)} r={r} mySeat={viewerSeat(r, owner)} selected={false} onSelect={() => setSel(r.handId)} />
          ))}
        </div>
      )}
      {(!h || h.loading) && (
        <p className="muted row">
          <span className="spinner" style={{ width: 12, height: 12, borderWidth: 1.6 }} />
          {t('table.history.loading')}
        </p>
      )}
      {h && !h.loading && h.records.length === 0 && h.complete && <p className="muted">{t('table.history.empty')}</p>}
      {h && !h.complete && !h.loading && (
        <button className="btn btn--sm btn--block" onClick={() => void load(s.tableId, { older: true })} data-testid="table-history-older">
          {t('table.history.older')}
        </button>
      )}
      {h && h.complete && h.records.length > 0 && <p className="muted thist__end">{t('table.history.all')}</p>}
    </div>
  );
}
