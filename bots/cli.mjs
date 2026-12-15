#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Launcher of the Trust Poker bots (README.md). @trust-poker/core ships TypeScript source that
// Vite consumes (client/core/README.md), so the CLI runs src/cli.ts through Vite's SSR module
// runner with the core's plugin (one viem copy). No build step: the bots always run the current
// client/core source.
//
//   node bots/cli.mjs <command> [options]      (node bots/cli.mjs help)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, createServerModuleRunner } from 'vite';
import { trustPokerCore } from '@trust-poker/core/vite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const server = await createServer({
  configFile: false,
  root: ROOT,
  logLevel: 'error',
  appType: 'custom',
  clearScreen: false,
  // No HTTP server, no file watcher: Vite only transforms modules for the runner.
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  plugins: [trustPokerCore()],
});
const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
let code = 0;
try {
  const mod = await runner.import(path.join(ROOT, 'src/cli.ts'));
  code = (await mod.main(process.argv.slice(2))) ?? 0;
} catch (e) {
  console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
  code = 1;
} finally {
  await runner.close().catch(() => {});
  await server.close().catch(() => {});
}
process.exit(code);
