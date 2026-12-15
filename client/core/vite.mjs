// SPDX-License-Identifier: MIT OR Apache-2.0
// Vite integration of @trust-poker/core (plain JS so any Vite config can import it).
//
//   import { trustPokerCore } from '@trust-poker/core/vite';
//   export default defineConfig({ plugins: [react(), trustPokerCore()] });
//
// trustPokerCore():
// - dedupes viem (the app and the core must share one copy: errors are checked with instanceof);
// - allows the dev server to read the core's source files (it lives outside the app root);
// - builds workers as ES modules (the prover worker).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchForWorkspaceRoot } from 'vite';

const CORE = path.dirname(fileURLToPath(import.meta.url));

/** @returns {import('vite').Plugin} */
export function trustPokerCore() {
  return {
    name: 'trust-poker-core',
    config() {
      return {
        resolve: {
          dedupe: ['viem'],
        },
        server: { fs: { allow: [searchForWorkspaceRoot(process.cwd()), CORE] } },
        worker: { format: 'es' },
      };
    },
  };
}

/** Absolute path of the core package (for tools that need it). */
export const coreDir = CORE;
