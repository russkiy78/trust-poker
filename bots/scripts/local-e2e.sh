#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Bots end to end on a throwaway anvil (local only, no testnet):
#   1. starts anvil on a free local port (chain 31337, Prague: the BLS12-381 precompiles of
#      EIP-2537 that the core's verifiers use),
#   2. deploys the core with contracts/script/Deploy.s.sol and the nickname registry with
#      contracts/script/DeployNames.s.sol (anvil account 0, a public dev key),
#   3. checks the deployment (client/core/scripts/write-deployment.mjs) into a temporary file,
#   4. runs the vitest project `e2e` of bots/ (src/e2e/local.e2e.ts): a scripted human (core's
#      Driver) and two bots of the fill daemon play 10 hands; chip conservation; no bots-only hand,
#   5. stops anvil.
# anvil mines a block on every transaction and one every second besides: the designated contender
# of a reveal is drawn from a block after the phase opened (PROTOCOL §6.11), so the chain must
# advance without transactions.
# Env: CONTRACTS_DIR (default <repo>/contracts); ANVIL_BLOCK_TIME=<s> mines a block every s seconds
# only, not on transactions (Plasma: 1), E2E_RPS=<n> the bots' request budget (local default 50),
# E2E_DIAG=1 the RPC lanes' queues every 5 s; extra arguments go to vitest.
set -euo pipefail

BOTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$BOTS/.." && pwd)"
CONTRACTS="${CONTRACTS_DIR:-$ROOT/contracts}"
export PATH="$ROOT/.tools/bin:$PATH"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/trust-poker-bots-e2e.XXXXXX")"

PORT="$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
RPC="http://127.0.0.1:${PORT}"

if [ -n "${ANVIL_BLOCK_TIME:-}" ]; then MINING=(--block-time "$ANVIL_BLOCK_TIME"); else MINING=(--block-time 1 --mixed-mining); fi
anvil --host 127.0.0.1 --port "$PORT" --chain-id 31337 --hardfork prague "${MINING[@]}" >"$WORK/anvil.log" 2>&1 &
ANVIL_PID=$!
trap 'kill "$ANVIL_PID" 2>/dev/null || true; rm -rf "$WORK"' EXIT INT TERM
for _ in $(seq 1 50); do
  curl -s -m 1 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC" | grep -q 0x7a69 && break
  sleep 0.1
done

echo "[bots-e2e] anvil $RPC; deploying from $CONTRACTS"
(cd "$CONTRACTS" && forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast >"$WORK/deploy.log" 2>&1) || {
  tail -30 "$WORK/deploy.log"
  exit 1
}
cp "$CONTRACTS/deployments/local.json" "$WORK/local.json"
node "$ROOT/client/core/scripts/write-deployment.mjs" --rpc "$RPC" --chain-id 31337 --local "$WORK/local.json" --out "$WORK/deployment.json"
# Anvil account 0: a public dev key (never real value). Forge may write only under deployments/.
NAMES_REC="deployments/bots-e2e-names-$$.json"
(cd "$CONTRACTS" && DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 NAMES_RECORD="$NAMES_REC" \
  forge script script/DeployNames.s.sol --rpc-url "$RPC" --broadcast >"$WORK/names.log" 2>&1) || {
  tail -30 "$WORK/names.log"
  exit 1
}
mv "$CONTRACTS/$NAMES_REC" "$WORK/names.json"
NAMES="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/names.json','utf8')).registry)")"
echo "[bots-e2e] NameRegistry $NAMES"

cd "$BOTS"
E2E_DEPLOYMENT="$WORK/deployment.json" E2E_NAMES="$NAMES" E2E_OUT="${E2E_OUT:-$BOTS/.run/local-e2e.json}" npx vitest run --project e2e "$@"
