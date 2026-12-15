// SPDX-License-Identifier: MIT OR Apache-2.0
// Lets plain Node run a script that imports src/ modules: src/ imports omit the `.ts` extension
// (resolved by Vite and tsc), so a relative import that does not resolve is retried with `.ts`.
// Usage: node --import ./scripts/ts-resolve.mjs scripts/<script>.ts
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (specifier.startsWith('.') && !specifier.endsWith('.ts')) return next(`${specifier}.ts`, context);
      throw e;
    }
  },
});
