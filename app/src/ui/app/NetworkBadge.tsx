// SPDX-License-Identifier: MIT OR Apache-2.0
// The network's name and the app's version (top bar; on a phone, the account menu).
import { useApp } from './store';

export function NetworkBadge() {
  const { state } = useApp();
  return (
    <span className="badge badge--ok net" title={`chain ${state.network.chainId}`}>
      <span className="dot dot--pulse" />
      {state.network.name}
      {state.network.version !== '' && <span data-testid="app-version"> · v{state.network.version}</span>}
    </span>
  );
}
