// SPDX-License-Identifier: MIT OR Apache-2.0
//! Close guard (docs/CLIENT.md section 4, "stay-online warning"): while the app says a hand is in
//! progress (`set_close_guard(true, ...)`), closing the window or quitting asks for confirmation in
//! a native dialog instead. The dialog is shown by the shell, so it works even if the page hangs;
//! its texts come from the app (i18n). Tauri does not fire `beforeunload` when the window closes.

use std::sync::Mutex;

use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use tauri::{AppHandle, Manager, Runtime};

use crate::error::{Error, Result};

pub const DEFAULT_MESSAGE: &str = "A hand is in progress. If you close Trust Poker now, your seat cannot send its cards and shares: \
     the hand may stall and you can lose your bond. Close anyway?";
pub const DEFAULT_CLOSE_LABEL: &str = "Close anyway";
pub const DEFAULT_STAY_LABEL: &str = "Stay";
const MAX_MESSAGE_CHARS: usize = 600;
const MAX_LABEL_CHARS: usize = 40;

#[derive(Debug, Default)]
pub struct CloseGuard {
    active: bool,
    message: Option<String>,
    close_label: Option<String>,
    stay_label: Option<String>,
    /// A confirmation dialog is open: further close requests are ignored.
    asking: bool,
    /// The user confirmed: the next close or exit goes through.
    confirmed: bool,
}

/// What to do with a close or exit request.
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Close,
    Ignore,
    Ask { message: String, close_label: String, stay_label: String },
}

impl CloseGuard {
    pub fn set(&mut self, active: bool, message: Option<String>, close_label: Option<String>, stay_label: Option<String>) -> Result<()> {
        let check = |v: &Option<String>, max: usize, what: &str| match v {
            Some(s) if s.trim().is_empty() || s.chars().count() > max => {
                Err(Error::Invalid(format!("{what} must be 1..={max} characters")))
            }
            _ => Ok(()),
        };
        check(&message, MAX_MESSAGE_CHARS, "message")?;
        check(&close_label, MAX_LABEL_CHARS, "closeLabel")?;
        check(&stay_label, MAX_LABEL_CHARS, "stayLabel")?;
        self.active = active;
        self.message = message;
        self.close_label = close_label;
        self.stay_label = stay_label;
        if !active {
            self.confirmed = false;
        }
        Ok(())
    }

    pub fn decide(&mut self) -> Decision {
        if !self.active || self.confirmed {
            return Decision::Close;
        }
        if self.asking {
            return Decision::Ignore;
        }
        self.asking = true;
        Decision::Ask {
            message: self.message.clone().unwrap_or_else(|| DEFAULT_MESSAGE.into()),
            close_label: self.close_label.clone().unwrap_or_else(|| DEFAULT_CLOSE_LABEL.into()),
            stay_label: self.stay_label.clone().unwrap_or_else(|| DEFAULT_STAY_LABEL.into()),
        }
    }

    /// The dialog closed; `close` = the user chose to close.
    pub fn answered(&mut self, close: bool) {
        self.asking = false;
        self.confirmed = close;
    }
}

pub type GuardState = Mutex<CloseGuard>;

/// Whether the dialog answer means "close". On Linux rfd reports Ok/Cancel for custom buttons,
/// elsewhere the label of the pressed button.
fn is_close(result: &MessageDialogResult, close_label: &str) -> bool {
    match result {
        MessageDialogResult::Ok | MessageDialogResult::Yes => true,
        MessageDialogResult::Custom(label) => label == close_label,
        _ => false,
    }
}

/// Handles a close or exit request: returns true if it may proceed now. Otherwise the caller
/// prevents it; a dialog may be showing, and "close" there exits the app.
pub fn request_close<R: Runtime>(app: &AppHandle<R>) -> bool {
    let state = app.state::<GuardState>();
    let decision = state.lock().unwrap_or_else(|p| p.into_inner()).decide();
    let Decision::Ask { message, close_label, stay_label } = decision else {
        return decision == Decision::Close;
    };
    // As tauri-plugin-dialog does: build the dialog on the main thread (GTK, AppKit), wait for the
    // answer on another thread.
    let handle = app.clone();
    let shown = app.run_on_main_thread(move || {
        let mut dialog = AsyncMessageDialog::new()
            .set_level(MessageLevel::Warning)
            .set_title("Trust Poker")
            .set_description(message)
            .set_buttons(MessageButtons::OkCancelCustom(close_label.clone(), stay_label));
        if let Some(w) = handle.get_webview_window("main") {
            dialog = dialog.set_parent(&w);
        }
        let answer = dialog.show();
        std::thread::spawn(move || {
            let close = is_close(&tauri::async_runtime::block_on(answer), &close_label);
            handle.state::<GuardState>().lock().unwrap_or_else(|p| p.into_inner()).answered(close);
            if close {
                handle.exit(0);
            }
        });
    });
    if shown.is_err() {
        // No event loop to show a dialog on: do not trap the user.
        state.lock().unwrap_or_else(|p| p.into_inner()).answered(true);
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inactive_guard_closes() {
        let mut g = CloseGuard::default();
        assert_eq!(g.decide(), Decision::Close);
    }

    #[test]
    fn active_guard_asks_once_then_follows_the_answer() {
        let mut g = CloseGuard::default();
        g.set(true, Some("Hand in progress".into()), None, Some("Bleiben".into())).unwrap();
        assert_eq!(
            g.decide(),
            Decision::Ask { message: "Hand in progress".into(), close_label: DEFAULT_CLOSE_LABEL.into(), stay_label: "Bleiben".into() }
        );
        assert_eq!(g.decide(), Decision::Ignore, "a second request while the dialog is open");
        g.answered(false);
        assert!(matches!(g.decide(), Decision::Ask { .. }), "stayed: the next request asks again");
        g.answered(true);
        assert_eq!(g.decide(), Decision::Close);
    }

    #[test]
    fn clearing_the_guard_closes_and_resets_confirmation() {
        let mut g = CloseGuard::default();
        g.set(true, None, None, None).unwrap();
        assert!(matches!(g.decide(), Decision::Ask { .. }));
        g.set(false, None, None, None).unwrap();
        assert_eq!(g.decide(), Decision::Close);
    }

    #[test]
    fn dialog_answers() {
        assert!(is_close(&MessageDialogResult::Ok, "Close anyway"));
        assert!(is_close(&MessageDialogResult::Custom("Close anyway".into()), "Close anyway"));
        assert!(!is_close(&MessageDialogResult::Custom("Stay".into()), "Close anyway"));
        assert!(!is_close(&MessageDialogResult::Cancel, "Close anyway"));
    }

    #[test]
    fn rejects_bad_texts() {
        let mut g = CloseGuard::default();
        assert!(g.set(true, Some(" ".into()), None, None).is_err());
        assert!(g.set(true, Some("x".repeat(MAX_MESSAGE_CHARS + 1)), None, None).is_err());
        assert!(g.set(true, None, Some("x".repeat(MAX_LABEL_CHARS + 1)), None).is_err());
        assert!(g.set(true, Some("ok".into()), Some("Close".into()), Some("Stay".into())).is_ok());
    }
}
