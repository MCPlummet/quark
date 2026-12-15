//! Open a URL or a file with the Linux desktop's default handler.
//!
//! Goes through the `open` crate's handlers (`xdg-open`, `gio open`, …) as
//! `tauri-plugin-shell`'s `open` does, but starts each through `child_env`,
//! without the variables that are Quark's own.

use std::ffi::OsStr;

/// Start the first handler for `target` that starts, without waiting for it:
/// in some desktop environments `xdg-open` runs the application itself in the
/// foreground, so waiting would last until a media player is closed.
pub fn open_detached(target: impl AsRef<OsStr>) -> Result<(), String> {
    let mut last_err = None;
    for cmd in open::commands(target.as_ref()) {
        let program = cmd.get_program().to_string_lossy().into_owned();
        match crate::child_env::spawn_detached(cmd) {
            Ok(()) => return Ok(()),
            Err(e) => last_err = Some(format!("{program}: {e}")),
        }
    }
    Err(last_err.unwrap_or_else(|| "no handler to open it with".to_owned()))
}
