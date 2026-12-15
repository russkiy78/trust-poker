// SPDX-License-Identifier: MIT OR Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { Connect, Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { trustPokerCore } from '@trust-poker/core/vite';

const APP = path.dirname(fileURLToPath(import.meta.url));
/** config.json for dev and preview (written by scripts/dev-chain.sh / scripts/e2e.sh); never bundled. */
const DEV_CONFIG = process.env.APP_CONFIG ?? path.resolve(APP, '.dev/config.json');

/**
 * Serves `/config.json` from DEV_CONFIG in `vite` and `vite preview`. The production build has no
 * config.json: scripts/publish-beta.sh writes it next to the build (docs/CLIENT.md §1).
 */
function devConfig(): Plugin {
  const handler: Connect.NextHandleFunction = (req, res, next) => {
    if (!req.url || !/^\/(?:[^?#]*\/)?config\.json(?:\?.*)?$/.test(req.url)) return next();
    if (!fs.existsSync(DEV_CONFIG)) {
      res.statusCode = 404;
      res.end(`no ${path.relative(APP, DEV_CONFIG)}: run npm run dev:chain`);
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.end(fs.readFileSync(DEV_CONFIG));
  };
  return {
    name: 'trust-poker-dev-config',
    configureServer: (s) => void s.middlewares.use(handler),
    configurePreviewServer: (s) => void s.middlewares.use(handler),
  };
}

export default defineConfig({
  plugins: [react(), trustPokerCore(), devConfig()],
  // Relative asset URLs: app/dist/ must work from any static host and sub-path (CLIENT.md §1, §8).
  base: './',
  // desktop/adapter/index.ts (lazy chunk) imports @tauri-apps/api: resolve it from app/node_modules,
  // so a build needs only `npm ci` in app/ (scripts/publish-beta.sh).
  resolve: { dedupe: ['@tauri-apps/api'] },
  server: {
    port: 5180,
    strictPort: true,
    host: '127.0.0.1',
  },
  preview: {
    port: 4180,
    host: '127.0.0.1',
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2023',
    // The BLS12-381 prover chunk is large; CLIENT.md §1 targets < 3 MB of JS in total.
    chunkSizeWarningLimit: 2500,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
