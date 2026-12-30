#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Deploys the nickname registry (contracts/src/NameRegistry.sol) to a network of networks/ and
# writes contracts/deployments/<id>-names.json. Dry run (simulation) by default; --yes broadcasts,
# records and publishes the sources (scripts/verify-deployment.sh <id> --names).
# Keys come only from ~/.config/trust-poker/<id>.env (DEPLOYER_PRIVATE_KEY; NETWORK_ENV_FILE overrides
# the path), never argv.
#
#   bash scripts/deploy-names.sh <id>          simulate
#   bash scripts/deploy-names.sh <id> --yes    deploy and record; on a network that is not a test
#                                              network also --real-money
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"
ID="${1:-}"
[ -n "$ID" ] && [[ "$ID" != --* ]] || { sed -n '3,11p' "${BASH_SOURCE[0]}"; exit 2; }
die() { echo "deploy-names: $*" >&2; exit 1; }
YES=0 REAL_MONEY=0
for a in "${@:2}"; do
  case "$a" in
    --yes) YES=1 ;;
    --real-money) REAL_MONEY=1 ;;
    *) die "unknown argument: $a" ;;
  esac
done
eval "$(node "$ROOT/scripts/lib/networks.mjs" env "$ID")" || die "no valid profile networks/$ID.json"
[ "$NETWORK_ID" != anvil ] || die "on the local anvil run script/DeployNames.s.sol directly"
[ "$NETWORK_TESTNET" = true ] || [ "$YES" = 0 ] || [ "$REAL_MONEY" = 1 ] \
  || die "$NETWORK_NAME is a network with real money: add --real-money to --yes to deploy there"
ENV_FILE="${NETWORK_ENV_FILE:-$HOME/.config/trust-poker/$NETWORK_ID.env}"
RECORD="deployments/$NETWORK_ID-names.json"
[ -f "$ENV_FILE" ] || die "missing $ENV_FILE"
set -a; . "$ENV_FILE"; set +a
RPC="${RPC_URL:-$NETWORK_RPC}"
[[ "${DEPLOYER_PRIVATE_KEY:-}" =~ ^(0x)?[0-9a-fA-F]{64}$ ]] || die "DEPLOYER_PRIVATE_KEY missing or malformed"
[[ "$DEPLOYER_PRIVATE_KEY" == 0x* ]] || DEPLOYER_PRIVATE_KEY="0x$DEPLOYER_PRIVATE_KEY"
export DEPLOYER_PRIVATE_KEY
[ "$(cast chain-id --rpc-url "$RPC")" = "$NETWORK_CHAIN_ID" ] || die "RPC $RPC is not $NETWORK_NAME"
BASE="$(cast base-fee --rpc-url "$RPC")"
TIP="$NETWORK_PRIORITY_FEE_WEI"
MAX_FEE="$(node -e 'const [b,f,t]=process.argv.slice(1).map(BigInt); console.log(((2n*b>f?2n*b:f)+t).toString())' "$BASE" "$NETWORK_MIN_MAX_FEE_WEI" "$TIP")"
export NAMES_COMMIT="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
export NAMES_RECORD="$RECORD"
export EXPECT_CHAIN_ID="$NETWORK_CHAIN_ID"
cd "$ROOT/contracts"
if [ "$YES" = 1 ]; then
  [ ! -e "$RECORD" ] || die "$RECORD exists: the registry is already deployed"
  [ -z "$(git -C "$ROOT" status --porcelain -- contracts/src/NameRegistry.sol contracts/script/DeployNames.s.sol)" ] \
    || die "commit NameRegistry.sol and DeployNames.s.sol first"
  forge script script/DeployNames.s.sol:DeployNames --rpc-url "$RPC" --broadcast --slow \
    --with-gas-price "$MAX_FEE" --priority-gas-price "$TIP"
  echo "recorded $RECORD"
  # Explorers index new contracts with a delay; a rerun is always possible.
  bash "$ROOT/scripts/verify-deployment.sh" "$NETWORK_ID" --names --rpc-url "$RPC" \
    || echo "warning: source verification incomplete; rerun scripts/verify-deployment.sh $NETWORK_ID --names" >&2
else
  NAMES_RECORD="deployments/$NETWORK_ID-names.dry-run.json" \
    forge script script/DeployNames.s.sol:DeployNames --rpc-url "$RPC"
  rm -f "deployments/$NETWORK_ID-names.dry-run.json"
fi
