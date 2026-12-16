#!/usr/bin/env bash
# Installs pinned build tools (Foundry, Node) into ./.tools/bin (no system-wide changes).
# Versions and the dates they were checked: docs/ARCHITECTURE.md section 11.
# Hashes: node = official nodejs.org SHASUMS256.txt; foundry = trust-on-first-use, recorded
# 2026-11-30.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/.tools/bin"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$BIN"

FOUNDRY_VERSION="v1.10.1"
FOUNDRY_SHA256_LINUX_AMD64="577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc"
NODE_VERSION="v26.15.0"
NODE_SHA256_LINUX_X64="8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6"

os="$(uname -s)"; arch="$(uname -m)"
if [ "$os" != "Linux" ] || [ "$arch" != "x86_64" ]; then
  echo "Only linux-x86_64 hashes are pinned. Add hashes for $os-$arch to this script." >&2
  exit 1
fi

if [ "$("$BIN/forge" --version 2>/dev/null | head -1 | grep -oF "${FOUNDRY_VERSION#v}" || true)" != "${FOUNDRY_VERSION#v}" ]; then
  curl -sSL -o "$TMP/foundry.tgz" \
    "https://github.com/foundry-rs/foundry/releases/download/${FOUNDRY_VERSION}/foundry_${FOUNDRY_VERSION}_linux_amd64.tar.gz"
  echo "${FOUNDRY_SHA256_LINUX_AMD64}  $TMP/foundry.tgz" | sha256sum -c - >/dev/null
  tar -xzf "$TMP/foundry.tgz" -C "$BIN" forge cast anvil chisel
fi

if [ "$("$BIN/node" --version 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  curl -sSL -o "$TMP/node.tar.xz" "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz"
  echo "${NODE_SHA256_LINUX_X64}  $TMP/node.tar.xz" | sha256sum -c - >/dev/null
  rm -rf "$ROOT/.tools/node"; mkdir -p "$ROOT/.tools/node"
  tar -xJf "$TMP/node.tar.xz" -C "$ROOT/.tools/node" --strip-components=1
  for b in node npm npx; do ln -sf "../node/bin/$b" "$BIN/$b"; done
fi

"$BIN/forge" --version | head -1
"$BIN/node" --version
echo "Tools installed in $BIN. Use: export PATH=\"$BIN:\$PATH\""
