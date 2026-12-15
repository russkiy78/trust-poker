// SPDX-License-Identifier: MIT OR Apache-2.0
// TEST ONLY. The repository root and facts the tests read from the docs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/** D0 as written in docs/PROTOCOL.md §1 (`D0 = DeckHash(deck_0) = 0x…`). */
export function d0FromProtocolDoc(): string {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/PROTOCOL.md'), 'utf8');
  const m = /D0 = DeckHash\(deck_0\) = (0x[0-9a-f]{64})/.exec(doc);
  if (!m) throw new Error('D0 not found in docs/PROTOCOL.md');
  return m[1]!;
}
