#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Publishes the Trust Poker beta to the public build-only repository (docs/CLIENT.md §8).
#
#   bash scripts/publish-beta.sh [--dry-run] [--placeholder] [--network <id>]
#
# Steps:
#   1. Web app: builds app/ from a clean export of HEAD and writes dist/config.json for the app's
#      default network (networks/index.json "beta", override with --network <id>) and, once it is
#      deployed, its network with real money ("real"), from their profiles and deployment records
#      (contracts/deployments/<id>.json, <id>-names.json; scripts/lib/networks.mjs). --placeholder
#      publishes a holding page instead.
#   2. Site: replaces site/ in the public repository with the build, writes the Pages workflow
#      (scripts/publish/pages.yml), commits and pushes; the repository's Pages workflow deploys.
#
# Desktop installers are released separately: scripts/publish-release.sh v<X.Y.Z>.
#
# --dry-run builds everything locally and prints what would be uploaded or pushed. The app is
# always built from the committed HEAD.
# Only public build output leaves this machine: no keys, no sources.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"
PUBLIC_REPO="russkiy78/trust-poker-beta"
NETWORKS="$ROOT/scripts/lib/networks.mjs"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

DRY=0 PLACEHOLDER=0 NETWORK=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --placeholder) PLACEHOLDER=1 ;;
    --network) NETWORK="${2:?--network needs a profile id}"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
die() { echo "publish-beta: $*" >&2; exit 1; }

[ -n "$NETWORK" ] || NETWORK="$(node "$NETWORKS" beta)"
NETWORK_NAME="$(node -p "require('$ROOT/networks/$NETWORK.json').name")" || die "unknown network $NETWORK"
REAL="$(node "$NETWORKS" real)"
echo "network: $NETWORK ($NETWORK_NAME); real money: ${REAL:-not deployed, the app has test money only}"
COMMIT="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
# Version shown in the app: X.Y of the desktop app, patch = commits in HEAD (docs/CLIENT.md §8).
VERSION="$(node "$ROOT/desktop/scripts/version.mjs" --web)"
# Protocol version of the built commit, for the site's commit message.
PROTOCOL="$(git -C "$ROOT" show HEAD:docs/PROTOCOL.md | sed -n '1s/.* v\([0-9][0-9.]*\)$/\1/p')"
[ -n "$PROTOCOL" ] || die "no version in the first line of docs/PROTOCOL.md"
# The app is built from HEAD, so uncommitted edits are never published; say so if there are any.
if [ "$PLACEHOLDER" = 0 ] && [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no -- app client desktop/adapter)" ]; then
  echo "publish-beta: note: uncommitted changes in app/, client/ or desktop/adapter are NOT published (building HEAD $COMMIT)"
fi

# ---------------------------------------------------------------- 1. web app
SITE="$WORK/site"
mkdir -p "$SITE"
if [ "$PLACEHOLDER" = 1 ]; then
  cat > "$SITE/index.html" <<'HTML'
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trust Poker beta</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1512;color:#e8efe9;font:16px/1.5 system-ui,sans-serif}main{max-width:36rem;padding:2rem}h1{margin:0 0 .5rem}p{color:#a9b8ad}</style>
</head><body><main><h1>Trust Poker beta</h1><p>Fully on-chain No-Limit Hold'em on __NETWORK__. The client will appear here soon.</p></main></body></html>
HTML
  sed -i "s/__NETWORK__/$NETWORK_NAME/" "$SITE/index.html"
else
  # config.json first: it fails early if the network has no (current) deployment record.
  node "$NETWORKS" config "$NETWORK" --commit "$COMMIT" --version "$VERSION" > "$WORK/config.json" \
    || die "cannot build config.json for $NETWORK (deploy first with scripts/deploy-network.sh $NETWORK --yes, or use --placeholder)"
  # Build from a clean export of the committed HEAD (not the working tree): reproducible, and
  # no interference with npm runs in the working copy.
  SRC="$WORK/src"
  mkdir -p "$SRC"
  git -C "$ROOT" archive HEAD app client desktop/adapter | tar -x -C "$SRC"
  (cd "$SRC/client/core" && npm ci --no-audit --no-fund >/dev/null)
  (cd "$SRC/app" && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null)
  cp -a "$SRC/app/dist/." "$SITE/"
  cp "$WORK/config.json" "$SITE/config.json"
fi
touch "$SITE/.nojekyll"
echo "site: $(du -sh "$SITE" | cut -f1) ($(find "$SITE" -type f | wc -l) files)"

# ---------------------------------------------------------------- 2. push the site
git clone -q "https://github.com/$PUBLIC_REPO.git" "$WORK/repo"
rm -rf "$WORK/repo/site"
cp -a "$SITE" "$WORK/repo/site"
mkdir -p "$WORK/repo/.github/workflows"
cp "$ROOT/scripts/publish/pages.yml" "$WORK/repo/.github/workflows/pages.yml"
git -C "$WORK/repo" add -A
if git -C "$WORK/repo" diff --cached --quiet; then
  echo "site: unchanged"
else
  git -C "$WORK/repo" -c user.name="trust-poker-release" -c user.email="noreply@users.noreply.github.com" \
    commit -q -m "site: v$VERSION, build $COMMIT, protocol v$PROTOCOL$([ "$PLACEHOLDER" = 1 ] && echo ' (placeholder)')"
  git -C "$WORK/repo" diff --stat HEAD~1 | tail -1
  if [ "$DRY" = 1 ]; then echo "[dry-run] git push $PUBLIC_REPO main"; else
    git -C "$WORK/repo" push -q "git@github.com:$PUBLIC_REPO.git" HEAD:main
    echo "site: pushed; Pages workflow: https://github.com/$PUBLIC_REPO/actions"
  fi
fi

echo "done"
