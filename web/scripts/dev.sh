#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Trust Poker test UI, one command (docs/TEST_UI.md §2):
#   1. starts a local anvil (chain id 31337, Prague: the BLS12-381 precompiles of EIP-2537 that
#      the core's verifiers use),
#   2. builds the contracts and copies the ABIs into client/core/src/chain/abi/,
#   3. deploys with `forge script contracts/script/Deploy.s.sol` (CREATE_TABLE=true: also a
#      public heads-up table, SB 5 / BB 10), which writes contracts/deployments/local.json
#      (without the script: prints what is missing and the UI runs on mock data),
#   4. checks local.json against the chain (code, bank binding, the core's Σ and shuffle
#      verifiers) and writes web/public/deployment.json,
#   5. starts the Vite dev server (proofs are computed in the browser's prover worker; nothing
#      is downloaded).
#
# Local anvil only; uses the public anvil dev key 0 as deployer. Never point this at
# a public network.
#
# Env: ANVIL_PORT (8545), VITE_PORT (5173), SKIP_DEPLOY=1 (anvil + UI only),
#      SKIP_FORGE_BUILD=1 (use the existing contracts/out),
#      CONTRACTS_DIR (Foundry project to build and deploy; default <repo>/contracts),
#      NO_VITE=1 (stop after writing deployment.json; anvil keeps running until Ctrl-C).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WEB="$ROOT/web"
CORE="$ROOT/client/core"
CONTRACTS="${CONTRACTS_DIR:-$ROOT/contracts}"
export CONTRACTS_DIR="$CONTRACTS"
export PATH="$ROOT/.tools/bin:$PATH"

ANVIL_PORT="${ANVIL_PORT:-8545}"
VITE_PORT="${VITE_PORT:-5173}"
RPC="http://127.0.0.1:${ANVIL_PORT}"
CHAIN_ID=31337
# anvil dev account 0 (public test key, "test test ... junk" mnemonic); Deploy.s.sol's default.
DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
DEPLOY_SCRIPT="$CONTRACTS/script/Deploy.s.sol"
ANVIL_LOG="${TMPDIR:-/tmp}/trust-poker-anvil.log"

say() { printf '\033[1m[dev]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[dev] %s\033[0m\n' "$*" >&2; exit 1; }

for tool in anvil forge node npm curl; do
  command -v "$tool" >/dev/null || die "$tool not found (run 'make tools'; PATH includes $ROOT/.tools/bin)"
done

if [ ! -d "$CORE/node_modules" ]; then
  say "installing client/core dependencies (npm ci)"
  (cd "$CORE" && npm ci)
fi
if [ ! -d "$WEB/node_modules" ]; then
  say "installing web dependencies (npm ci)"
  (cd "$WEB" && npm ci)
fi

rpc_chain_id() {
  curl -s -m 2 -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC" | sed -n 's/.*"result":"\([^"]*\)".*/\1/p'
}

if [ -n "$(rpc_chain_id)" ]; then
  die "something already answers on $RPC; stop it or set ANVIL_PORT"
fi

say "starting anvil on $RPC (log: $ANVIL_LOG)"
# A block every second besides one per transaction: the designated contender of a reveal is drawn
# from a block after the phase opened (PROTOCOL §6.11).
anvil --host 127.0.0.1 --port "$ANVIL_PORT" --chain-id "$CHAIN_ID" --hardfork prague --block-time 1 --mixed-mining >"$ANVIL_LOG" 2>&1 &
ANVIL_PID=$!
cleanup() {
  say "stopping anvil"
  kill "$ANVIL_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

for _ in $(seq 1 50); do
  [ -n "$(rpc_chain_id)" ] && break
  sleep 0.1
done
[ "$(rpc_chain_id)" = "0x7a69" ] || die "anvil did not start (see $ANVIL_LOG)"

if [ "${SKIP_FORGE_BUILD:-0}" != "1" ]; then
  say "forge build"
  (cd "$CONTRACTS" && forge build) || die "forge build failed"
fi
node "$CORE/scripts/copy-abi.mjs" || die "ABI copy failed"

if [ "${SKIP_DEPLOY:-0}" = "1" ]; then
  node "$CORE/scripts/write-deployment.mjs" --out "$WEB/public/deployment.json" --rpc "$RPC" --chain-id "$CHAIN_ID" --missing "SKIP_DEPLOY=1"
elif [ -f "$DEPLOY_SCRIPT" ]; then
  say "deploying: forge script script/Deploy.s.sol (CREATE_TABLE=true)"
  rm -f "$CONTRACTS/deployments/local.json"
  (cd "$CONTRACTS" && PRIVATE_KEY="$DEPLOYER_KEY" CREATE_TABLE=true forge script script/Deploy.s.sol \
    --rpc-url "$RPC" --broadcast) || die "deployment failed"
  node "$CORE/scripts/write-deployment.mjs" --out "$WEB/public/deployment.json" --rpc "$RPC" --chain-id "$CHAIN_ID" \
    --local "$CONTRACTS/deployments/local.json" || die "could not write deployment.json"
else
  say "MISSING: $DEPLOY_SCRIPT (core contracts). The UI starts on mock data;"
  say "         anvil is running, so time travel works. Re-run this script once the deploy script exists."
  node "$CORE/scripts/write-deployment.mjs" --out "$WEB/public/deployment.json" --rpc "$RPC" --chain-id "$CHAIN_ID" \
    --missing "contracts/script/Deploy.s.sol not found: core contracts are not deployed yet"
fi

if [ "${NO_VITE:-0}" = "1" ]; then
  say "NO_VITE=1: anvil on $RPC, deployment in web/public/deployment.json; Ctrl-C to stop"
  wait "$ANVIL_PID"
  exit 0
fi

say "starting Vite on http://127.0.0.1:${VITE_PORT}"
cd "$WEB"
npx vite --port "$VITE_PORT" --strictPort
