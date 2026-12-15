#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Dev mode of the beta client on a local anvil (chain 31337):
#   1. starts anvil, builds and deploys contracts/script/Deploy.s.sol (CREATE_TABLE=true: one
#      public heads-up table, SB 5 / BB 10) and the nickname registry,
#   2. writes app/.dev/config.json (scripts/write-config.mjs; checked against the chain),
#   3. starts `vite` on http://127.0.0.1:5180 (serves config.json).
# Ctrl-C stops everything. Local anvil only; the deployer is the public anvil dev key 0.
# anvil mines a block on every transaction and one every second besides: the designated contender
# of a reveal is drawn from a block after the phase opened (PROTOCOL §6.11), so the chain must
# advance without transactions.
#
# Env: ANVIL_PORT (8545), CONTRACTS_DIR (<repo>/contracts), SKIP_FORGE_BUILD=1, NO_VITE=1, PREVIEW=1 (serve
#      the production build with `vite preview` instead of the dev server).
set -euo pipefail
APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$APP/.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"
CONTRACTS="${CONTRACTS_DIR:-$ROOT/contracts}"
PORT="${ANVIL_PORT:-8545}"
RPC="http://127.0.0.1:$PORT"
DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
LOG="${TMPDIR:-/tmp}/trust-poker-app-anvil.log"
say() { printf '\033[1m[dev-chain]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[dev-chain] %s\033[0m\n' "$*" >&2; exit 1; }

curl -s -m 1 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC" | grep -q result && die "something already answers on $RPC"

say "anvil on $RPC (log $LOG)"
anvil --host 127.0.0.1 --port "$PORT" --chain-id 31337 --block-time 1 --mixed-mining >"$LOG" 2>&1 &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 50); do
  curl -s -m 1 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC" | grep -q 0x7a69 && break
  sleep 0.1
done

[ "${SKIP_FORGE_BUILD:-0}" = 1 ] || (cd "$CONTRACTS" && forge build >/dev/null) || die "forge build failed"
say "deploying (Deploy.s.sol, CREATE_TABLE=true)"
rm -f "$CONTRACTS/deployments/local.json"
(cd "$CONTRACTS" && PRIVATE_KEY="$DEPLOYER_KEY" CREATE_TABLE=true forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast >"$LOG.deploy" 2>&1) || { tail -20 "$LOG.deploy"; die "deployment failed"; }
say "deploying the nickname registry (DeployNames.s.sol)"
rm -f "$CONTRACTS/deployments/local-names.json"
(cd "$CONTRACTS" && DEPLOYER_PRIVATE_KEY="$DEPLOYER_KEY" NAMES_RECORD=deployments/local-names.json forge script script/DeployNames.s.sol --rpc-url "$RPC" --broadcast >>"$LOG.deploy" 2>&1) || { tail -20 "$LOG.deploy"; die "registry deployment failed"; }
node "$APP/scripts/write-config.mjs" --rpc "$RPC" --local "$CONTRACTS/deployments/local.json" --names "$CONTRACTS/deployments/local-names.json" --out "$APP/.dev/config.json"

if [ "${NO_VITE:-0}" = 1 ]; then
  say "NO_VITE=1: anvil runs on $RPC; config in app/.dev/config.json; Ctrl-C to stop"
  wait "$ANVIL_PID"
elif [ "${PREVIEW:-0}" = 1 ]; then
  (cd "$APP" && npx vite build >/dev/null && npx vite preview)
else
  (cd "$APP" && npx vite)
fi
