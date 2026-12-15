#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# End-to-end hands (docs/TEST_UI.md §10 rows 1–9, sessions, a new deck after a community failure,
# prepared hands) with real proofs (Σ-protocols and Bayer–Groth shuffles on BLS12-381) on a throwaway anvil
# (Prague, EIP-2537):
#   1. starts anvil on a free local port (chain 31337),
#   2. deploys with contracts/script/Deploy.s.sol (forge builds if needed),
#   3. verifies the deployment (write-deployment.mjs) into a temporary deployment.json,
#   4. runs the vitest project `e2e` of client/core (src/e2e/*.e2e.test.ts) against it,
#   5. stops anvil.
# Local anvil only.
#
# Env: CONTRACTS_DIR (default <repo>/contracts), E2E_VERBOSE=1 (log every transaction),
#      extra arguments are passed to vitest (e.g. -t "row 7").
set -euo pipefail

CORE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$CORE/../.." && pwd)"
CONTRACTS="${CONTRACTS_DIR:-$ROOT/contracts}"
export PATH="$ROOT/.tools/bin:$PATH"
CHAIN_ID=31337
WORK="$(mktemp -d "${TMPDIR:-/tmp}/trust-poker-e2e.XXXXXX")"

PORT="$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
RPC="http://127.0.0.1:${PORT}"

anvil --host 127.0.0.1 --port "$PORT" --chain-id "$CHAIN_ID" --hardfork prague >"$WORK/anvil.log" 2>&1 &
ANVIL_PID=$!
trap 'kill "$ANVIL_PID" 2>/dev/null || true; rm -rf "$WORK"' EXIT INT TERM
for _ in $(seq 1 50); do
  curl -s -m 1 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC" | grep -q 0x7a69 && break
  sleep 0.1
done

echo "[e2e] anvil $RPC; deploying from $CONTRACTS"
rm -f "$CONTRACTS/deployments/local.json"
(cd "$CONTRACTS" && forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast >"$WORK/deploy.log" 2>&1) || {
  tail -30 "$WORK/deploy.log"
  exit 1
}
node "$CORE/scripts/write-deployment.mjs" --rpc "$RPC" --chain-id "$CHAIN_ID" \
  --local "$CONTRACTS/deployments/local.json" --out "$WORK/deployment.json"

cd "$CORE"
E2E_DEPLOYMENT="$WORK/deployment.json" npx vitest run --project e2e "$@"
