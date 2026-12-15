#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# LIVE smoke of the bots on a TEST network of networks/ (src/e2e/network.live.ts): sends real
# testnet transactions from the keys of your own env files (gas and test dollars from the
# network's faucets). A scripted human (<id>.env PLAYER2, core's LiveDriver) creates a public
# heads-up table; the fill daemon (the default roster without PLAYER2, a separate process through
# the CLI) fills it; 3 hands; everyone leaves.
# Keys are read from ~/.config/trust-poker/*.env by the code itself, never put on a command line.
# Env: LIVE_NETWORK (default: networks/index.json "beta"), LIVE_HANDS (3), LIVE_BOTS,
#      LIVE_IDLE_LEAVE (30 s), LIVE_DAEMON_RPS (3), LIVE_HUMAN_RPS (2),
#      LIVE_OUT (report path; default bots/.run/live-smoke-<time>.json).
set -euo pipefail
BOTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$BOTS/../.tools/bin:$PATH"
export LIVE_RUN=1
cd "$BOTS"
exec npx vitest run --project live "$@"
