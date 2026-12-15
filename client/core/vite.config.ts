// SPDX-License-Identifier: MIT OR Apache-2.0
// Test configuration of @trust-poker/core (vitest). Projects:
//   unit    fast tests (real Σ proofs and shuffle rounds included: they take milliseconds)
//   e2e     full hands on a local anvil deployment (scripts/e2e.sh sets E2E_DEPLOYMENT)
import { defineConfig } from 'vitest/config';
import { trustPokerCore } from './vite.mjs';

export default defineConfig({
  plugins: [trustPokerCore()],
  test: {
    // Print console output of passing tests too.
    silent: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.e2e.test.ts'],
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e',
          environment: 'node',
          include: ['src/**/*.e2e.test.ts'],
          testTimeout: 1_800_000,
          hookTimeout: 300_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
