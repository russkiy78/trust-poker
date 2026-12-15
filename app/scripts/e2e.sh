#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# End-to-end test of the BUILT beta client (scripts/e2e.mjs drives it):
#   1. snapshots contracts/ at the committed HEAD into a temporary directory (work in progress in
#      the tree cannot interfere; CONTRACTS_DIR overrides with a directory as it is),
#   2. starts a throwaway anvil on a free port, builds and deploys Deploy.s.sol,
#   3. writes config.json for it (scripts/write-config.mjs, checked against the chain),
#   4. builds the app and serves it with `vite preview` (config.json),
#   5. runs two headless Chrome contexts through welcome → onboarding → private table → invite →
#      join → a hand to showdown → a fold hand; timings in e2e-results/, screenshots in screenshots/.
# Local anvil only. Takes ~3–4 minutes and up to ~12 GB of memory (two tabs proving shuffles).
#
# Env: CONTRACTS_DIR (default: <repo>/contracts at HEAD),
#      CHROME (browser executable; default: the installed Chrome channel), HEADED=1.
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
node "$APP/scripts/write-config.mjs" --rpc "$RPC" --local "$WORK/contracts/deployments/local.json" --names "$WORK/contracts/deployments/local-names.json" --out "$WORK/config.json"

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
TMPDIR="${E2E_BROWSER_TMPDIR:-/tmp}" node "$APP/scripts/e2e.mjs" --url "http://127.0.0.1:$PREVIEW_PORT/" ${HEADED:+--headed}
