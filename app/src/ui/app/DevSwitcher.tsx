// SPDX-License-Identifier: MIT OR Apache-2.0
// Developer-only scenario switcher (milestone A1): steps through the scripted mock frames.
// Shown in `vite dev` or with `?dev` in the URL; never in screenshot mode.
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Icon } from '../kit/Icon';
import { navigate, type Route } from './router';
import { useApp } from './store';

const SCREENS: [string, string][] = [
  ['Welcome', '#/welcome'],
  ['Setup wizard', '#/setup/overview'],
  ['Lobby', '#/lobby'],
  ['Create table', '#/lobby/create'],
  ['Settings', '#/settings'],
  ['Help', '#/help'],
];

export function DevSwitcher({ route }: { route: Route }) {
  const { t } = useI18n();
  const { port } = useApp();
  const [open, setOpen] = useState(true);
  const dev = port.dev;
  if (!dev) return null;
  const cur = route.name === 'table' ? route : null;
  const sc = cur ? dev.scenarios.find((s) => s.tableId === cur.tableId) : undefined;
  const go = (tableId: bigint, frame: number) => navigate({ name: 'table', tableId, frame });

  return (
    <div className={`dev${open ? '' : ' dev--closed'}`} aria-label={t('dev.title')}>
      <button className="dev__head" onClick={() => setOpen(!open)}>
        <Icon name="sliders" size={15} />
        {t('dev.title')}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />
      </button>
      {open && (
        <div className="dev__body">
          <div className="dev__screens">
            {SCREENS.map(([label, h]) => (
              <a key={h} href={h}>
                {label}
              </a>
            ))}
          </div>
          <select
            className="select"
            value={sc?.id ?? ''}
            onChange={(e) => {
              const s = dev.scenarios.find((x) => x.id === e.target.value);
              if (s) go(s.tableId, 0);
            }}
          >
            <option value="" disabled>
              Table scenario…
            </option>
            {dev.scenarios.map((s) => (
              <option key={s.id} value={s.id}>
                #{String(s.tableId)} · {s.title}
              </option>
            ))}
          </select>
          {sc && cur && (
            <>
              <ol className="dev__frames">
                {sc.frames.map((f, i) => (
                  <li key={f.id}>
                    <button className={i === cur.frame ? 'on' : ''} onClick={() => go(sc.tableId, i)}>
                      <span className="num">{i + 1}.</span> {f.title}
                    </button>
                  </li>
                ))}
              </ol>
              <div className="row">
                <button className="btn btn--sm" disabled={cur.frame === 0} onClick={() => go(sc.tableId, cur.frame - 1)}>
                  <Icon name="chevronLeft" size={14} />
                  {t('dev.prev')}
                </button>
                <button className="btn btn--sm" disabled={cur.frame >= sc.frames.length - 1} onClick={() => go(sc.tableId, cur.frame + 1)}>
                  {t('dev.next')}
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
