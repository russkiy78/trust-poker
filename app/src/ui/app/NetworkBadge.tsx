// SPDX-License-Identifier: MIT OR Apache-2.0
// The network's name and the app's version (top bar; on a phone, the account menu).
import { useApp } from './store';

export function NetworkBadge() {
  const { state } = useApp();
  return (
    <span className={`badge ${state.network.real ? 'badge--gold' : 'badge--ok'} net`} title={`${state.network.name} · chain ${state.network.chainId}`}>
      <span className="dot dot--pulse" />
      <span className="net__name">{state.network.name}</span>
      {state.network.version !== '' && (
        <span data-testid="app-version">
          <span className="net__name">· </span>v{state.network.version}
        </span>
      )}
    </span>
  );
}
