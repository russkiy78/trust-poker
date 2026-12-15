// SPDX-License-Identifier: MIT OR Apache-2.0
// Test UI shell (TEST_UI.md §4): header with identity switcher and chain status,
// hash routes `#/` (lobby) and `#/table/<id>?invite=<key>` (table).
import { useEffect, useState } from 'react';
import { PLAYER_COUNT, identityFor } from '@trust-poker/core';
import { HandState, enumName } from '@trust-poker/core';
import { MOCK_STATES } from '@trust-poker/core';
import { EnvProvider, useEnv } from './env';
import { shortAddr } from './format';
import { Lobby } from './Lobby';
import { TablePage } from './TablePage';

type Route = { page: 'lobby' } | { page: 'table'; tableId: bigint; invite: string | null };

function parseHash(hash: string): Route {
  const m = /^#\/table\/(\d+)(?:\?(.*))?$/.exec(hash);
  if (!m) return { page: 'lobby' };
  const params = new URLSearchParams(m[2] ?? '');
  return { page: 'table', tableId: BigInt(m[1]!), invite: params.get('invite') };
}

function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

function Header() {
  const env = useEnv();
  const d = env.deployment;
  const status =
    d === null
      ? 'loading deployment…'
      : d.kind === 'deployed'
        ? `core ${shortAddr(d.file.core)}`
        : d.kind === 'no-contracts'
          ? `no contracts: ${d.file.message ?? 'deploy script missing'}`
          : d.reason;
  return (
    <header className="app-header">
      <a href="#/" className="brand">
        Trust Poker · test UI
      </a>
      <label>
        Identity{' '}
        <select value={env.identity.index} onChange={(e) => env.setIdentityIndex(Number(e.target.value))}>
          {Array.from({ length: PLAYER_COUNT }, (_, i) => i + 1).map((i) => (
            <option key={i} value={i}>
              Player {i} ({shortAddr(identityFor(i).owner.address)})
            </option>
          ))}
        </select>
      </label>
      <span className={env.rpcOk ? 'ok' : env.rpcOk === false ? 'bad' : ''}>
        chain {env.chainId} · {env.rpcUrl} · {env.rpcOk === null ? 'checking' : env.rpcOk ? 'up' : 'down'}
      </span>
      <span className={d?.kind === 'deployed' ? 'ok' : 'warn'}>{status}</span>
      {env.mock && (
        <label className="warn">
          MOCK data, hand state{' '}
          <select value={env.mockState} onChange={(e) => env.setMockState(Number(e.target.value) as HandState)}>
            {MOCK_STATES.map((s) => (
              <option key={s} value={s}>
                {enumName(HandState, s)}
              </option>
            ))}
          </select>
        </label>
      )}
      <button onClick={env.reloadDeployment}>Reload deployment</button>
    </header>
  );
}

function Routes() {
  const route = useRoute();
  return route.page === 'table' ? <TablePage tableId={route.tableId} invite={route.invite} /> : <Lobby />;
}

export function App() {
  return (
    <EnvProvider>
      <Header />
      <main>
        <Routes />
      </main>
    </EnvProvider>
  );
}
