#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Deploys Trust Poker to a network described by networks/<id>.json. See docs/DEPLOYMENT.md.
#
#   bash scripts/deploy-network.sh <id>             dry run: checks, fees, balance, simulation only
#   bash scripts/deploy-network.sh <id> --yes       broadcast, record deployments/<id>.json, check,
#                                                   publish the sources (scripts/verify-deployment.sh)
#   bash scripts/deploy-network.sh <id> --check     post-deploy checks of the existing record and its
#                                                   bytecode against the record's commit (read-only)
#   bash scripts/deploy-network.sh <id> --rehearse  full run against a local node with the chain id
#
# Options: --real-money   required with --yes on a network whose profile is not a test network: the
#                         deployment costs real gas and players will bring real money to it
#          --fork         with --rehearse: the local node is a copy (fork) of the network at its latest
#                         block, with the real dollar token and precompiles; nothing reaches the network
#          --allow-dirty  broadcast although contracts/ has uncommitted changes
#
# Everything network-specific comes from the profile: chain id, public RPC, explorer, gas token,
# the dollar token the bank is bound to, the fee policy (fees.minMaxFeePerGasWei,
# fees.priorityFeeWei) and the hardfork of the local rehearsal (tooling.hardfork).
# The network must have the EIP-2537 BLS12-381 precompiles (the shuffle verifier's constructor uses
# them on chain; CheckDeployment recomputes its commitment key).
#
# Environment file (default ~/.config/trust-poker/<id>.env, override with NETWORK_ENV_FILE),
# written by scripts/new-keys.sh <id>: DEPLOYER_PRIVATE_KEY, DEPLOYER_ADDRESS, optional
# RPC_URL (a private endpoint; never written into the record).
# The key is exported to forge through the environment only; it is never printed and never put
# on a command line. Fee overrides: TIP_WEI, MAX_FEE_WEI.
#
# The rehearsal starts anvil with the profile's chain id and hardfork and places the code of
# contracts/src/dev/TestDollar.sol at the dollar token's address, so the smoke players can mint
# test dollars. With --fork the token is the network's own: the smoke is simulated, as after a real
# deployment.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS="$ROOT/contracts"
BIN="$ROOT/.tools/bin"
NODE="$BIN/node"

ID="${1:-}"
[ -n "$ID" ] && [[ "$ID" != --* ]] || { sed -n '3,34p' "${BASH_SOURCE[0]}"; exit 2; }
shift
MODE=dry
ALLOW_DIRTY=0
REAL_MONEY=0
FORK=0
for a in "$@"; do
  case "$a" in
    --yes) MODE=broadcast ;;
    --check) MODE=check ;;
    --rehearse) MODE=rehearse ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --real-money) REAL_MONEY=1 ;;
    --fork) FORK=1 ;;
    -h|--help) sed -n '3,34p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $a" >&2; exit 2 ;;
  esac
done

die() { echo "deploy-network: $*" >&2; exit 1; }
say() { echo "== $*"; }
[ -x "$NODE" ] || die "$NODE missing: run 'make tools'"
PROFILE_ENV="$("$NODE" "$ROOT/scripts/lib/networks.mjs" env "$ID")" || die "no valid profile networks/$ID.json"
eval "$PROFILE_ENV"
[ "$NETWORK_ID" != anvil ] || die "the local anvil uses contracts/script/Deploy.s.sol (web/scripts/dev.sh)"
if [ "$NETWORK_TESTNET" != true ] && [ "$MODE" = broadcast ] && [ "$REAL_MONEY" != 1 ]; then
  die "$NETWORK_NAME is a network with real money: add --real-money to --yes to deploy there"
fi
[ "$FORK" = 0 ] || [ "$MODE" = rehearse ] || die "--fork is an option of --rehearse"
[ -n "$NETWORK_MONEY_TOKEN" ] || die "networks/$ID.json names no dollar token (money.token)"
CHAIN_ID="$NETWORK_CHAIN_ID"

FORGE="$BIN/forge" CAST="$BIN/cast" ANVIL="$BIN/anvil"
for t in "$FORGE" "$CAST"; do [ -x "$t" ] || die "$t missing: run 'make tools'"; done
[ "$MODE" != rehearse ] || [ -x "$ANVIL" ] || die "$ANVIL missing: run 'make tools'"
TOOL="$("$FORGE" --version | head -1)"

# Deployment numbers (contracts/deployments/plasma-testnet.json): the 14 transactions use about
# 41.5M gas, the largest 4.6M; forge sends them one after another with a gas limit of the
# estimate x 1.3. The balance check requires GAS_BUDGET x maxFeePerGas, which covers the gas
# already spent plus the limit of any next transaction; the cost estimate uses EXPECTED_GAS.
GAS_BUDGET=50000000
EXPECTED_GAS=42000000
REHEARSAL_PORT="${REHEARSAL_PORT:-8547}"
ANVIL_MNEMONIC="test test test test test test test test test test test junk"

# Amounts of the gas token can exceed 64-bit shell integers: format and compare in node.
amount() { "$NODE" -e 'const [w,d,s]=process.argv.slice(1); const v=BigInt(w), D=BigInt(d), p=D<6n?D:6n; const x=v/10n**(D-p); console.log(`${x/10n**p}${p?"."+(x%10n**p).toString().padStart(Number(p),"0"):""} ${s}`)' "$1" "$NETWORK_GAS_DECIMALS" "$NETWORK_GAS_SYMBOL"; }
below() { [ "$("$NODE" -e 'console.log(BigInt(process.argv[1]) < BigInt(process.argv[2]))' "$1" "$2")" = true ]; }
mul() { "$NODE" -e 'console.log((BigInt(process.argv[1]) * BigInt(process.argv[2])).toString())' "$1" "$2"; }
maxi() { "$NODE" -e 'const [a,b]=process.argv.slice(1).map(BigInt); console.log((a>b?a:b).toString())' "$1" "$2"; }
add() { "$NODE" -e 'console.log((BigInt(process.argv[1]) + BigInt(process.argv[2])).toString())' "$1" "$2"; }

# ------------------------------------------------------------------ accounts and RPC
ANVIL_PID=""
LOG=""
cleanup() {
  local rc=$?
  [ -z "$ANVIL_PID" ] || kill "$ANVIL_PID" 2>/dev/null || true
  if [ -n "$LOG" ]; then
    if [ "$rc" -eq 0 ]; then rm -rf "$LOG"; else echo "rehearsal node log and broadcast logs kept in $LOG" >&2; fi
  fi
}
trap cleanup EXIT

SMOKE_MINT=false
if [ "$MODE" = rehearse ]; then
  RPC="http://127.0.0.1:$REHEARSAL_PORT"
  RECORD_NAME="$NETWORK_ID-rehearsal"
  [ "$FORK" = 0 ] || RECORD_NAME="$NETWORK_ID-fork-rehearsal"
  RECORD_RPC="$RPC"
  RECORD_NETWORK="$NETWORK_NAME rehearsal (local anvil$([ "$FORK" = 0 ] || echo " fork"))"
  LOG="$(mktemp -d)"
  export FOUNDRY_BROADCAST="$LOG/broadcast"   # keep the real broadcast log untouched
  FORK_ARGS=()
  [ "$FORK" = 0 ] || FORK_ARGS=(--fork-url "$NETWORK_RPC")
  say "starting anvil --hardfork $NETWORK_HARDFORK --chain-id $CHAIN_ID ${FORK_ARGS[*]} on port $REHEARSAL_PORT"
  "$ANVIL" --hardfork "$NETWORK_HARDFORK" --chain-id "$CHAIN_ID" "${FORK_ARGS[@]}" --port "$REHEARSAL_PORT" >"$LOG/anvil.log" 2>&1 &
  ANVIL_PID=$!
  for _ in $(seq 1 50); do "$CAST" chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.2; done
  # Public dev account 0 of the well-known anvil mnemonic: never a secret.
  DEPLOYER_PRIVATE_KEY="$("$CAST" wallet private-key --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index 0)"
  DEPLOYER_ADDRESS="$("$CAST" wallet address --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index 0)"
  export DEPLOYER_PRIVATE_KEY DEPLOYER_ADDRESS
  (cd "$CONTRACTS" && "$FORGE" build >/dev/null)
  if [ "$FORK" = 0 ]; then
    say "placing TestDollar code at the dollar token $NETWORK_MONEY_TOKEN (rehearsal only)"
    CODE="$(cd "$CONTRACTS" && "$FORGE" inspect src/dev/TestDollar.sol:TestDollar deployedBytecode)"
    "$CAST" rpc --rpc-url "$RPC" anvil_setCode "$NETWORK_MONEY_TOKEN" "$CODE" >/dev/null
    SMOKE_MINT=true
  fi
else
  ENV_FILE="${NETWORK_ENV_FILE:-$HOME/.config/trust-poker/$NETWORK_ID.env}"
  [ -f "$ENV_FILE" ] || die "$ENV_FILE not found (scripts/new-keys.sh $NETWORK_ID writes it)"
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  RPC="${RPC_URL:-$NETWORK_RPC}"
  RECORD_NAME="$NETWORK_ID"
  RECORD_RPC="$NETWORK_RPC"   # the committed record names the public endpoint, never RPC_URL (may hold an API key)
  RECORD_NETWORK="$NETWORK_NAME"
  if [ "$MODE" != check ]; then
    [[ "${DEPLOYER_PRIVATE_KEY:-}" =~ ^(0x)?[0-9a-fA-F]{64}$ ]] || die "DEPLOYER_PRIVATE_KEY missing or malformed in $ENV_FILE"
    [[ "${DEPLOYER_ADDRESS:-}" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "DEPLOYER_ADDRESS missing or malformed in $ENV_FILE"
    [[ "$DEPLOYER_PRIVATE_KEY" == 0x* ]] || DEPLOYER_PRIVATE_KEY="0x$DEPLOYER_PRIVATE_KEY"
    export DEPLOYER_PRIVATE_KEY DEPLOYER_ADDRESS
  fi
fi
export NETWORK_ID NETWORK_TESTNET
# DeployNetwork.s.sol accepts a network with real money only from this script, which has asked for
# --real-money before any broadcast.
export NETWORK_REAL_MONEY="$([ "$NETWORK_TESTNET" = true ] && echo false || echo true)"
export EXPECT_CHAIN_ID="$CHAIN_ID" MONEY_TOKEN="$NETWORK_MONEY_TOKEN"
RECORD_REL="deployments/$RECORD_NAME.json"
RECORD="$CONTRACTS/$RECORD_REL"

GOT_CHAIN="$("$CAST" chain-id --rpc-url "$RPC")" || die "RPC $RPC unreachable"
[ "$GOT_CHAIN" = "$CHAIN_ID" ] || die "RPC $RPC reports chain id $GOT_CHAIN, expected $CHAIN_ID"
say "$NETWORK_NAME: RPC $RPC (chain id $GOT_CHAIN), block $("$CAST" block-number --rpc-url "$RPC")"
[ "$("$CAST" code "$NETWORK_MONEY_TOKEN" --rpc-url "$RPC")" != 0x ] || die "the dollar token $NETWORK_MONEY_TOKEN has no code on $RPC"
say "dollar token $NETWORK_MONEY_TOKEN: $("$CAST" call "$NETWORK_MONEY_TOKEN" 'symbol()(string)' --rpc-url "$RPC"), $("$CAST" call "$NETWORK_MONEY_TOKEN" 'decimals()(uint8)' --rpc-url "$RPC") decimals"

# ------------------------------------------------------------------ post-deploy checks
run_checks() { # $1 = smoke mode: simulate | broadcast
  local extra=()
  if [ "$1" = broadcast ]; then
    [ "$MODE" = rehearse ] || die "smoke transactions are for the local rehearsal only"
    extra=(--broadcast --slow --with-gas-price "$MAX_FEE" --priority-gas-price "$TIP")
  fi
  say "post-deploy checks ($1 smoke)"
  # The smoke's hand keys carry real Σ proofs, computed inside the script (fixed test secrets).
  (cd "$CONTRACTS" && DEPLOYMENT="$RECORD_REL" SMOKE_JOIN=true EXPECT_MONEY_TOKEN="$NETWORK_MONEY_TOKEN" \
    SMOKE_BROADCAST="$([ "$1" = broadcast ] && echo true || echo false)" SMOKE_MINT="$SMOKE_MINT" \
    MONEY_SHARES_NATIVE="$NETWORK_MONEY_SHARES_NATIVE" \
    "$FORGE" script script/CheckDeployment.s.sol:CheckDeployment --rpc-url "$RPC" "${extra[@]}")
}

# Source verification (docs/DEPLOYMENT.md A8): the code at the recorded addresses must be the build
# of the record's commit. $1 = --check-only, or empty to publish the sources and record the result.
verify_sources() {
  local dirty
  dirty="$("$NODE" -e 'console.log(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).source?.dirty))' "$RECORD")"
  if [ "$dirty" != false ]; then
    echo "note: $RECORD_REL was deployed from uncommitted sources: no source verification" >&2
    return 0
  fi
  bash "$ROOT/scripts/verify-deployment.sh" "$NETWORK_ID" --record "$RECORD" --rpc-url "$RPC" "$@"
}

if [ "$MODE" = check ]; then
  [ -f "$RECORD" ] || die "$RECORD not found"
  run_checks simulate
  verify_sources --check-only
  say "checks passed"
  exit 0
fi

# ------------------------------------------------------------------ fees and balance
BASE_FEE="$("$CAST" base-fee --rpc-url "$RPC")"
TIP="${TIP_WEI:-$NETWORK_PRIORITY_FEE_WEI}"
if [ -n "${MAX_FEE_WEI:-}" ]; then
  MAX_FEE="$MAX_FEE_WEI"
else
  MAX_FEE="$(add "$(maxi "$(mul 2 "$BASE_FEE")" "$NETWORK_MIN_MAX_FEE_WEI")" "$TIP")"
fi
if below "$MAX_FEE" "$NETWORK_MIN_MAX_FEE_WEI"; then die "maxFeePerGas $MAX_FEE is below the network's floor $NETWORK_MIN_MAX_FEE_WEI"; fi
if below "$MAX_FEE" "$(add "$BASE_FEE" "$TIP")"; then die "maxFeePerGas $MAX_FEE is below base fee + tip"; fi
BALANCE="$("$CAST" balance "$DEPLOYER_ADDRESS" --rpc-url "$RPC")"
NEED="$(mul "$GAS_BUDGET" "$MAX_FEE")"
say "deployer $DEPLOYER_ADDRESS, nonce $("$CAST" nonce "$DEPLOYER_ADDRESS" --rpc-url "$RPC"), balance $(amount "$BALANCE")"
say "fees: base $BASE_FEE wei, maxFeePerGas $MAX_FEE wei, tip $TIP wei"
say "expected cost: about $(amount "$(mul "$EXPECTED_GAS" "$(add "$BASE_FEE" "$TIP")")") ($EXPECTED_GAS gas at base fee + tip)"
if below "$BALANCE" "$NEED"; then
  [ "$MODE" = dry ] || die "balance below $(amount "$NEED") (budget x maxFeePerGas); fund $DEPLOYER_ADDRESS ($NETWORK_GAS_FAUCETS)"
  echo "warning: balance below $(amount "$NEED") (budget x maxFeePerGas); fund the deployer before --yes ($NETWORK_GAS_FAUCETS)" >&2
fi

DEPLOY=("$FORGE" script script/DeployNetwork.s.sol:DeployNetwork --rpc-url "$RPC"
  --with-gas-price "$MAX_FEE" --priority-gas-price "$TIP")

if [ "$MODE" = dry ]; then
  say "dry run: simulation only, nothing is sent (use --yes$([ "$NETWORK_TESTNET" = true ] || echo " --real-money") to broadcast)"
  (cd "$CONTRACTS" && "${DEPLOY[@]}")
  exit 0
fi

# ------------------------------------------------------------------ broadcast
if [ "$MODE" = broadcast ]; then
  [ ! -e "$RECORD" ] || die "$RECORD exists: this would replace a live deployment record; git mv it to $NETWORK_ID-vN.json first"
  DIRTY_FILES="$(git -C "$ROOT" status --porcelain -- contracts ':!contracts/deployments')"
  if [ -n "$DIRTY_FILES" ] && [ "$ALLOW_DIRTY" != 1 ]; then
    echo "$DIRTY_FILES" >&2
    die "contracts/ has uncommitted changes; commit first or pass --allow-dirty"
  fi
fi
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
DIRTY="$([ -n "$(git -C "$ROOT" status --porcelain -- contracts ':!contracts/deployments')" ] && echo true || echo false)"

say "deploying (broadcast to $RPC)"
(cd "$CONTRACTS" && "${DEPLOY[@]}" --broadcast --slow)

LOG_DIR="${FOUNDRY_BROADCAST:-$CONTRACTS/broadcast}"
"$NODE" "$CONTRACTS/script/net/record-deployment.mjs" \
  --broadcast "$LOG_DIR/DeployNetwork.s.sol/$CHAIN_ID/run-latest.json" --out "$RECORD" \
  --network-id "$NETWORK_ID" --network "$RECORD_NETWORK" --rpc-url "$RECORD_RPC" --explorer "$NETWORK_EXPLORER" \
  --gas-symbol "$NETWORK_GAS_SYMBOL" --gas-decimals "$NETWORK_GAS_DECIMALS" \
  --commit "$COMMIT" --dirty "$DIRTY" --tool "$TOOL"

if [ "$MODE" = rehearse ] && [ "$FORK" = 1 ]; then
  run_checks simulate
  verify_sources --check-only
elif [ "$MODE" = rehearse ]; then
  run_checks broadcast
  say "smoke transactions on the rehearsal node (gas used)"
  "$NODE" -e '
    const log = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    log.transactions.forEach((t, i) => console.log(`  ${(t.function ?? t.transactionType).split("(")[0].padEnd(12)} ${BigInt(log.receipts[i].gasUsed)}`));
  ' "$LOG_DIR/CheckDeployment.s.sol/$CHAIN_ID/run-latest.json"
  run_checks simulate
  verify_sources --check-only
else
  run_checks simulate
  # Explorers index new contracts with a delay; forge retries, and a rerun is always possible.
  verify_sources || echo "warning: source verification incomplete; rerun scripts/verify-deployment.sh $NETWORK_ID" >&2
  say "done: commit contracts/$RECORD_REL"
fi
