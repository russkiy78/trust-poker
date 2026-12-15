// SPDX-License-Identifier: MIT OR Apache-2.0
// Tests of the bots (vitest). Projects:
//   unit   strategy, §7 legality, hand reading, fill logic, invite links, RPC limiter (fast)
//   e2e    2 bots + a scripted human on a throwaway anvil (scripts/local-e2e.sh sets E2E_DEPLOYMENT)
//   live   testnet smoke on a network of networks/ (scripts/live-smoke.sh only: real transactions)
import { defineConfig } from 'vitest/config';
import { trustPokerCore } from '@trust-poker/core/vite';

export default defineConfig({
  plugins: [trustPokerCore()],
  test: {
    silent: false,
    projects: [
      { extends: true, test: { name: 'unit', environment: 'node', include: ['src/**/*.test.ts'], testTimeout: 60_000 } },
      {
        extends: true,
        test: { name: 'e2e', environment: 'node', include: ['src/**/*.e2e.ts'], testTimeout: 3_600_000, hookTimeout: 600_000, fileParallelism: false },
      },
      {
        extends: true,
        test: { name: 'live', environment: 'node', include: ['src/**/*.live.ts'], testTimeout: 3_600_000, hookTimeout: 600_000, fileParallelism: false },
      },
    ],
  },
});
