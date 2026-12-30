#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# End-to-end test of the BUILT beta client (scripts/e2e.mjs drives it):
#   1. snapshots contracts/ at the committed HEAD into a temporary directory (work in progress in
#      the tree cannot interfere; CONTRACTS_DIR overrides with a directory as it is),
#   2. starts two throwaway anvils on free ports and deploys to them: Deploy.s.sol on the default
#      network, DeployNetwork.s.sol on one with the chain id of the network with real money and
#      TestDollar code at its dollar token (docs/CLIENT.md §1.1),
#   3. writes config.json for them (scripts/write-config.mjs, checked against the chain),
#   4. builds the app and serves it with `vite preview` (config.json),
#   5. runs two headless Chrome contexts through welcome → onboarding → private table → invite →
#      join → a hand to showdown → a fold hand; timings in e2e-results/, screenshots in screenshots/;
#      at the same time two more through the switch between test and real money and a hand for real
#      money (scripts/e2e-money.mjs, about a minute).
# Local anvil only. Takes ~3–4 minutes and up to ~12 GB of memory (tabs proving shuffles).
#
# Env: CONTRACTS_DIR (default: <repo>/contracts at HEAD),
#      CHROME (browser executable; default: the installed Chrome channel), HEADED=1,
#      E2E_ONLY=play|money (one of the two scripts).
set -euo pipefail
APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$APP/.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"
CONTRACTS_SRC="${CONTRACTS_DIR:-$ROOT/contracts}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/trust-poker-app-e2e.XXXXXX")"
free_port() { node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
say() { printf '\033[1m[e2e]\033[0m %s\n' "$*"; }
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

if [ -z "${CONTRACTS_DIR:-}" ]; then
  # The committed HEAD, not the working tree (another session may be editing contracts/): copy the
  # tree for lib/ (submodules) and build caches, restore every tracked file from HEAD and drop
  # untracked sources.
  say "snapshot of contracts/ at HEAD ($(git -C "$ROOT" rev-parse --short HEAD))"
  cp -a "$ROOT/contracts" "$WORK/contracts"
  git -C "$ROOT" archive HEAD contracts | tar -x -C "$WORK"
  (cd "$ROOT" && git ls-files --others --exclude-standard contracts) | while read -r f; do rm -f "$WORK/$f"; done
else
  say "snapshot of $CONTRACTS_SRC"
  cp -a "$CONTRACTS_SRC" "$WORK/contracts"
fi

ANVIL_PORT="$(free_port)"
RPC="http://127.0.0.1:$ANVIL_PORT"
# A block every second besides one per transaction: the designated contender of a reveal is drawn
# from a block after the phase opened (PROTOCOL §6.11).
anvil --host 127.0.0.1 --port "$ANVIL_PORT" --chain-id 31337 --block-time 1 --mixed-mining >"$WORK/anvil.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 50); do
  curl -s -m 1 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC" | grep -q 0x7a69 && break
  sleep 0.1
done
say "anvil $RPC; forge build + deploy"
(cd "$WORK/contracts" && forge build >/dev/null && rm -f deployments/local.json &&
  PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 CREATE_TABLE=true \
  forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast >"$WORK/deploy.log" 2>&1) || { tail -30 "$WORK/deploy.log"; exit 1; }
# The nickname registry (CLIENT §4.2), independent of the core.
(cd "$WORK/contracts" && rm -f deployments/local-names.json &&
  DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 NAMES_RECORD=deployments/local-names.json \
  forge script script/DeployNames.s.sol --rpc-url "$RPC" --broadcast >>"$WORK/deploy.log" 2>&1) || { tail -30 "$WORK/deploy.log"; exit 1; }
# The network with real money, as a local chain.
REAL_ID="$(node -p "require('$ROOT/networks/index.json').real")"
eval "$(node "$ROOT/scripts/lib/networks.mjs" env "$REAL_ID")"
REAL_PORT="$(free_port)"
REAL_RPC="http://127.0.0.1:$REAL_PORT"
anvil --host 127.0.0.1 --port "$REAL_PORT" --hardfork "$NETWORK_HARDFORK" --chain-id "$NETWORK_CHAIN_ID" --block-time 1 --mixed-mining >"$WORK/anvil-real.log" 2>&1 &
REAL_PID=$!
PIDS+=("$REAL_PID")
for _ in $(seq 1 50); do cast chain-id --rpc-url "$REAL_RPC" >/dev/null 2>&1 && break; sleep 0.1; done
say "anvil $REAL_RPC stands for $NETWORK_NAME (real money)"
(cd "$WORK/contracts" &&
  cast rpc --rpc-url "$REAL_RPC" anvil_setCode "$NETWORK_MONEY_TOKEN" "$(forge inspect src/dev/TestDollar.sol:TestDollar deployedBytecode)" >/dev/null &&
  NETWORK_ID="$REAL_ID" NETWORK_TESTNET=false NETWORK_REAL_MONEY=true EXPECT_CHAIN_ID="$NETWORK_CHAIN_ID" MONEY_TOKEN="$NETWORK_MONEY_TOKEN" \
  DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 FOUNDRY_BROADCAST="$WORK/broadcast-real" \
  forge script script/DeployNetwork.s.sol:DeployNetwork --rpc-url "$REAL_RPC" --broadcast >"$WORK/deploy-real.log" 2>&1) || { tail -30 "$WORK/deploy-real.log"; exit 1; }
node "$ROOT/contracts/script/net/record-deployment.mjs" --broadcast "$WORK/broadcast-real/DeployNetwork.s.sol/$NETWORK_CHAIN_ID/run-latest.json" \
  --out "$WORK/real.json" --network-id "$REAL_ID" --network "$NETWORK_NAME (local anvil)" --rpc-url "$REAL_RPC" --explorer "$NETWORK_EXPLORER" \
  --gas-symbol "$NETWORK_GAS_SYMBOL" --gas-decimals "$NETWORK_GAS_DECIMALS" --commit "$(git -C "$ROOT" rev-parse HEAD)" --dirty true --tool e2e
node "$APP/scripts/write-config.mjs" --rpc "$RPC" --local "$WORK/contracts/deployments/local.json" --names "$WORK/contracts/deployments/local-names.json" \
  --real "$WORK/real.json" --real-rpc "$REAL_RPC" --out "$WORK/config.json"

say "building the app"
(cd "$APP" && npx vite build --logLevel warn)
PREVIEW_PORT="$(free_port)"
# exec: the recorded PID is the Vite process itself, so cleanup stops it. --bypass-lock: this
# throwaway server may run next to a developer's `vite`/`vite preview` of the same project.
(cd "$APP" && APP_CONFIG="$WORK/config.json" exec node node_modules/vite/bin/vite.js preview --port "$PREVIEW_PORT" --strictPort --bypass-lock >"$WORK/preview.log" 2>&1) &
PIDS+=($!)
up=0
for _ in $(seq 1 150); do
  if curl -s -m 1 "http://127.0.0.1:$PREVIEW_PORT/config.json" | grep -q '"version"'; then up=1; break; fi
  sleep 0.2
done
[ "$up" = 1 ] || { cat "$WORK/preview.log"; echo "vite preview did not start" >&2; exit 1; }
say "app http://127.0.0.1:$PREVIEW_PORT/"
# Chrome's profile socket path must stay below the Unix socket limit (108 bytes): short temp dir.
export TMPDIR="${E2E_BROWSER_TMPDIR:-/tmp}"
URL="http://127.0.0.1:$PREVIEW_PORT/"
MONEY=""
if [ "${E2E_ONLY:-}" != play ]; then
  node "$APP/scripts/e2e-money.mjs" --url "$URL" --real-rpc "$REAL_RPC" --real-token "$NETWORK_MONEY_TOKEN" --real-pid "$REAL_PID" &
  MONEY=$!
fi
FAILED=0
if [ "${E2E_ONLY:-}" != money ]; then node "$APP/scripts/e2e.mjs" --url "$URL" ${HEADED:+--headed} || FAILED=1; fi
if [ -n "$MONEY" ]; then wait "$MONEY" || FAILED=1; fi
exit "$FAILED"
