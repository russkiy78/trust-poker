#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Generates fresh TESTNET-ONLY keys (deployer, treasury, test players) for a network of networks/
# into a private env file outside the repository. Prints addresses only, never private keys.
#
# Usage: bash scripts/new-testnet-keys.sh <network-id> [players=3] [file=~/.config/trust-poker/<id>.env]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CAST="$ROOT/.tools/bin/cast"
NODE="$ROOT/.tools/bin/node"
ID="${1:-}"
[ -n "$ID" ] || { sed -n '3,6p' "${BASH_SOURCE[0]}"; exit 2; }
PLAYERS="${2:-3}"
FILE="${3:-$HOME/.config/trust-poker/$ID.env}"

[ -x "$CAST" ] && [ -x "$NODE" ] || { echo "cast/node not found: run 'make tools' first" >&2; exit 1; }
eval "$("$NODE" "$ROOT/scripts/lib/networks.mjs" env "$ID")"
[ "$NETWORK_TESTNET" = true ] || { echo "$NETWORK_ID is not a test network" >&2; exit 1; }
if [ -e "$FILE" ]; then
  echo "Refusing to overwrite existing $FILE (move or delete it first)." >&2
  exit 1
fi
umask 077
mkdir -p "$(dirname "$FILE")"
chmod 700 "$(dirname "$FILE")"

gen() { # name -> appends NAME_ADDRESS / NAME_PRIVATE_KEY
  local name="$1" json addr pk
  json="$("$CAST" wallet new --json)"
  addr="$(printf '%s' "$json" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["data"][0]["address"])')"
  pk="$(printf '%s' "$json" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["data"][0]["private_key"])')"
  printf '%s_ADDRESS=%s\n%s_PRIVATE_KEY=%s\n' "$name" "$addr" "$name" "$pk" >> "$FILE"
  printf '  %-10s %s\n' "$name" "$addr"
}

{
  echo "# Trust Poker — $NETWORK_NAME TESTNET keys. Never send real funds to these addresses."
  echo "# Generated $(date -u +%Y-%m-%dT%H:%M:%SZ) by scripts/new-testnet-keys.sh $NETWORK_ID"
  echo "NETWORK_ID=$NETWORK_ID"
  echo "# RPC_URL=<private endpoint>   optional; default: the profile's public RPC $NETWORK_RPC"
} > "$FILE"
chmod 600 "$FILE"

echo "Addresses on $NETWORK_NAME (chain id $NETWORK_CHAIN_ID):"
gen DEPLOYER
# Receives unreceivable penalties and lost frozen amounts (PROTOCOL §10.4). Testnet only: for anything of value
# replace TREASURY_ADDRESS with a wallet whose key never touches this machine.
gen TREASURY
for i in $(seq 1 "$PLAYERS"); do gen "PLAYER$i"; done
echo
echo "Fund them: gas ($NETWORK_GAS_SYMBOL) and dollars ($NETWORK_MONEY_SYMBOL) — $NETWORK_FAUCETS"
echo "Private keys were written to $FILE (permissions 600). Do not share this file."
