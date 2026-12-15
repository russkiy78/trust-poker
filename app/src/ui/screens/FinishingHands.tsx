// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby section "Finishing hands" (CLIENT §4): tables the player left during a hand
// that the app still finishes in the background (model/finishing.ts), with the hand's state, what
// the seat is doing and the time to the current deadline; "Open" shows the table. A row whose hand
// ended with a penalty for the seat stays until dismissed. Hidden while the list is empty.
import { clock } from '../../port/clock';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { openTable, tableHash } from '../tableWindow';
import { stateLabel } from './handStateLabel';

export function FinishingHands() {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const rows = state.finishing;
  if (rows.length === 0) return null;
  const desktop = state.shell === 'desktop';
  const now = Math.floor(clock.now());
  return (
    <section data-testid="finishing">
      <h2 className="row" style={{ gap: 8 }}>
        <Icon name="clock" size={18} />
        {t('lobby.finishing.title')}
        <span className="badge">{rows.length}</span>
      </h2>
      <p className="muted" style={{ marginTop: 4 }}>
        {t('lobby.finishing.text')}
      </p>
      <div className="panel" style={{ marginTop: 10 }}>
        <table className="tlist">
          <tbody>
            {rows.map((r) => {
              const st = stateLabel(t, { handState: r.state, street: r.street });
              const left = Number(r.deadline) - now;
              return (
                <tr key={String(r.tableId)} data-testid={`finishing-${r.tableId}`}>
                  <td>
                    <b>
                      #{String(r.tableId)} · {r.maxSeats === 2 ? t('lobby.filter.hu') : `${r.maxSeats}-max`}
                    </b>
                  </td>
                  <td>
                    {r.done ? (
                      <span className="badge badge--warn">{t('lobby.finishing.penalty', { amount: fmt.chips(r.penalty) })}</span>
                    ) : (
                      <span className="badge badge--ok">
                        <span className="dot" />
                        {st.text}
                      </span>
                    )}
                  </td>
                  <td className="muted">
                    {!r.done && (r.owes ? t('lobby.finishing.owes') : t('lobby.finishing.waiting'))}
                    {!r.done && left > 0 && ` · ${t('lobby.finishing.deadline', { n: left })}`}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {r.done ? (
                      <button className="btn btn--sm btn--ghost" onClick={() => port.commands.dismissFinishing(r.tableId)} data-testid={`finishing-dismiss-${r.tableId}`}>
                        {t('lobby.finishing.dismiss')}
                      </button>
                    ) : (
                      <a
                        className="btn btn--sm"
                        href={tableHash(r.tableId)}
                        onClick={(e) => {
                          e.preventDefault();
                          openTable(r.tableId, { desktop });
                        }}
                        data-testid={`finishing-open-${r.tableId}`}
                      >
                        {t('lobby.open')}
                      </a>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
