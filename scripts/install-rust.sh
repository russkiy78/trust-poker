#!/usr/bin/env bash
# Installs a pinned Rust toolchain into ./.tools (no system-wide changes) for the
# Tauri desktop build, plus the Windows target and cargo-xwin for cross-compiling.
# Sources (versions and check dates: docs/ARCHITECTURE.md section 11): https://rustup.rs (official
# installer), https://static.rust-lang.org/dist/channel-rust-stable.toml (latest stable Rust),
# https://crates.io/api/v1/crates/cargo-xwin (latest stable cargo-xwin),
# https://v2.tauri.app/distribute/windows-installer/ (cargo-xwin, target).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUST_VERSION="1.100.1"
CARGO_XWIN_VERSION="0.24.2"
export RUSTUP_HOME="$ROOT/.tools/rustup"
export CARGO_HOME="$ROOT/.tools/cargo"
mkdir -p "$RUSTUP_HOME" "$CARGO_HOME"

if [ ! -x "$CARGO_HOME/bin/rustup" ]; then
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o "$TMP/rustup-init.sh"
  sh "$TMP/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain "$RUST_VERSION"
fi
"$CARGO_HOME/bin/rustup" toolchain install "$RUST_VERSION" --profile minimal
"$CARGO_HOME/bin/rustup" default "$RUST_VERSION"
"$CARGO_HOME/bin/rustup" target add x86_64-pc-windows-msvc
if [ "$("$CARGO_HOME/bin/cargo-xwin" --version 2>/dev/null | awk '{print $NF}')" != "$CARGO_XWIN_VERSION" ]; then
  "$CARGO_HOME/bin/cargo" install --locked cargo-xwin --version "$CARGO_XWIN_VERSION"
fi

# Expose the tools next to the other pinned tools.
for b in rustup cargo rustc cargo-xwin; do ln -sf "../cargo/bin/$b" "$ROOT/.tools/bin/$b"; done
"$ROOT/.tools/bin/rustc" --version
"$ROOT/.tools/bin/cargo" xwin --version
echo "Rust installed. Use: export RUSTUP_HOME=$RUSTUP_HOME CARGO_HOME=$CARGO_HOME PATH=$ROOT/.tools/bin:\$PATH"
