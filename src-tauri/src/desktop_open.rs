//! Open a URL or a file with the Linux desktop's default handler.
//!
//! Goes through the `open` crate's handlers (`xdg-open`, `gio open`, …) as
//! `tauri-plugin-shell`'s `open` does, but starts each without the variables
//! in [`WITHHELD_ENV`].

use std::ffi::OsStr;
use std::process::{Command, Stdio};

/// Variables of Quark's own process that must not reach the handler.
///
/// `LD_LIBRARY_PATH`: a Nix dev shell sets it to the libraries Quark's webview
/// was built against, and the handler (a browser, a media player) is another
/// program, linked against others. When they disagree it can't start at all: a
/// dev shell on a newer nixpkgs than the system's gave the system Firefox a
/// glib that needs a newer glibc than its own, and every clicked link silently
/// did nothing.
const WITHHELD_ENV: [&str; 1] = ["LD_LIBRARY_PATH"];

/// The handlers to try for `target`, in order, each without [`WITHHELD_ENV`].
fn commands(target: &OsStr) -> Vec<Command> {
    let mut handlers = open::commands(target);
    for handler in &mut handlers {
        for var in WITHHELD_ENV {
            handler.env_remove(var);
        }
    }
    handlers
}

/// Start the first handler for `target` that starts, without waiting for it:
/// in some desktop environments `xdg-open` runs the application itself in the
/// foreground, so waiting would last until a media player is closed. The
/// child is reaped on a thread of its own.
pub fn open_detached(target: impl AsRef<OsStr>) -> Result<(), String> {
    let mut last_err = None;
    for mut cmd in commands(target.as_ref()) {
        cmd.stdin(Stdio::null()).stdout(Stdio::null());
        match cmd.spawn() {
            Ok(mut child) => {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
            Err(e) => last_err = Some(format!("{}: {e}", cmd.get_program().to_string_lossy())),
        }
    }
    Err(last_err.unwrap_or_else(|| "no handler to open it with".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_handler_starts_without_quarks_library_path() {
        let handlers = commands(OsStr::new("https://example.org/"));
        assert!(!handlers.is_empty());
        for handler in &handlers {
            assert!(
                handler.get_envs().any(|(k, v)| k == "LD_LIBRARY_PATH" && v.is_none()),
                "{:?} would inherit LD_LIBRARY_PATH",
                handler.get_program(),
            );
        }
    }
}
