// SPDX-License-Identifier: MIT OR Apache-2.0
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { trustPokerCore } from '@trust-poker/core/vite';

export default defineConfig({
  // trustPokerCore(): viem dedupe, fs.allow for client/core, ES-module workers (the prover
  // worker; see client/core/vite.mjs). Proofs are computed in the worker: nothing to serve.
  plugins: [react(), trustPokerCore()],
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
  },
  preview: {
    port: 4173,
    host: '127.0.0.1',
  },
  build: {
    target: 'es2023',
    // viem and @noble/curves make one ≈ 0.8 MB chunk; this is a local developer tool.
    chunkSizeWarningLimit: 1000,
  },
});
