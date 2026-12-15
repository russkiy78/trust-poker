// SPDX-License-Identifier: MIT OR Apache-2.0
// Hash routes, so `app/dist/` works from any static host and sub-path (CLIENT.md §1).
import { useEffect, useState } from 'react';
import { SETUP_STEP_COUNT } from '../../model/setup';

export type Route =
  | { name: 'welcome' }
  | SetupRoute
  | { name: 'lobby'; create: boolean }
  | { name: 'table'; tableId: bigint; frame: number; /** `?seat=n`: open the join dialog for seat n (lobby, wizard return). */ seat?: number }
  | { name: 'join'; tableId: bigint; key: string }
  | { name: 'settings'; section: string }
  | { name: 'help'; /** `#/help/article`: the article on how the protocol works. */ article: boolean }
  | { name: 'home' };

/**
 * The connection wizard (CLIENT §4.1): `#/setup` resumes at the first unfinished step,
 * `#/setup/overview`, `#/setup/<1–SETUP_STEP_COUNT>`, `#/setup/ready`; `?check` = opened from Settings,
 * `?ret=<hash>` = where "You're ready" leads (e.g. the table the player wanted to join).
 */
export type SetupView = 'overview' | 'ready' | number | null;
export interface SetupRoute {
  name: 'setup';
  step: SetupView;
  check: boolean;
  ret: string | null;
}

export function setupHref(step: SetupView, opts: { check?: boolean; ret?: string | null } = {}): string {
  const q = new URLSearchParams();
  if (opts.check) q.set('check', '1');
  if (opts.ret) q.set('ret', opts.ret);
  const qs = q.toString();
  return `#/setup${step === null ? '' : `/${step}`}${qs ? `?${qs}` : ''}`;
}

export function parseRoute(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  const q = new URLSearchParams(query);
  switch (parts[0]) {
    case 'welcome':
      return { name: 'welcome' };
    case 'setup': {
      const v = parts[1] ?? '';
      // Every numbered step of the wizard (1..SETUP_STEP_COUNT), the overview or "You're ready".
      const step: SetupView = v === 'overview' || v === 'ready' ? v : /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= SETUP_STEP_COUNT ? Number(v) : null;
      const ret = q.get('ret');
      // Only in-app hash routes are accepted as return targets.
      return { name: 'setup', step, check: q.has('check'), ret: ret && /^#\/[\w/?=&%.-]*$/.test(ret) ? ret : null };
    }
    case 'lobby':
      return { name: 'lobby', create: parts[1] === 'create' };
    case 'table': {
      const id = /^\d+$/.test(parts[1] ?? '') ? BigInt(parts[1]!) : null;
      if (id === null) return { name: 'lobby', create: false };
      const seat = /^\d$/.test(q.get('seat') ?? '') ? Number(q.get('seat')) : undefined;
      return { name: 'table', tableId: id, frame: Number(parts[2] ?? 0) || 0, ...(seat !== undefined ? { seat } : {}) };
    }
    case 'join': {
      // #/join/<tableId>/<inviteKey> (CLIENT §4 decisions).
      const id = /^\d+$/.test(parts[1] ?? '') ? BigInt(parts[1]!) : null;
      const raw = parts[2] ?? '';
      const key = /^0x[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : '';
      return id === null ? { name: 'lobby', create: false } : { name: 'join', tableId: id, key };
    }
    case 'settings':
      return { name: 'settings', section: parts[1] ?? 'network' };
    case 'help':
      return { name: 'help', article: parts[1] === 'article' };
    default:
      return { name: 'home' };
  }
}

export function href(r: Route): string {
  switch (r.name) {
    case 'lobby':
      return r.create ? '#/lobby/create' : '#/lobby';
    case 'table':
      return `${r.frame ? `#/table/${r.tableId}/${r.frame}` : `#/table/${r.tableId}`}${r.seat !== undefined ? `?seat=${r.seat}` : ''}`;
    case 'join':
      return `#/join/${r.tableId}/${r.key}`;
    case 'settings':
      return `#/settings/${r.section}`;
    case 'help':
      return r.article ? '#/help/article' : '#/help';
    case 'home':
      return '#/';
    case 'setup':
      return setupHref(r.step, { check: r.check, ret: r.ret });
    default:
      return `#/${r.name}`;
  }
}

export function navigate(r: Route | string): void {
  const h = typeof r === 'string' ? r : href(r);
  if (location.hash !== h) location.hash = h;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(typeof location !== 'undefined' ? location.hash : ''));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
