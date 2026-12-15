// SPDX-License-Identifier: MIT OR Apache-2.0
import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import type { AppState, ClientPort } from '../../port/port';
import { NamesProvider } from '../names';

interface AppCtx {
  port: ClientPort;
  state: AppState;
}

const Ctx = createContext<AppCtx | null>(null);

export function AppProvider({ port, children }: { port: ClientPort; children: ReactNode }) {
  const state = useSyncExternalStore(port.subscribe, port.getState, port.getState);
  return (
    <Ctx.Provider value={{ port, state }}>
      <NamesProvider names={state.names}>{children}</NamesProvider>
    </Ctx.Provider>
  );
}

export function useApp(): AppCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside AppProvider');
  return v;
}
