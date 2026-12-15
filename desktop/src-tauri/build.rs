// SPDX-License-Identifier: MIT OR Apache-2.0
// Declares the app commands so that each one gets an `allow-<command>` permission
// and is callable only when a capability grants it (capabilities/main.json).

const COMMANDS: &[&str] = &["wallet_save", "wallet_load", "wallet_remove", "save_file", "set_close_guard"];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("tauri-build failed");
}
