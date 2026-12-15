// SPDX-License-Identifier: MIT OR Apache-2.0
// Clock in seconds for countdowns. Deadlines are chain time (block.timestamp); the live port sets
// the offset between the latest block timestamp and the wall clock, so countdowns follow the chain
// (anvil time travel included). Screenshot mode freezes the clock so countdowns are reproducible.
import { useEffect, useState } from 'react';

let frozenAt: number | null = null;
let offset = 0;

export const clock = {
  now(): number {
    return frozenAt ?? Date.now() / 1000 + offset;
  },
  freeze(at = Date.now() / 1000): void {
    frozenAt = at;
  },
  /** chain time − wall clock, seconds. */
  setOffset(seconds: number): void {
    offset = seconds;
  },
  get frozen(): boolean {
    return frozenAt !== null;
  },
};

/** Current time in seconds, re-rendering every `intervalMs` (not while frozen). */
export function useNow(intervalMs = 250): number {
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    if (clock.frozen) return;
    const id = setInterval(() => setNow(clock.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
