<!-- SPDX-License-Identifier: MIT OR Apache-2.0 -->
# Trust Poker — desktop shell

Tauri 2 shell around the beta client (`docs/CLIENT.md` §1, §7). The window runs the same React app as the web build (`app/dist/` plus a `config.json`), which computes its Σ-protocol proofs itself (`client/core`, in a Web Worker): the shell has no prover and downloads nothing. It adds storage for the encrypted built-in wallet, saving a file the app made (an encrypted backup) where the user chooses in a native dialog, a close guard for hands in progress and allow-listed external links. No server, no updater, no telemetry.

| Path | Contents |
|---|---|
| `src-tauri/src/lib.rs` | Window setup, commands, navigation guard |
| `src-tauri/src/wallet.rs` | Opaque wallet blob storage (0600) |
| `src-tauri/src/save.rs` | Saving a backup file through a native "Save as" dialog (0600) |
| `src-tauri/src/close_guard.rs` | Native "close anyway?" dialog while a hand is in progress |
| `src-tauri/src/error.rs` | Error type of every command (`{ kind, message }`) |
| `src-tauri/build.rs` | Declares the commands (each gets an `allow-<command>` permission) |
| `src-tauri/capabilities/main.json` | The only permissions the webview has |
| `src-tauri/tauri*.conf.json` | Window, CSP, bundles; per-platform files set the bundle targets (AppImage and deb, app and dmg with ad-hoc signing, NSIS) |
| `adapter/index.ts` | Typed JS wrappers for the app (`isDesktop`, `walletStore`, `saveFile`, `setCloseGuard`, `openExternal`); `index.test.ts` checks the link allow-list and the file-name rule |
| `scripts/` | `prepare-frontend.mjs` (+ `beta-config.mjs`), `collect-release.mjs`, `version.mjs`, `selftest.mjs` |
| `test/selftest/` | Page that runs inside the webview for `scripts/selftest.mjs` (never bundled) |

## Build and run

```bash
make tools && make rust                  # pinned Node, Rust 1.100.1 (+ Windows target, cargo-xwin)
make desktop-deps                        # Linux system packages (sudo apt install ..., see Makefile)
export PATH="$PWD/.tools/bin:$PATH" RUSTUP_HOME="$PWD/.tools/rustup" CARGO_HOME="$PWD/.tools/cargo"

make desktop                             # app/dist, then AppImage + deb
make desktop-windows                     # app/dist, then the NSIS installer (cross-compiled)
make desktop-release                     # both, then desktop/dist-release/ with versioned names + SHA256SUMS
make desktop-test                        # adapter typecheck and tests, frontend preparation, Rust tests
```

By hand (in `desktop/`): `npm ci`, then

| Command | What it does |
|---|---|
| `npm run dev` | `tauri dev`: the app's Vite dev server (`app/`, port 5180) in the shell, Rust in debug |
| `npx tauri build` | Release bundles for the host. `beforeBuildCommand` runs `prepare-frontend.mjs` (copies `../app/dist` to `build/frontend/`, adds `config.json`); build the app first |
| `npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc` | Windows NSIS installer from Linux |

Linux packages for building (Tauri prerequisites, verified 2026-11-30 at https://v2.tauri.app/start/prerequisites/): `libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`; for the Windows cross-build also `nsis lld llvm` (https://v2.tauri.app/distribute/windows-installer/), which `make desktop-deps` installs together with `clang`. The AppImage step downloads `linuxdeploy` (Tauri bundler) on first use.

Outputs: `src-tauri/target/release/bundle/{appimage,deb}/`, `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`; `node scripts/collect-release.mjs` copies them to `dist-release/` (gitignored) as `trust-poker-<version>-linux-x86_64.AppImage`, `trust-poker-<version>-linux-amd64.deb`, `trust-poker-<version>-windows-x64-setup.exe` (and macOS `.dmg` files if built) with `SHA256SUMS` (`--only linux,windows,…` collects just those platforms, as each CI job does). Releases normally come from CI ("Releases" below); a local folder can be published with `scripts/publish-release.sh vX.Y.Z --dir desktop/dist-release`.

### config.json

The web build has no `config.json` (`scripts/publish-beta.sh` writes it next to the site), but the desktop app embeds its frontend, so `prepare-frontend.mjs` adds one, first match: `--config <file>`, `$APP_CONFIG`, `app/dist/config.json`, else the beta config of the network named by `networks/index.json` from `scripts/beta-config.mjs`, which delegates to `betaConfig` of `scripts/lib/networks.mjs` like `publish-beta.sh`, so the two cannot drift apart (the network profile and its deployment record `contracts/deployments/<id>.json`; `build.version` is the app version). The build stops unless the config has the format the app reads (`version` = `CONFIG_VERSION` of `scripts/lib/networks.mjs`, checked by `app/src/config/config.ts` at start-up), a `network.chainId` and a `deployment.core`, so a leftover config of another format cannot be bundled.

### Releases

`.github/workflows/release.yml` builds every installer on native GitHub-hosted runners when a tag `v<X.Y.Z>` is pushed (or by hand, *Actions → Release → Run workflow*, as a test build of a branch); `scripts/publish-release.sh v<X.Y.Z>` then publishes them as release `v<X.Y.Z>` of the public build repository, marked Latest (procedure: `docs/DEPLOYMENT.md`, desktop releases; rules: `docs/CLIENT.md` §8). The version lives in five files kept in step by `node scripts/version.mjs` (prints it and fails if they disagree; `--check v<X.Y.Z>` compares a tag; `--set X.Y.Z` writes it; `--set X.Y` or `--set auto` (keeps `X.Y`) writes the commit count of the next commit as the patch number, `docs/CLIENT.md` §8; `--web` prints the version of a web build).

| Job | Runner | Bundles | Published as |
|---|---|---|---|
| Linux x86-64 | `ubuntu-24.04` | AppImage, deb | `trust-poker-<v>-linux-x86_64.AppImage`, `trust-poker-<v>-linux-amd64.deb` |
| Windows x64 | `windows-2025` | NSIS | `trust-poker-<v>-windows-x64-setup.exe` |
| macOS Apple Silicon (commented out, not built) | `macos-26` (arm64) | app, dmg | `trust-poker-<v>-macos-arm64.dmg` |
| macOS Intel (commented out, not built) | `macos-26` (arm64, `--target x86_64-apple-darwin`) | app, dmg | `trust-poker-<v>-macos-x64.dmg` |

Each job builds `app/dist`, bundles with `--locked` (one retry with `--verbose` if the bundler's downloaded tools fail), runs the Rust unit tests (native architectures, after bundling so the frontend exists), collects the files with `collect-release.mjs --only <platform>` and uploads them with their `SHA256SUMS` as workflow artifacts (14 days). A check job runs first: the tag must equal the app version, and the public site must play on the core of the beta network's record (`networks/index.json` → `contracts/deployments/<id>.json`) (errors for a tag, warnings for a test build). The workflow never writes to the public repository.

Signing during the beta: **Windows** installers are unsigned (SmartScreen: *More info → Run anyway*); the NSIS installer installs for the current user and fetches WebView2 with the download bootstrapper if it is missing. **macOS** bundles, when built, are **ad-hoc signed** (`signingIdentity: "-"`, https://v2.tauri.app/distribute/sign/macos/) and not notarized: macOS blocks the first start until the user allows it under *System Settings → Privacy & Security → Open Anyway*. **Linux** builds on `ubuntu-24.04` need glibc 2.39 or newer (Ubuntu 24.04, Debian 13, Fedora 40); the `ubuntu-22.04` runners that would allow older systems are being retired (unsupported from 2027-04-17; actions/runner-images README, checked 2026-12-01), so an older base would need a container build (https://v2.tauri.app/distribute/appimage/).

## Commands (IPC)

Every command is declared in `src-tauri/build.rs` (`AppManifest::commands`) and granted in `capabilities/main.json`; besides them the webview may only call the opener plugin's scoped `open_url`. Errors reject with `{ kind, message }` (`kind`: `invalid`, `notFound`, `io`; `adapter/index.ts` `DesktopError`).

| Command | Input | Result |
|---|---|---|
| `wallet_save` | raw payload: encrypted blob (1 B – 1 MB); header `x-wallet-slot?` | — |
| `wallet_load` | `slot?` | raw bytes, or `notFound` |
| `wallet_remove` | `slot?` | whether something was removed |
| `save_file` | raw payload: the file's bytes (1 B – 1 MB); header `x-file-name`: suggested name | `true` once written where the user chose in the native "Save as" dialog, `false` if cancelled |
| `set_close_guard` | `active`, `message?`, `closeLabel?`, `stayLabel?` | — |
| `plugin:opener\|open_url` (opener plugin) | `url` | — ; only URLs in the capability's scope (see "External links") |

Slot names are `[a-z0-9_-]{1,32}`, default `default`.

### Using the adapter from app/

The adapter is plain, erasable-syntax TypeScript with one dependency, `@tauri-apps/api` (2.13.0, also pinned in `app/package.json`). It talks to the opener plugin through `invoke('plugin:opener|open_url')`, so the app needs no `@tauri-apps/plugin-opener` package. Example (the app's real integration is described below it):

```ts
import { isDesktop, walletStore, saveFile, setCloseGuard, openExternal } from '@trust-poker/desktop';

if (isDesktop()) {
  // Built-in wallet: the app encrypts (WebCrypto), the shell only stores bytes.
  await walletStore.save(ciphertext);
  const stored = await walletStore.load(); // Uint8Array | null

  // Encrypted backup: the user picks the place in a native "Save as" dialog.
  const saved = await saveFile('trust-poker-wallet-backup.json', new TextEncoder().encode(backupJson)); // false = cancelled

  // Hand in progress: ask before the window closes (texts in the app's language).
  await setCloseGuard(true, { message: `${t('stay.title')}. ${t('stay.text')}`, closeLabel: t('stay.closeAnyway'), stayLabel: t('stay.keepOpen') });
  await setCloseGuard(false);

  // External link in the system browser (allow-listed hosts only).
  await openExternal('https://faucet.circle.com/');
}
```

The app loads the adapter lazily (`app/src/wallet/desktop.ts`, `import.meta.glob` of this file) and resolves `@tauri-apps/api` from `app/node_modules` (`resolve.dedupe`); `syncDesktopCloseGuard()` and `saveJsonFile()` there wrap the calls above (no-op and the browser's download on the web). The app's external links (the faucets) are plain `target="_blank"` links, which the opener plugin handles (below); `openExternal` is not used by the app (the self-test calls it).

The `x-wallet-slot` header and the raw `Uint8Array` payload keep the wallet bytes out of JSON.

## Close guard

Tauri does not fire `beforeunload` when the window closes, so the app's web guard does not work in the shell. Instead the app calls `setCloseGuard(true, { message, closeLabel, stayLabel })` while its seat must stay online (a hand in progress, `docs/CLIENT.md` §4) and `setCloseGuard(false)` afterwards. While it is set, a close request (window button, Alt+F4 / Cmd+W, or quitting the app) is held and the shell shows a native warning dialog with the app's texts (English defaults; message ≤ 600 characters, labels ≤ 40). "Close anyway" quits the app; "Stay" keeps it, and the next close asks again. The dialog comes from the shell (`rfd`, GTK on Linux, AppKit on macOS, Win32 on Windows), so it also works when the page hangs. No dialog or window permission is granted to the page.

`rfd` 0.18, the library of the official `tauri-plugin-dialog`, is used directly, so the page needs no dialog plugin or permission; the shell builds and shows the dialog the same way the plugin does (created on the main thread, awaited on another). Quitting with Cmd+Q on macOS goes through `RunEvent::ExitRequested` and the same guard; this path is untested.

## External links

The window itself never navigates away from the app. External https links open in the system browser through the official opener plugin (`tauri-plugin-opener` 2.7.3), whose `open_url` command is granted with a URL scope of exactly:

| Allowed | Patterns in `capabilities/main.json` |
|---|---|
| Circle faucet (USDC) | `https://faucet.circle.com`, `https://faucet.circle.com/*` |
| Plasma Testnet explorer | `https://testnet.plasmascan.to`, `https://testnet.plasmascan.to/*` |
| XPL faucet (Plasma Testnet) | `https://openfaucet.org`, `https://openfaucet.org/*` |
| Plasma explorer | `https://plasmascan.to`, `https://plasmascan.to/*` |
| USDT0 bridge (Plasma) | `https://stargate.finance`, `https://stargate.finance/*` |
| XPL markets (Plasma) | `https://www.coingecko.com/en/coins/plasma`, `https://www.coingecko.com/en/coins/plasma/*` |
| Public beta repository | `https://github.com/russkiy78/trust-poker-beta`, `https://github.com/russkiy78/trust-poker-beta/*` |

(Glob patterns matched against the whole URL; `*` follows a `/`, so look-alike hosts such as `faucet.circle.com.evil.org` and `http:` never match.) Two ways to use it: `openExternal(url)` in the adapter (checks the same list first and rejects with kind `invalid`; `adapter/index.test.ts` keeps the list equal to the capability), or a plain `<a href="https://faucet.circle.com/" target="_blank">`: the plugin's click handler sends `target="_blank"` links (and Ctrl/Shift-clicks) to `open_url`, so allow-listed links just work and other links do nothing. `open_path`, `reveal_item_in_dir` and the plugin's default "any http(s)/mailto/tel URL" permission are not granted. Other links need an entry in both lists; so do the explorer and the `faucets[]` links of every network profile (`networks/*.json`), which `adapter/index.test.ts` checks. (The Settings link to the profile's list of RPC providers is shown on the web only.)

## Wallet storage

`<app data dir>/wallet/<slot>.bin`, directory `0700`, file `0600` (Unix; on Windows the per-user `%APPDATA%` ACLs apply), written through a temporary file, `fsync` and rename. The shell stores opaque bytes (1 B – 1 MB): the app encrypts with WebCrypto before `walletStore.save`. Nothing in the shell logs or echoes wallet bytes; errors carry no payload data.

## Saving files

The app's encrypted backups (the built-in wallet, `docs/CLIENT.md` §3.1, §4.1 step 1, Settings → Account → Export; a random master key, §4.1 step 4) are saved by the shell, because the webview cannot download: a link with `download` to a `blob:` URL is a navigation, and the navigation guard admits only the app's own pages, so it does nothing. `save_file` checks the suggested name (`[A-Za-z0-9._-]`, at most 64 characters, starting with a letter or digit, ending in `.json`; it only fills the dialog's name field) and the size, shows the native dialog over the main window, opened in the user's downloads folder (rfd, the library behind the close guard; GTK on Linux, with overwrite confirmation), and writes the bytes where the user chose: a temporary file next to it, `fsync`, rename, `0600` on Unix. The webview never names a path; cancelling writes nothing. The app records the backup only when the command returned `true`.

## Security notes

- **Capabilities:** the window may call the five commands above and the opener plugin's `open_url` for the allow-listed links; every other core or plugin command is denied (checked by the self-test: `plugin:app|version`, `plugin:window|set_title`, `plugin:window|destroy`, `plugin:opener|open_path`, `plugin:opener|reveal_item_in_dir`, `plugin:dialog|message`, event listening). No file system, shell, HTTP or dialog plugin is included: the only file the webview can have written is one the user places in the `save_file` dialog. Remote pages get no IPC.
- **CSP** (`tauri.conf.json`): `default-src 'self'`; scripts `'self'` (no WebAssembly, `eval` blocked); workers `'self' blob:`; `connect-src 'self' ipc: http://ipc.localhost https: wss:` (RPC endpoints and price feeds over https, lobby chat relays over wss, CLIENT §4.3; plain http and ws are blocked); styles and media `'self'`; fonts `'self' data:`; images `'self' data: blob:`; no objects, frames, form targets or `<base>`. Tauri adds hashes and nonces for its own scripts. `tauri dev` runs without CSP (`devCsp: null`).
- **Navigation:** the window only shows the app (`tauri://localhost`, `http(s)://tauri.localhost`; in debug builds the dev server `http://127.0.0.1:5180`). New windows are denied (Tauri default). Download links (`blob:`) are navigations too and do nothing; files go through `save_file`.
- **Secret keys** exist only in the webview's memory (proofs are computed there); the shell never sees them, and the stored wallet is encrypted by the app. Release builds have no devtools.

## Updates

Manual in the beta (`docs/CLIENT.md` §7): users download the new installer from the latest release of the public build repository (https://github.com/russkiy78/trust-poker-beta/releases/latest) and can compare it with the published `SHA256SUMS`. No auto-updater is compiled in (Tauri's updater plugin would need a signing key pair).

## Tests

| Test | Command | Covers |
|---|---|---|
| Rust unit tests (13) | `cd src-tauri && cargo test` | error serialization, wallet modes and bad input, saved-file names, sizes, modes and atomic replacement, navigation URL rules (including `blob:` links), close-guard decisions, texts and dialog answers |
| Adapter tests (5) | `npm test` | link allow-list (allowed, look-alikes, http, credentials, ports, `..`), equal to the opener scope in the capability, covering every network profile's explorer and faucets; file names `saveFile` may suggest |
| Webview self-test (25 checks) | `node scripts/selftest.mjs` | builds a debug app with `test/selftest/` as frontend and runs it once (window and the close dialog shown for a few seconds, app data in a temporary `XDG_DATA_HOME`, a stub `xdg-open` that records URLs): all commands through the real adapter and IPC, wallet, `save_file` refusing a path in the name, a missing name and empty contents (a valid call would wait for the user in the dialog), a `blob:` download link staying in the app, `openExternal` and a `target="_blank"` link reaching the system opener, look-alike links refused by the shell's scope, a guarded close keeping the app running and an unguarded one quitting it (exit 0), denied commands (including event listening and a prover command the shell does not have), CSP. The test build alone grants `core:window:allow-close` so that the page can request a close like the window button |
| Adapter types | `npm run typecheck` | `adapter/index.ts`, `adapter/index.test.ts` |

## Cross-compiling for Windows

`make desktop-windows` follows https://v2.tauri.app/distribute/windows-installer/ (verified 2026-11-30): `nsis`, `lld`, `llvm` from apt, the `x86_64-pc-windows-msvc` target and `cargo-xwin` from `make rust`, then `tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc`. cargo-xwin downloads the MSVC CRT and Windows SDK once (cache in `.tools/xwin`, by using it you accept Microsoft's license terms for them); the bundler downloads `nsis_tauri_utils.dll` (hash-checked). The linker prints harmless LNK4099 warnings about missing CRT `.pdb` files. Tauri calls cross-compilation experimental, so release installers are built natively on a `windows-2025` runner ("Releases"); the cross-compiled installer is for local tests. The installer is unsigned (SmartScreen warns).

Supply-chain note for all bundles: the Tauri bundler downloads its own tools on first use (`linuxdeploy`, the AppImage plugin from linuxdeploy's `continuous` release, `nsis_tauri_utils`); those are Tauri's choices, not pinned by this repository.
