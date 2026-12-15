// SPDX-License-Identifier: MIT OR Apache-2.0
//! Built-in wallet storage (docs/CLIENT.md section 3.1). The app encrypts the
//! wallet in JS (WebCrypto, password-derived key) and hands over opaque bytes;
//! this module only stores them: `<app data dir>/wallet/<slot>.bin`, directory
//! mode 0700 and file mode 0600 on Unix, written through a temporary file and an
//! atomic rename. Wallet bytes are never logged or put into error messages.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

pub const DEFAULT_SLOT: &str = "default";
/// Upper bound for one encrypted wallet blob.
pub const MAX_BLOB_BYTES: usize = 1 << 20;

/// Slot names: `[a-z0-9_-]`, 1..=32 bytes.
pub fn valid_slot(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

pub struct WalletStore {
    dir: PathBuf,
}

impl WalletStore {
    pub fn new(dir: PathBuf) -> WalletStore {
        WalletStore { dir }
    }

    fn path(&self, slot: &str) -> Result<PathBuf> {
        if !valid_slot(slot) {
            return Err(Error::Invalid("bad wallet slot name".into()));
        }
        Ok(self.dir.join(format!("{slot}.bin")))
    }

    fn ensure_dir(&self) -> Result<()> {
        fs::create_dir_all(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    pub fn save(&self, slot: &str, blob: &[u8]) -> Result<()> {
        let path = self.path(slot)?;
        if blob.is_empty() || blob.len() > MAX_BLOB_BYTES {
            return Err(Error::Invalid(format!("wallet blob must be 1..={MAX_BLOB_BYTES} bytes")));
        }
        self.ensure_dir()?;
        let tmp = self.dir.join(format!(".{slot}.bin.tmp"));
        let _ = fs::remove_file(&tmp);
        {
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
            let mut f = opts.open(&tmp)?;
            f.write_all(blob)?;
            f.sync_all()?;
        }
        fs::rename(&tmp, &path)?;
        sync_dir(&self.dir)?;
        Ok(())
    }

    pub fn load(&self, slot: &str) -> Result<Option<Vec<u8>>> {
        let path = self.path(slot)?;
        match fs::read(&path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Returns whether a wallet was stored.
    pub fn remove(&self, slot: &str) -> Result<bool> {
        let path = self.path(slot)?;
        match fs::remove_file(&path) {
            Ok(()) => {
                sync_dir(&self.dir)?;
                Ok(true)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }
}

fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_load_remove() {
        let dir = tempfile::tempdir().unwrap();
        let w = WalletStore::new(dir.path().join("wallet"));
        assert_eq!(w.load(DEFAULT_SLOT).unwrap(), None);
        w.save(DEFAULT_SLOT, b"ciphertext-1").unwrap();
        w.save(DEFAULT_SLOT, b"ciphertext-2").unwrap();
        assert_eq!(w.load(DEFAULT_SLOT).unwrap().as_deref(), Some(&b"ciphertext-2"[..]));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir.path().join("wallet")), 0o700);
            assert_eq!(mode(&dir.path().join("wallet/default.bin")), 0o600);
        }
        assert!(w.remove(DEFAULT_SLOT).unwrap());
        assert!(!w.remove(DEFAULT_SLOT).unwrap());
        assert_eq!(w.load(DEFAULT_SLOT).unwrap(), None);
    }

    #[test]
    fn rejects_bad_input() {
        let dir = tempfile::tempdir().unwrap();
        let w = WalletStore::new(dir.path().to_path_buf());
        for slot in ["", "../x", "A", "a/b", &"x".repeat(33)] {
            assert!(w.save(slot, b"x").is_err(), "{slot}");
        }
        assert!(w.save("ok", b"").is_err());
        assert!(w.save("ok", &vec![0u8; MAX_BLOB_BYTES + 1]).is_err());
    }
}
