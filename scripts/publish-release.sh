#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Publishes the desktop release v<X.Y.Z> in the public build repository (docs/CLIENT.md §8,
# docs/DEPLOYMENT.md A9): the installers for Windows and Linux (macOS when built) with
# SHA256SUMS, release notes with direct download links and install steps, marked as the latest
# release. Then points the download table of the repository's README at it.
#
#   bash scripts/publish-release.sh v<X.Y.Z> [--run <id>] [--dir <folder>] [--dry-run]
#
# Installers: from the newest successful run of .github/workflows/release.yml for the tag's
# commit (scripts/lib/release-runs.mjs; --run <id> picks one), or with --dir from a local folder
# of collected installers (desktop/dist-release from `make desktop-release`; files missing there
# are left out).
# "What's new" in the notes: the body of the annotated tag (git tag -a v<X.Y.Z>: first line a
# title, then the Markdown under the notes' own "What's new" heading, so without a heading of its
# own); left out for a lightweight tag.
#
# Nothing is uploaded unless: the tag is pushed and v<app version> at its commit; the run built
# that commit; every file has an expected name and matches the SHA256SUMS of its build job; the
# public site plays on the same core; the release does not exist yet. --dry-run does all of that
# and prints the notes, but uploads nothing.
# Only build output leaves this machine: no sources, no keys.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"
SOURCE_REPO="russkiy78/trust-poker"
PUBLIC_REPO="russkiy78/trust-poker-beta"
SITE="https://russkiy78.github.io/trust-poker-beta"
RUNS="$ROOT/scripts/lib/release-runs.mjs"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

die() { echo "publish-release: $*" >&2; exit 1; }
say() { echo "publish-release: $*"; }
TAG="${1:-}"
[[ "$TAG" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] \
  || die "usage: scripts/publish-release.sh v<X.Y.Z> [--run <id>] [--dir <folder>] [--dry-run]"
shift
VERSION="${TAG#v}"
RUN="" DIR="" DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --run) RUN="${2:?--run needs a run id}"; shift ;;
    --dir) DIR="${2:?--dir needs a folder}"; shift ;;
    --dry-run) DRY=1 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done
[ -z "$RUN" ] || [ -z "$DIR" ] || die "--run and --dir exclude each other"
command -v gh >/dev/null || die "gh CLI not found"
gh auth status >/dev/null 2>&1 || die "gh is not logged in"
# JSON field from stdin: json <expression on x>
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const x=JSON.parse(s);const v=('"$1"');process.stdout.write(v==null?"":String(v))})'; }

# ---------------------------------------------------------------- 1. tag and version
COMMIT="$(git -C "$ROOT" rev-parse --verify --quiet "$TAG^{commit}")" \
  || die "no tag $TAG in this clone (git tag -a $TAG -m 'Trust Poker $VERSION' -m '<what is new>' && git push origin $TAG)"
REMOTE="$(git -C "$ROOT" ls-remote origin "refs/tags/$TAG" "refs/tags/$TAG^{}")"
REMOTE_COMMIT="$(awk -v t="refs/tags/$TAG^{}" '$2==t{print $1}' <<<"$REMOTE")"
[ -n "$REMOTE_COMMIT" ] || REMOTE_COMMIT="$(awk '{print $1; exit}' <<<"$REMOTE")"
[ "$REMOTE_COMMIT" = "$COMMIT" ] || die "tag $TAG is not pushed or differs on origin (local ${COMMIT:0:12}, origin ${REMOTE_COMMIT:0:12})"
AT_TAG() { git -C "$ROOT" show "$COMMIT:$1"; }
APP_VERSION="$(AT_TAG desktop/src-tauri/tauri.conf.json | json 'x.version')"
[ "$APP_VERSION" = "$VERSION" ] || die "the app version at $TAG is $APP_VERSION, not $VERSION (node desktop/scripts/version.mjs --set $VERSION, commit, tag again)"
SHORT="${COMMIT:0:12}"
WHATS_NEW=""
if [ "$(git -C "$ROOT" cat-file -t "$TAG")" = tag ]; then
  WHATS_NEW="$(git -C "$ROOT" tag -l --format='%(contents:body)' "$TAG")"
fi
say "$TAG = commit $SHORT, app version $VERSION$([ -n "$WHATS_NEW" ] && echo ", notes from the tag message" || echo ", no tag message")"

# ---------------------------------------------------------------- 2. installers
FILES="$WORK/files"
mkdir -p "$FILES"
if [ -n "$DIR" ]; then
  [ -d "$DIR" ] || die "--dir: $DIR is not a directory"
  if [ -f "$DIR/SHA256SUMS" ]; then (cd "$DIR" && sha256sum --check --strict --quiet SHA256SUMS) || die "$DIR does not match its SHA256SUMS"; fi
  find "$DIR" -maxdepth 1 -type f ! -name SHA256SUMS -exec cp -p {} "$FILES/" \;
  SOURCE="local folder $DIR"
else
  if [ -z "$RUN" ]; then
    # The newest finished run that can supply the release (scripts/lib/release-runs.mjs): a run
    # cancelled before its jobs started, such as the duplicate run of a re-pushed tag, is passed over.
    for id in $(gh run list -R "$SOURCE_REPO" --workflow release.yml --commit "$COMMIT" --limit 20 \
      --json databaseId,createdAt,status | json 'x.filter(r => r.status === "completed").sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(r => r.databaseId).join(" ")'); do
      if [ -z "$(gh run view "$id" -R "$SOURCE_REPO" --json status,jobs | node "$RUNS" problems)" ]; then RUN="$id"; break; fi
    done
    [ -n "$RUN" ] || die "no successful Release run for $SHORT yet (https://github.com/$SOURCE_REPO/actions/workflows/release.yml)"
  fi
  RUN_INFO="$(gh run view "$RUN" -R "$SOURCE_REPO" --json headSha,status,workflowName,url,jobs)"
  [ "$(json 'x.workflowName' <<<"$RUN_INFO")" = Release ] || die "run $RUN is not a Release run"
  [ "$(json 'x.headSha' <<<"$RUN_INFO")" = "$COMMIT" ] || die "run $RUN built $(json 'x.headSha' <<<"$RUN_INFO"), not $TAG ($COMMIT)"
  # Finished, with the version check and a build job succeeded and no job failed; a build job
  # cancelled by hand only leaves its installers out, the required installers are checked below.
  BAD="$(node "$RUNS" problems <<<"$RUN_INFO")"
  [ -z "$BAD" ] || die "run $RUN cannot supply the release ($BAD)"
  say "downloading the installers of run $RUN ($(json 'x.url' <<<"$RUN_INFO"))"
  gh run download "$RUN" -R "$SOURCE_REPO" --dir "$WORK/run" --pattern "trust-poker-$VERSION-*"
  for d in "$WORK"/run/*/; do
    [ -f "$d/SHA256SUMS" ] || die "artifact $(basename "$d") has no SHA256SUMS"
    (cd "$d" && sha256sum --check --strict --quiet SHA256SUMS) || die "artifact $(basename "$d") does not match its SHA256SUMS"
    find "$d" -maxdepth 1 -type f ! -name SHA256SUMS -exec cp -p {} "$FILES/" \;
  done
  SOURCE="run $RUN"
fi
# Download table order: system, file, label. The macOS builds are paused (release.yml): their files
# are taken when a run has them and are not required.
ROWS=(
  "windows-x64-setup.exe|**Windows** 10 or 11 (64-bit)|installer"
  "macos-arm64.dmg|**macOS** with Apple Silicon (M1 and newer)|disk image"
  "macos-x64.dmg|**macOS** with an Intel processor|disk image"
  "linux-x86_64.AppImage|**Linux**, any distribution (x86-64)|AppImage"
  "linux-amd64.deb|**Linux**: Debian, Ubuntu, Mint (x86-64)|.deb package"
)
ORDERED=()
for row in "${ROWS[@]}"; do
  f="trust-poker-$VERSION-${row%%|*}"
  if [ -f "$FILES/$f" ]; then ORDERED+=("$f"); else
    [ -n "$DIR" ] || [[ "$f" == *.dmg ]] || die "run $RUN has no $f"
    say "note: $f is not in ${DIR:-run $RUN} and is left out"
  fi
done
HAS_MAC=0
[[ " ${ORDERED[*]} " == *.dmg\ * ]] && HAS_MAC=1
[ "${#ORDERED[@]}" -gt 0 ] || die "no installers of version $VERSION found ($SOURCE)"
for f in "$FILES"/*; do
  printf '%s\n' "${ORDERED[@]}" | grep -qxF "$(basename "$f")" || die "unexpected file $(basename "$f") ($SOURCE)"
done
chmod 0755 "$FILES"/*.AppImage 2>/dev/null || true
(cd "$FILES" && sha256sum "${ORDERED[@]}" > SHA256SUMS)
cat "$FILES/SHA256SUMS"

# ---------------------------------------------------------------- 3. the site matches the build
# The beta network at the tag (networks/index.json) and its profile and deployment record.
NETWORK="$(AT_TAG networks/index.json | json 'x.beta')"
PROFILE="$(AT_TAG "networks/$NETWORK.json")"
NETWORK_NAME="$(printf '%s' "$PROFILE" | json 'x.name')"
EXPLORER="$(printf '%s' "$PROFILE" | json 'x.explorerUrl')"
GAS_SYMBOL="$(printf '%s' "$PROFILE" | json 'x.nativeCurrency.symbol')"
MONEY_SYMBOL="$(printf '%s' "$PROFILE" | json 'x.money.symbol')"
MONEY_FAUCETS="$(printf '%s' "$PROFILE" | json 'x.faucets.filter(f => f.asset === "money").map(f => f.url).join(", ") || "a faucet"')"
GAS_FAUCETS="$(printf '%s' "$PROFILE" | json 'x.faucets.filter(f => f.asset === "gas").map(f => f.url).join(", ") || "a faucet"')"
CORE="$(AT_TAG "contracts/deployments/$NETWORK.json" | json 'x.core')"
CHAIN="$(AT_TAG "contracts/deployments/$NETWORK.json" | json 'x.chainId')"
SITE_CORE="$(curl -fsSL --retry 3 "$SITE/config.json" | json 'x.deployment.core')"
[ "${SITE_CORE,,}" = "${CORE,,}" ] || die "the site plays on core $SITE_CORE, $TAG on $CORE: publish the site first (scripts/publish-beta.sh)"
say "site plays on core $CORE"
# The network with real money, once it has a deployment record at the tag (scripts/lib/networks.mjs).
REAL="$(AT_TAG networks/index.json | json 'x.real')"
if [ -n "$REAL" ] && ! git -C "$ROOT" cat-file -e "$COMMIT:contracts/deployments/$REAL.json" 2>/dev/null; then REAL=""; fi
REAL_CORE=""
if [ -n "$REAL" ]; then
  REAL_PROFILE="$(AT_TAG "networks/$REAL.json")"
  REAL_NAME="$(json 'x.name' <<<"$REAL_PROFILE")"
  REAL_EXPLORER="$(json 'x.explorerUrl' <<<"$REAL_PROFILE")"
  REAL_MONEY="$(json 'x.money.symbol' <<<"$REAL_PROFILE")"
  REAL_GAS="$(json 'x.nativeCurrency.symbol' <<<"$REAL_PROFILE")"
  REAL_CORE="$(AT_TAG "contracts/deployments/$REAL.json" | json 'x.core')"
  REAL_CHAIN="$(AT_TAG "contracts/deployments/$REAL.json" | json 'x.chainId')"
fi
SITE_REAL_CORE="$(curl -fsSL --retry 3 "$SITE/config.json" | json 'x.real && x.real.deployment.core')"
[ "${SITE_REAL_CORE,,}" = "${REAL_CORE,,}" ] || die "with real money the site plays on core ${SITE_REAL_CORE:-(none)}, $TAG on ${REAL_CORE:-(none)}: publish the site first (scripts/publish-beta.sh)"
[ -z "$REAL" ] || say "with real money the site plays on core $REAL_CORE"
gh release view "$TAG" -R "$PUBLIC_REPO" >/dev/null 2>&1 && die "release $TAG already exists in $PUBLIC_REPO"

# ---------------------------------------------------------------- 4. release notes
DL="https://github.com/$PUBLIC_REPO/releases/download/$TAG"
mb() { awk -v b="$(stat -c %s "$FILES/$1")" 'BEGIN { printf "%.1f MB", b / 1e6 }'; }
TABLE="| System | Download | Size |
|---|---|---|"
for row in "${ROWS[@]}"; do
  f="trust-poker-$VERSION-${row%%|*}"
  [ -f "$FILES/$f" ] || continue
  rest="${row#*|}"
  TABLE+="
| ${rest%%|*} | [$f]($DL/$f) (${rest#*|}) | $(mb "$f") |"
done
APPIMAGE="trust-poker-$VERSION-linux-x86_64.AppImage"
DEB="trust-poker-$VERSION-linux-amd64.deb"
EXE="trust-poker-$VERSION-windows-x64-setup.exe"
if [ "$HAS_MAC" = 1 ]; then
  MAC_DOWNLOAD='Which Mac do I have? Apple menu → **About This Mac**: "Chip: Apple M…" is Apple Silicon, "Processor: Intel" is Intel.'
  MAC_INSTALL='
**macOS.** Open the .dmg and drag **Trust Poker** into **Applications**. The app is not notarized by Apple during the beta, so macOS blocks the first start: open **System Settings → Privacy & Security**, scroll down to the message about Trust Poker and click **Open Anyway**, then confirm. (Or in Terminal: `xattr -dr com.apple.quarantine "/Applications/Trust Poker.app"`.)
'
  MAC_CHECK='- macOS: `shasum -a 256 <file>`
'
else
  MAC_DOWNLOAD="**macOS:** no desktop build for now; play in the browser at $SITE/"
  MAC_INSTALL=""
  MAC_CHECK=""
fi
BETA_NOTE="**Beta on $NETWORK_NAME.** You play with free test $MONEY_SYMBOL ($MONEY_FAUCETS) and pay the network's small fees in test $GAS_SYMBOL ($GAS_FAUCETS)."
REAL_ROW=""
if [ -n "$REAL" ]; then
  BETA_NOTE+=" The switch at the top of the app changes to real money on $REAL_NAME: there you play with $REAL_MONEY and pay the fees in $REAL_GAS."
  REAL_ROW="
| Network with real money | $REAL_NAME (chain $REAL_CHAIN) |
| Game contract there | [\`$REAL_CORE\`]($REAL_EXPLORER/address/$REAL_CORE) |"
else
  BETA_NOTE+=" Nothing here has monetary value."
fi
{
  cat <<EOF
**Trust Poker** is No-Limit Texas Hold'em that runs entirely on a blockchain: the cards are shuffled and dealt with cryptography and zero-knowledge proofs, so there is no server and no dealer to trust.

> $BETA_NOTE

No installation needed: you can also **play in the browser** at $SITE/

EOF
  if [ -n "$WHATS_NEW" ]; then printf '## What'"'"'s new\n\n%s\n\n' "$WHATS_NEW"; fi
  cat <<EOF
## Download

$TABLE

$MAC_DOWNLOAD

## Install

**Windows.** Run \`$EXE\`. It installs for your user only and needs no administrator rights. The installer is not signed during the beta, so Windows SmartScreen says "Windows protected your PC": click **More info**, then **Run anyway**. If Microsoft Edge WebView2 is missing, the installer downloads it.
$MAC_INSTALL
**Linux, AppImage.** Make the file executable and run it: \`chmod +x $APPIMAGE && ./$APPIMAGE\`.

**Linux, .deb.** \`sudo apt install ./$DEB\`, then start **Trust Poker** from the applications menu (or run \`trust-poker\`).

**Updating.** There is no automatic update yet: install the new version over the old one. The built-in wallet and settings stay on the computer (keep the wallet's backup file anyway).

## Requirements

- A desktop or laptop with a 64-bit processor and 8 GB of memory or more.
- Linux: glibc 2.39 or newer (Ubuntu 24.04, Debian 13, Fedora 40 or newer).

## Check the download (optional)

Compare the file's SHA-256 with [SHA256SUMS]($DL/SHA256SUMS):

- Linux: \`sha256sum -c SHA256SUMS --ignore-missing\`
$MAC_CHECK- Windows (PowerShell): \`Get-FileHash .\\$EXE\`

## About this build

| | |
|---|---|
| Version | $VERSION |
| Network | $NETWORK_NAME (chain $CHAIN) |
| Game contract | [\`$CORE\`]($EXPLORER/address/$CORE) |$REAL_ROW
| Source revision | \`$SHORT\` |

The "Source code" archives that GitHub adds below hold this build repository only, not the game's source code.
EOF
} > "$WORK/notes.md"

# ---------------------------------------------------------------- 5. publish
if [ "$DRY" = 1 ]; then
  echo "----- notes.md -----"; cat "$WORK/notes.md"; echo "--------------------"
  say "[dry-run] gh release create $TAG -R $PUBLIC_REPO --latest: ${ORDERED[*]} SHA256SUMS"
else
  (cd "$FILES" && gh release create "$TAG" -R "$PUBLIC_REPO" --target main --latest \
    --title "Trust Poker $VERSION (beta)" --notes-file "$WORK/notes.md" "${ORDERED[@]}" SHA256SUMS)
  say "released: https://github.com/$PUBLIC_REPO/releases/tag/$TAG"
fi

# ---------------------------------------------------------------- 6. README download table
git clone -q "https://github.com/$PUBLIC_REPO.git" "$WORK/repo"
README="$WORK/repo/README.md"
if ! grep -q '<!-- downloads:start -->' "$README" || ! grep -q '<!-- downloads:end -->' "$README"; then
  say "note: README.md of $PUBLIC_REPO has no <!-- downloads:start/end --> markers; download table not updated"
  exit 0
fi
{
  # The current release only: earlier builds play on retired cores.
  echo "**Desktop app $VERSION** ([release notes](https://github.com/$PUBLIC_REPO/releases/tag/$TAG)):"
  echo
  echo "$TABLE"
} > "$WORK/block.md"
node - "$README" "$WORK/block.md" <<'JS'
const fs = require('node:fs');
const [readme, block] = process.argv.slice(2);
const s = fs.readFileSync(readme, 'utf8');
const re = /(<!-- downloads:start -->\n)[\s\S]*?(\n<!-- downloads:end -->)/;
fs.writeFileSync(readme, s.replace(re, (_, a, b) => a + fs.readFileSync(block, 'utf8').trimEnd() + b));
JS
git -C "$WORK/repo" add README.md
if git -C "$WORK/repo" diff --cached --quiet; then
  say "README.md unchanged"
elif [ "$DRY" = 1 ]; then
  git -C "$WORK/repo" --no-pager diff --cached
  say "[dry-run] git push $PUBLIC_REPO main (README.md)"
else
  git -C "$WORK/repo" -c user.name="trust-poker-release" -c user.email="noreply@users.noreply.github.com" \
    commit -q -m "readme: downloads of $TAG"
  git -C "$WORK/repo" push -q "git@github.com:$PUBLIC_REPO.git" HEAD:main
  say "README.md download table points at $TAG"
fi
say "done"
