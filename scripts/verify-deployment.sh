#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Proves that a deployment's code was compiled from the commit its record names, and publishes
# the sources on Sourcify and the network's explorer. See docs/DEPLOYMENT.md A8.
#
#   bash scripts/verify-deployment.sh <id>               compare, publish, write the result into the record
#   bash scripts/verify-deployment.sh <id> --check-only  compare only: nothing is published or written
#
# Options: --names          the nickname registry's record contracts/deployments/<id>-names.json
#          --record <file>  a record other than contracts/deployments/<id>.json (e.g. <id>-vN.json)
#          --rpc-url <url>  an RPC other than the profile's (e.g. the rehearsal node)
#
# The record's commit (source.commit; a record made from a dirty tree is refused) is checked out
# into a temporary git worktree with its submodules and built with its own foundry.toml. Every
# recorded contract's creation code (transaction input) and runtime code (at its address) must
# equal that build's, metadata hash included (contracts/script/net/verify-deployment.mjs). The
# registry's record names its commit (`commit`) and lists no transaction: its creation is looked up
# on chain from `deployer`, `startBlock` and `registry`.
#
# Publishing makes the contract sources public. Sourcify needs no key. The explorer is reached
# through Etherscan API v2 and needs ETHERSCAN_API_KEY: from the environment, or from
# ~/.config/trust-poker/etherscan.env (override with ETHERSCAN_ENV_FILE), never from the repo.
# Either publisher is used only if it lists the chain when the script runs.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/.tools/bin"
NODE="$BIN/node"

ID="${1:-}"
[ -n "$ID" ] && [[ "$ID" != --* ]] || { sed -n '3,23p' "${BASH_SOURCE[0]}"; exit 2; }
shift
CHECK_ONLY=false
NAMES=false
RECORD=""
RPC_OVERRIDE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check-only) CHECK_ONLY=true ;;
    --names) NAMES=true ;;
    --record) RECORD="${2:?--record needs a file}"; shift ;;
    --rpc-url) RPC_OVERRIDE="${2:?--rpc-url needs a url}"; shift ;;
    -h|--help) sed -n '3,23p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "verify-deployment: $*" >&2; exit 1; }
say() { echo "== $*"; }
[ -x "$NODE" ] || die "$NODE missing: run 'make tools'"
PROFILE_ENV="$("$NODE" "$ROOT/scripts/lib/networks.mjs" env "$ID")" || die "no valid profile networks/$ID.json"
eval "$PROFILE_ENV"
FORGE="$BIN/forge"
[ -x "$FORGE" ] || die "$FORGE missing: run 'make tools'"
RPC="${RPC_OVERRIDE:-$NETWORK_RPC}"
# Not `$([ "$NAMES" = true ] && echo -names)`: an assignment takes the exit status of its command
# substitution, so without --names `set -e` would end the script here without a message.
SUFFIX=""
[ "$NAMES" = false ] || SUFFIX="-names"
DEFAULT_RECORD="$ROOT/contracts/deployments/$NETWORK_ID$SUFFIX.json"
RECORD="$(realpath "${RECORD:-$DEFAULT_RECORD}")"
[ -f "$RECORD" ] || die "$RECORD not found"

if [ "$NAMES" = true ]; then
  # deploy-names.sh refuses uncommitted registry sources and records the commit abbreviated.
  SHORT="$("$NODE" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).commit ?? "")' "$RECORD")"
  [[ "$SHORT" =~ ^[0-9a-f]{7,40}$ ]] || die "$RECORD names no commit"
  COMMIT="$(git -C "$ROOT" rev-parse --verify --quiet "$SHORT^{commit}")" || die "commit $SHORT is not in this repository (git fetch)"
else
  read -r COMMIT DIRTY < <("$NODE" -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(r.source?.commit ?? "", String(r.source?.dirty))' "$RECORD")
  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "$RECORD names no source commit"
  [ "$DIRTY" = false ] || die "$RECORD was deployed from a tree with uncommitted changes: its sources are not in any commit"
  git -C "$ROOT" cat-file -e "$COMMIT^{commit}" 2>/dev/null || die "commit $COMMIT is not in this repository (git fetch)"
fi

if [ "$CHECK_ONLY" = false ]; then
  if [ -z "${ETHERSCAN_API_KEY:-}" ]; then
    KEY_FILE="${ETHERSCAN_ENV_FILE:-$HOME/.config/trust-poker/etherscan.env}"
    if [ -f "$KEY_FILE" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$KEY_FILE"
      set +a
    fi
  fi
  [ -n "${ETHERSCAN_API_KEY:-}" ] && export ETHERSCAN_API_KEY || echo "note: no ETHERSCAN_API_KEY: the explorer is skipped, Sourcify only" >&2
fi

WORK="$(mktemp -d)"
SRC="$WORK/src"
cleanup() {
  git -C "$ROOT" worktree remove --force "$SRC" >/dev/null 2>&1 || true
  git -C "$ROOT" worktree prune >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

say "checking out $COMMIT into a temporary worktree"
git -C "$ROOT" worktree add --quiet --detach "$SRC" "$COMMIT"
# Submodules come from the URLs in git config: this clone's own modules when set up so, else GitHub.
git -C "$SRC" -c protocol.file.allow=always submodule --quiet update --init --recursive
say "building contracts/ of $COMMIT ($("$FORGE" --version | head -1))"
(cd "$SRC/contracts" && "$FORGE" build --skip test --skip script >/dev/null 2>"$WORK/build.log") \
  || { cat "$WORK/build.log" >&2; die "build of $COMMIT failed"; }

"$NODE" "$ROOT/contracts/script/net/verify-deployment.mjs" --record "$RECORD" --src "$SRC/contracts" \
  --rpc-url "$RPC" --chain-id "$NETWORK_CHAIN_ID" --forge "$FORGE" \
  --names "$NAMES" --commit "$COMMIT" --explorer "$NETWORK_EXPLORER" \
  --check-only "$CHECK_ONLY" --write "$([ "$CHECK_ONLY" = true ] && echo false || echo true)"
