// SPDX-License-Identifier: MIT OR Apache-2.0
// Types of ./vite.mjs (the Vite integration of @trust-poker/core).
import type { Plugin } from 'vite';

/** viem dedupe, fs.allow for the core, ES-module workers (the prover worker). */
export function trustPokerCore(): Plugin;
export const coreDir: string;
