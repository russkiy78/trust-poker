// SPDX-License-Identifier: MIT OR Apache-2.0
//! Saving a file the app made (docs/CLIENT.md sections 3.1 and 7): an encrypted backup of the
//! built-in wallet or of a random master secret. The webview cannot download in the shell (the
//! navigation guard admits only the app's own pages, so a `blob:` link with `download` does
//! nothing), and it never chooses a path: the shell asks the user in a native "Save as" dialog and
//! writes the bytes where they chose. File contents are never logged or put into error messages.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use rfd::AsyncFileDialog;
use tauri::{AppHandle, Manager, Runtime};

use crate::error::{Error, Result};

/// Largest file the app may save (a backup is about 1 KB).
pub const MAX_FILE_BYTES: usize = 1 << 20;
const MAX_NAME_CHARS: usize = 64;
const EXTENSION: &str = ".json";

/// A suggested file name: ASCII letters, digits, `.`, `_` and `-`, at most 64 characters,
/// starting with a letter or digit and ending in ".json". It only fills the dialog's name field.
pub fn check_file_name(name: &str) -> Result<()> {
    let ok = name.len() <= MAX_NAME_CHARS
        && name.len() > EXTENSION.len()
        && name.ends_with(EXTENSION)
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if ok {
        Ok(())
    } else {
        Err(Error::Invalid(format!("file name must be 1..={MAX_NAME_CHARS} characters of [A-Za-z0-9._-] ending in {EXTENSION}")))
    }
}

pub fn check_contents(bytes: &[u8]) -> Result<()> {
    if bytes.is_empty() || bytes.len() > MAX_FILE_BYTES {
        return Err(Error::Invalid(format!("file contents must be 1..={MAX_FILE_BYTES} bytes")));
    }
    Ok(())
}

/// Writes `bytes` to `path`, the place the user chose (the dialog has confirmed an overwrite):
/// a temporary file next to it, synced, then renamed over it, so a failure never leaves half a
/// backup under the chosen name. Owner-only (0600) on Unix.
pub fn write_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let name = path.file_name().ok_or_else(|| Error::Invalid("the chosen path has no file name".into()))?;
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut tmp_name = std::ffi::OsString::from(".");
    tmp_name.push(name);
    tmp_name.push(format!(".{}.tmp", std::process::id()));
    let tmp = dir.join(tmp_name);
    let written = (|| -> Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Asks where to save `name` in a native dialog over the main window, opened in the user's
/// downloads folder (where a browser would have put the file): the chosen path, or None if the
/// user cancelled. As in close_guard.rs (and tauri-plugin-dialog): the dialog is built on the main
/// thread and its answer awaited on another one.
pub async fn ask_path<R: Runtime>(app: &AppHandle<R>, name: &str) -> Result<Option<PathBuf>> {
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    let name = name.to_owned();
    let downloads = app.path().download_dir().ok().filter(|d| d.is_dir());
    app.run_on_main_thread(move || {
        let mut dialog = AsyncFileDialog::new().set_file_name(name).add_filter("JSON", &["json"]);
        if let Some(d) = downloads {
            dialog = dialog.set_directory(d);
        }
        if let Some(w) = handle.get_webview_window("main") {
            dialog = dialog.set_parent(&w);
        }
        let answer = dialog.save_file();
        std::thread::spawn(move || {
            let path = tauri::async_runtime::block_on(answer).map(|f| f.path().to_path_buf());
            let _ = tx.send(path);
        });
    })
    .map_err(|e| Error::Io(format!("cannot show the save dialog: {e}")))?;
    crate::blocking(move || rx.recv().map_err(|_| Error::Io("the save dialog closed without an answer".into()))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names() {
        for ok in ["trust-poker-wallet-backup.json", "a.json", "Backup_2.json", &format!("{}.json", "x".repeat(59))] {
            assert!(check_file_name(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            ".json",
            "backup.txt",
            "backup.json.exe",
            ".hidden.json",
            "-flag.json",
            "../backup.json",
            "dir/backup.json",
            "dir\\backup.json",
            "back up.json",
            "резерв.json",
            &format!("{}.json", "x".repeat(60)),
        ] {
            assert!(check_file_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn contents() {
        assert!(check_contents(b"{}").is_ok());
        assert!(check_contents(b"").is_err());
        assert!(check_contents(&vec![b' '; MAX_FILE_BYTES + 1]).is_err());
    }

    #[test]
    fn writes_owner_only_and_replaces() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("backup.json");
        write_file(&path, b"{\"v\":1}").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"{\"v\":1}");
        write_file(&path, b"{\"v\":2}").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"{\"v\":2}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let names: Vec<_> = fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("backup.json")], "no temporary file left behind");
    }

    #[test]
    fn failed_write_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing-dir").join("backup.json");
        assert!(matches!(write_file(&path, b"{}"), Err(Error::Io(_))));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
