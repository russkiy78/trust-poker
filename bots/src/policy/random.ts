// SPDX-License-Identifier: MIT OR Apache-2.0
// Randomness for the strategies: `Rng` returns a number in [0, 1). The fill daemon uses the
// system's cryptographic generator; tests, the simulator (../sim) and `--seed` use a seeded one.
// Monte Carlo loops draw from a fast generator seeded by one draw of the caller's `Rng`, so a
// seeded run stays reproducible and a cryptographic `Rng` is called once per decision.

export type Rng = () => number;

/** Small fast seeded generator (mulberry32). Not for secrets. */
export function seededRng(seed: number): Rng {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** A fast generator for one Monte Carlo run, seeded from `rng`. */
export const forkRng = (rng: Rng): Rng => seededRng(Math.floor(rng() * 4294967296));

/** The system's cryptographic generator. */
export const cryptoRng: Rng = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0]! / 4294967296;
