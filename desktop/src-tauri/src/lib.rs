// SPDX-License-Identifier: MIT OR Apache-2.0
//! Trust Poker desktop shell (docs/CLIENT.md section 7, desktop/README.md).
//!
//! The window runs the web app (app/dist) unchanged; it proves in the webview (client/core,
//! Web Worker), so the shell has no prover and downloads nothing. The shell adds:
//!   - `wallet_*`: storage for the app's encrypted wallet blob;
//!   - `save_file`: a file the app made (an encrypted backup), saved where the user chooses in a
//!     native dialog (save.rs); the webview cannot download, its links stay inside the app;
//!   - `set_close_guard`: confirm before closing mid-hand (close_guard.rs);
//!   - the opener plugin's `open_url`, scoped to the allow-listed https links in
//!     capabilities/main.json (faucet, explorer, the public beta repository).
//!
//! Every command is listed in build.rs and granted in capabilities/main.json; no
//! other IPC is exposed.

pub mod close_guard;
pub mod error;
pub mod save;
pub mod wallet;

use std::path::PathBuf;

use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, RunEvent, Runtime, State, Url, WindowEvent};

use crate::error::{Error, Result};
use crate::wallet::WalletStore;

fn data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf> {
    app.path().app_data_dir().map_err(|e| Error::Io(format!("app data directory: {e}")))
}

fn wallet_store<R: Runtime>(app: &AppHandle<R>) -> Result<WalletStore> {
    Ok(WalletStore::new(data_dir(app)?.join("wallet")))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| Error::Io(format!("background task: {e}")))?
}

fn raw_body<'a>(request: &'a Request<'_>) -> Result<&'a [u8]> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes),
        _ => Err(Error::Invalid("expected raw bytes (Uint8Array) as the invoke payload".into())),
    }
}

fn header_value(request: &Request<'_>, name: &str) -> Option<String> {
    request.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned)
}

// ------------------------------------------------------------------ wallet

fn slot_or_default(slot: Option<String>) -> String {
    slot.unwrap_or_else(|| wallet::DEFAULT_SLOT.to_string())
}

/// Payload: the encrypted wallet bytes; optional header `x-wallet-slot`.
#[tauri::command]
async fn wallet_save(app: AppHandle, request: Request<'_>) -> Result<()> {
    let slot = slot_or_default(header_value(&request, "x-wallet-slot"));
    let blob = raw_body(&request)?.to_vec();
    let w = wallet_store(&app)?;
    blocking(move || w.save(&slot, &blob)).await
}

/// The stored bytes, or a `notFound` error.
#[tauri::command]
async fn wallet_load(app: AppHandle, slot: Option<String>) -> Result<Response> {
    let slot = slot_or_default(slot);
    let w = wallet_store(&app)?;
    match blocking(move || w.load(&slot)).await? {
        Some(bytes) => Ok(Response::new(bytes)),
        None => Err(Error::NotFound("no wallet stored".into())),
    }
}

/// Returns whether a wallet was stored.
#[tauri::command]
async fn wallet_remove(app: AppHandle, slot: Option<String>) -> Result<bool> {
    let slot = slot_or_default(slot);
    let w = wallet_store(&app)?;
    blocking(move || w.remove(&slot)).await
}

// ------------------------------------------------------------------ saving a file

/// Payload: the file's bytes; header `x-file-name`: the suggested name (save.rs). Asks where to
/// save in a native dialog: false if the user cancelled, true once the file is written there.
#[tauri::command]
async fn save_file(app: AppHandle, request: Request<'_>) -> Result<bool> {
    let name = header_value(&request, "x-file-name").ok_or_else(|| Error::Invalid("missing header x-file-name".into()))?;
    save::check_file_name(&name)?;
    let bytes = raw_body(&request)?.to_vec();
    save::check_contents(&bytes)?;
    let Some(path) = save::ask_path(&app, &name).await? else {
        return Ok(false);
    };
    blocking(move || save::write_file(&path, &bytes)).await?;
    Ok(true)
}

// ------------------------------------------------------------------ close guard

/// While `active`, closing the window or quitting asks in a native dialog (texts from the app;
/// defaults in English). The app sets it while its seat must stay online (docs/CLIENT.md §4).
#[tauri::command]
fn set_close_guard(
    guard: State<'_, close_guard::GuardState>,
    active: bool,
    message: Option<String>,
    close_label: Option<String>,
    stay_label: Option<String>,
) -> Result<()> {
    guard.lock().unwrap_or_else(|p| p.into_inner()).set(active, message, close_label, stay_label)
}

// ------------------------------------------------------------------ navigation

/// Only the app itself may be shown in the window; links to other sites do nothing.
pub fn is_app_url(url: &Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        // `tauri dev` serves the app from the Vite dev server (tauri.conf.json devUrl).
        ("http", Some("127.0.0.1")) => cfg!(debug_assertions) && url.port() == Some(5180),
        _ => false,
    }
}

fn navigation_guard<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard").on_navigation(|_, url| is_app_url(url)).build()
}

// ------------------------------------------------------------------ app

pub fn run() {
    tauri::Builder::default()
        .plugin(navigation_guard())
        .plugin(tauri_plugin_opener::init())
        .manage(close_guard::GuardState::default())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && !close_guard::request_close(window.app_handle())
            {
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![wallet_save, wallet_load, wallet_remove, save_file, set_close_guard])
        .build(tauri::generate_context!())
        .expect("error while building Trust Poker")
        .run(|app, event| {
            // Quit without closing the window first (e.g. Cmd+Q on macOS): same guard.
            if let RunEvent::ExitRequested { api, code: None, .. } = event
                && !close_guard::request_close(app)
            {
                api.prevent_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_urls() {
        let ok = |s: &str| is_app_url(&Url::parse(s).unwrap());
        assert!(ok("tauri://localhost/index.html"));
        assert!(ok("http://tauri.localhost/"));
        assert!(!ok("https://example.org/"));
        assert!(!ok("tauri://evil/"));
        assert!(!ok("http://127.0.0.1:8080/"));
        // A download link to an object URL is a navigation too and is refused, so the webview
        // cannot download: files are saved through `save_file`.
        assert!(!ok("blob:tauri://localhost/0b6e7f5c-3d1a-4c2e-9f60-1a2b3c4d5e6f"));
        assert!(!ok("blob:http://tauri.localhost/0b6e7f5c-3d1a-4c2e-9f60-1a2b3c4d5e6f"));
    }
}
