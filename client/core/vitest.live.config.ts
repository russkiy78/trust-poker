// SPDX-License-Identifier: MIT OR Apache-2.0
// Live runs on a public testnet (src/live/*.live.ts), kept out of `npm test`: they send real
// transactions and need keys in the environment. Run them through scripts/live.sh only.
import { defineConfig } from 'vitest/config';
import { trustPokerCore } from './vite.mjs';

export default defineConfig({
  plugins: [trustPokerCore()],
  test: {
    name: 'live',
    environment: 'node',
    include: ['src/live/**/*.live.ts'],
    silent: false,
    testTimeout: 3_600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
    execArgv: ['--max-old-space-size=16384'],
  },
});
