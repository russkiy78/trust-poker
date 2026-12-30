#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Live heads-up hands on a network of networks/ with its committed deployment and real proofs
# (computed in this process; src/live/network.live.ts):
# funding → hand A (owners sign, showdown) → hand B (session keys, preflop fold with release
# shares) → leave. Sends real transactions: run it only with the owner's permission. On a network with
# real money it also needs LIVE_REAL_MONEY=1; the two players then play each other for real dollars.
#
#   bash client/core/scripts/live.sh [<network-id>]     default: networks/index.json "beta"
#
# Keys: read from the env file (default ~/.config/trust-poker/<id>.env, override with
# NETWORK_ENV_FILE) into this process's environment only; never printed or logged.
# Env:  LIVE_LOG (JSON report path),
#       LIVE_FUND_GAS (gas token, DEPLOYER → each owner up to this amount; default: the profile's
#       owner reserve + one session budget; 0 = skip), LIVE_FUND_MONEY (0 = do not send the dollars an
#       owner lacks for its chips), LIVE_MINT=1 (the token is a TestDollar: owners mint instead),
#       LIVE_DEPLOYMENT (default contracts/deployments/<id>.json),
#       LIVE_CLEANUP_TABLE=<id> (only: PLAYER1/PLAYER2 leave that table, session gas swept back).
# Local rehearsal (no public network): NETWORK_ENV_FILE=<file with local keys>, LIVE_RPC_URLS=http://127.0.0.1:<port>
#       (an anvil with the profile's chain id), LIVE_DEPLOYMENT=<record of a local deployment>, LIVE_MINT=1.
set -euo pipefail

CORE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$CORE/../.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"

NETWORK="${1:-$(node "$ROOT/scripts/lib/networks.mjs" beta)}"
[ $# -eq 0 ] || shift
node "$ROOT/scripts/lib/networks.mjs" check "$NETWORK" >/dev/null
ENV_FILE="${NETWORK_ENV_FILE:-$HOME/.config/trust-poker/$NETWORK.env}"
[ -r "$ENV_FILE" ] || { echo "[live] $ENV_FILE not found (scripts/new-keys.sh $NETWORK writes it)" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

export LIVE_RUN=1 LIVE_NETWORK="$NETWORK"

cd "$CORE"
exec npx vitest run --config vitest.live.config.ts "$@"
