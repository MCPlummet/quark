//! Starting other programs without the environment Quark set up for itself.
//!
//! A link's browser or a media player is another program, and some of Quark's
//! variables are wrong for it. `LD_LIBRARY_PATH`: a Nix dev shell sets it to
//! the libraries Quark's webview was built against, and a program linked
//! against others may not start at all with it. A dev shell on a newer nixpkgs
//! than the system's gave the system Firefox a glib that needs a newer glibc
//! than its own, and every clicked link silently did nothing. Others Quark sets
//! on startup to steer its own webview ([`set_for_quark`]), and a GTK browser
//! would obey those too.

use std::ffi::OsString;
use std::process::{Command, Stdio};
use std::sync::Mutex;

/// Variables never handed on, wherever they came from.
const WITHHELD: [&str; 1] = ["LD_LIBRARY_PATH"];

/// A variable and the value it had before Quark set it.
type Original = (&'static str, Option<OsString>);

/// What [`set_for_quark`] replaced.
static ORIGINALS: Mutex<Vec<Original>> = Mutex::new(Vec::new());

/// Set an environment variable for Quark alone: programs started through this
/// module get the value it had before. Like `std::env::set_var`, only for
/// startup, while the process is still single-threaded.
pub fn set_for_quark(name: &'static str, value: &str) {
    if let Ok(mut originals) = ORIGINALS.lock() {
        if !originals.iter().any(|(n, _)| *n == name) {
            originals.push((name, std::env::var_os(name)));
        }
    }
    std::env::set_var(name, value);
}

/// Give `cmd` the environment Quark was started with, less [`WITHHELD`].
pub fn restore(cmd: &mut Command) {
    restore_from(cmd, &ORIGINALS.lock().map(|o| o.clone()).unwrap_or_default());
}

fn restore_from(cmd: &mut Command, originals: &[Original]) {
    for (name, original) in originals {
        match original {
            Some(value) => cmd.env(name, value),
            None => cmd.env_remove(name),
        };
    }
    for name in WITHHELD {
        cmd.env_remove(name);
    }
}

/// Start `cmd` with its [`restore`]d environment, without waiting for it: it may
/// run until the user closes a window. The child is reaped on a thread of its
/// own, or its exit would sit as a zombie for the rest of the session.
pub fn spawn_detached(mut cmd: Command) -> std::io::Result<()> {
    restore(&mut cmd);
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::null()).spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of(cmd: &Command, name: &str) -> Option<Option<OsString>> {
        cmd.get_envs().find(|(k, _)| *k == name).map(|(_, v)| v.map(OsString::from))
    }

    #[test]
    fn a_child_never_gets_quarks_library_path() {
        let mut cmd = Command::new("firefox");
        restore_from(&mut cmd, &[]);
        assert_eq!(env_of(&cmd, "LD_LIBRARY_PATH"), Some(None));
    }

    #[test]
    fn a_child_gets_the_values_quark_replaced() {
        let mut cmd = Command::new("firefox");
        restore_from(&mut cmd, &[("GDK_BACKEND", None), ("WAYLAND_DISPLAY", Some("wayland-1".into()))]);
        assert_eq!(env_of(&cmd, "GDK_BACKEND"), Some(None));
        assert_eq!(env_of(&cmd, "WAYLAND_DISPLAY"), Some(Some("wayland-1".into())));
    }

    #[test]
    fn set_for_quark_remembers_the_first_value() {
        // A name nothing else reads, since the environment is the whole process's.
        const NAME: &str = "QUARK_TEST_CHILD_ENV";
        set_for_quark(NAME, "a");
        set_for_quark(NAME, "b");
        assert_eq!(std::env::var(NAME).as_deref(), Ok("b"));
        let mut cmd = Command::new("firefox");
        restore(&mut cmd);
        assert_eq!(env_of(&cmd, NAME), Some(None));
    }
}
