#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Runtime size of every contract and library compiled from src/ (EIP-170: 24,576 bytes).
# `forge build --sizes` skips contracts that need library linking (the core) and the linked
# libraries themselves, so this reads the artifacts directly. Run `forge build` first.
#
#   script/check-sizes.sh    table of sizes; exit 1 if any exceeds the limit
set -euo pipefail

CONTRACTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$CONTRACTS"
node --input-type=module - <<'EOF'
import fs from 'node:fs';
import path from 'node:path';

const LIMIT = 24576;
const rows = [];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
for (const file of walk('out')) {
  if (!file.endsWith('.json')) continue;
  const a = JSON.parse(fs.readFileSync(file, 'utf8'));
  const src = a.metadata?.settings?.compilationTarget ? Object.keys(a.metadata.settings.compilationTarget)[0] : '';
  if (!src.startsWith('src/') || !fs.existsSync(src)) continue; // stale artifacts of deleted sources
  const code = a.deployedBytecode?.object ?? '0x';
  const size = (code.length - 2) / 2;
  if (size === 0) continue; // interfaces, internal-only libraries
  rows.push([path.basename(file, '.json'), size]);
}
rows.sort((x, y) => y[1] - x[1]);
let fail = false;
for (const [name, size] of rows) {
  const over = size > LIMIT;
  fail ||= over;
  console.log(`${name.padEnd(24)} ${String(size).padStart(6)} B  ${over ? 'OVER LIMIT' : `margin ${LIMIT - size}`}`);
}
process.exit(fail ? 1 : 0);
EOF
