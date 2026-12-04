# Trust Poker — top-level commands. Tools are pinned in .tools/bin (make tools).
SHELL := /bin/bash
export PATH := $(CURDIR)/.tools/bin:$(PATH)

.PHONY: help tools rust desktop-deps desktop desktop-windows desktop-release desktop-test deps build dev test test-contracts test-core \
        snapshot fmt clean

help:
	@echo "make tools          install pinned Foundry and Node into .tools/bin"
	@echo "make rust           pinned Rust toolchain + Windows target + cargo-xwin into .tools"
	@echo "make desktop-deps   system packages for the Tauri desktop build (asks for sudo)"
	@echo "make desktop        build app/dist, then the Linux desktop bundles (AppImage, deb)"
	@echo "make desktop-windows  build app/dist, then the Windows NSIS installer (cross-compiled)"
	@echo "make desktop-release  both of the above, installers + SHA256SUMS in desktop/dist-release/"
	@echo "make desktop-test   desktop shell tests: adapter typecheck and tests, Rust tests"
	@echo "make deps           git submodules + client/core npm packages"
	@echo "make build          forge build"
	@echo "make test           contract tests + client core unit tests"
	@echo "make dev            local anvil + deploy + test UI (web/scripts/dev.sh)"
	@echo "make snapshot       update the forge gas snapshot"
	@echo "make fmt            format Solidity"

tools:
	bash scripts/install-tools.sh

rust:
	bash scripts/install-rust.sh

# Tauri 2 Linux prerequisites (https://v2.tauri.app/start/prerequisites/) and
# Windows cross-compilation tools (https://v2.tauri.app/distribute/windows-installer/),
# verified 2026-11-30.
desktop-deps:
	sudo apt update
	sudo apt install -y libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev \
	  libayatana-appindicator3-dev librsvg2-dev nsis lld llvm clang

# Desktop shell (desktop/README.md). Uses the Rust toolchain of `make rust`.
DESKTOP_TARGETS := desktop desktop-windows desktop-release desktop-test
$(DESKTOP_TARGETS): export RUSTUP_HOME := $(CURDIR)/.tools/rustup
$(DESKTOP_TARGETS): export CARGO_HOME := $(CURDIR)/.tools/cargo

desktop:
	cd client/core && npm ci
	cd app && npm ci && npm run build
	cd desktop && npm ci && npx tauri build -- --locked

# Cross-compiled with cargo-xwin as in https://v2.tauri.app/distribute/windows-installer/
# (verified 2026-11-30). The MSVC CRT and Windows SDK that cargo-xwin downloads are cached in .tools/xwin.
desktop-windows: export XWIN_CACHE_DIR := $(CURDIR)/.tools/xwin
desktop-windows:
	cd client/core && npm ci
	cd app && npm ci && npm run build
	cd desktop && npm ci && npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc -- --locked

desktop-release: desktop desktop-windows
	cd desktop && node scripts/collect-release.mjs

desktop-test:
	cd desktop && npm ci && npm run typecheck && npm test && node scripts/prepare-frontend.mjs
	cd desktop/src-tauri && cargo test --locked

deps:
	git submodule update --init --recursive
	cd client/core && npm ci

build:
	cd contracts && forge build

test: test-contracts test-core

test-contracts:
	cd contracts && forge test

test-core:
	cd client/core && npm test

dev:
	bash web/scripts/dev.sh

snapshot:
	cd contracts && forge snapshot

fmt:
	cd contracts && forge fmt

clean:
	cd contracts && forge clean
