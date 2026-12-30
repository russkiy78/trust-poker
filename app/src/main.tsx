// SPDX-License-Identifier: MIT OR Apache-2.0
// Trust Poker beta client (docs/CLIENT.md). The live client runs on config.json + @trust-poker/core;
// `?mock` serves the scripted scenarios instead (development and screenshots).
import '@fontsource-variable/inter/wght.css';
import './styles/base.css';
import './styles/kit.css';
import './styles/table.css';
import './styles/screens.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { isLang } from './i18n';
import { LivePort } from './live/livePort';
import { clock } from './port/clock';
import type { ClientPort } from './port/port';
import { App } from './ui/app/App';
import { navigate } from './ui/app/router';
import { PrefsProvider } from './ui/prefs';

const params = new URLSearchParams(location.search);
// `?mock`: scripted scenarios. `?shot`: screenshot mode (no dev tools, frozen clock).
// `?dev`: scenario switcher in a production build (mock only).
const mock = params.has('mock');
const shot = params.has('shot');
const dev = mock && (import.meta.env.DEV || params.has('dev'));
const lang = params.get('lang');
if (shot && mock) clock.freeze();

// The mock layer is a separate chunk: production sessions never download it.
const port: ClientPort = mock
  ? new (await import('./mock/mockPort')).MockPort({ connected: !params.has('fresh'), real: params.get('money') === 'real', onFrame: (tableId, frame) => navigate({ name: 'table', tableId, frame }) })
  : new LivePort();
// For the end-to-end test and debugging from the console (no secrets are reachable through it).
(window as unknown as { __trustPoker?: { diagnostics(): string; txs(): unknown[] } }).__trustPoker = {
  diagnostics: () => port.commands.diagnostics(),
  txs: () => (port as { txLog?: () => unknown[] }).txLog?.() ?? [],
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PrefsProvider {...(isLang(lang) ? { initialLang: lang } : {})}>
      <App port={port} opts={{ dev, shot, mock }} />
    </PrefsProvider>
  </StrictMode>,
);
