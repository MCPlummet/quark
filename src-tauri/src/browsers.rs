//! The browser links open in: the system default, or one the user chose.
//!
//! `[links] browser` holds a command line. Empty means the OS opener
//! (`xdg-open`, `open`, `start`, or the mobile platform's), which is what every
//! link did before the setting existed. Otherwise the command runs directly —
//! no shell — with the URL as one more argument, or in place of a `%u`
//! placeholder for a browser that wants it somewhere else
//! (`flatpak run org.mozilla.firefox %u`).
//!
//! The settings dialog offers the browsers [`detect`] finds, and stores only
//! those; any other command is written in `config.toml` or `quarkrc`. So most
//! people never type one: on Linux those are known binaries on `PATH`, on
//! macOS known apps in `/Applications` (opened with `open -a`), on Windows known
//! install paths. Mobile has no choice to make: the OS owns link handling.

use serde::Serialize;

/// One browser offered in Settings → General → Link.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Browser {
    /// Display name, e.g. "Firefox".
    pub name: String,
    /// What gets stored in `[links] browser` when it is picked.
    pub command: String,
}

/// Split a command line into arguments. Whitespace separates; single or double
/// quotes group (`open -a "Google Chrome"`). Backslashes are literal, so a
/// Windows path needs no escaping — quote it when it has spaces.
pub fn split_command(command: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_arg = false;
    let mut quote: Option<char> = None;
    for c in command.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                in_arg = true;
            }
            None if c.is_whitespace() => {
                if in_arg {
                    args.push(std::mem::take(&mut cur));
                    in_arg = false;
                }
            }
            None => {
                cur.push(c);
                in_arg = true;
            }
        }
    }
    if in_arg {
        args.push(cur);
    }
    args
}

/// The argv to run for `url` under `command`, or None when the command is
/// blank (the system default applies). The URL replaces every `%u` (or `%U`,
/// which Chromium's `.desktop` files use), or is appended when there is none.
pub fn argv_for(command: &str, url: &str) -> Option<Vec<String>> {
    let mut args = split_command(command);
    if args.is_empty() {
        return None;
    }
    if args.iter().any(|a| a.contains("%u") || a.contains("%U")) {
        for a in &mut args {
            // The placeholders first: the URL itself may hold a `%U`.
            *a = a.replace("%U", "%u").replace("%u", url);
        }
    } else {
        args.push(url.to_string());
    }
    Some(args)
}

/// Launch `url` with the configured browser command.
///
/// macOS's `open` is waited for. It starts whatever it is asked to open and
/// exits at once, and its exit code is the only sign that the app is gone.
/// Anything else may be the browser itself, running until its window closes.
pub fn open_with(command: &str, url: &str) -> Result<(), String> {
    let argv = argv_for(command, url).ok_or("no browser command")?;
    let mut cmd = std::process::Command::new(&argv[0]);
    cmd.args(&argv[1..]).stderr(std::process::Stdio::null());
    if cfg!(target_os = "macos") && argv[0] == "open" {
        crate::child_env::restore(&mut cmd);
        return match cmd.status() {
            Ok(status) if status.success() => Ok(()),
            Ok(status) => Err(format!("`{command}` failed ({status})")),
            Err(e) => Err(format!("couldn't start `open`: {e}")),
        };
    }
    crate::child_env::spawn_detached(cmd).map_err(|e| format!("couldn't start `{}`: {e}", argv[0]))
}

/// Whether `command` is one Settings may store: the system default, or one of
/// the `found` browsers' own commands.
pub fn is_choice(command: &str, found: &[Browser]) -> bool {
    command.is_empty() || found.iter().any(|b| b.command == command)
}

/// Browsers installed on this machine, in a fixed order. Empty on mobile.
pub fn detect() -> Vec<Browser> {
    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
    {
        detect_on_path(std::env::var_os("PATH").as_deref())
    }
    #[cfg(target_os = "macos")]
    {
        detect_mac_apps()
    }
    #[cfg(windows)]
    {
        detect_windows()
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        Vec::new()
    }
}

/// (display name, binary) for browsers commonly found on Linux and the BSDs.
/// Where a browser ships under several binary names the first found wins.
#[cfg(unix)]
#[cfg_attr(any(target_os = "macos", target_os = "ios", target_os = "android"), allow(dead_code))]
const UNIX_BROWSERS: &[(&str, &[&str])] = &[
    ("Firefox", &["firefox"]),
    ("LibreWolf", &["librewolf"]),
    ("Zen", &["zen", "zen-browser"]),
    ("Floorp", &["floorp"]),
    ("Chromium", &["chromium", "chromium-browser"]),
    ("Google Chrome", &["google-chrome-stable", "google-chrome"]),
    ("Brave", &["brave", "brave-browser"]),
    ("Vivaldi", &["vivaldi", "vivaldi-stable"]),
    ("Microsoft Edge", &["microsoft-edge", "microsoft-edge-stable"]),
    ("Opera", &["opera"]),
    ("GNOME Web", &["epiphany"]),
    ("Falkon", &["falkon"]),
    ("qutebrowser", &["qutebrowser"]),
];

#[cfg(unix)]
#[cfg_attr(any(target_os = "macos", target_os = "ios", target_os = "android"), allow(dead_code))]
fn detect_on_path(path: Option<&std::ffi::OsStr>) -> Vec<Browser> {
    let dirs: Vec<std::path::PathBuf> = path.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    let on_path = |bin: &str| dirs.iter().any(|d| is_executable(&d.join(bin)));
    UNIX_BROWSERS
        .iter()
        .filter_map(|(name, bins)| {
            bins.iter().find(|b| on_path(b)).map(|b| Browser { name: (*name).into(), command: (*b).into() })
        })
        .collect()
}

#[cfg(unix)]
#[cfg_attr(any(target_os = "macos", target_os = "ios", target_os = "android"), allow(dead_code))]
fn is_executable(p: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn detect_mac_apps() -> Vec<Browser> {
    const APPS: &[&str] = &[
        "Safari", "Firefox", "LibreWolf", "Zen", "Google Chrome", "Chromium", "Brave Browser",
        "Arc", "Vivaldi", "Microsoft Edge", "Opera", "Orion",
    ];
    let mut roots = vec![std::path::PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(std::path::PathBuf::from(home).join("Applications"));
    }
    APPS.iter()
        // Single quotes: in `quarkrc` a double one after a space starts a comment.
        .filter(|app| roots.iter().any(|r| r.join(format!("{app}.app")).is_dir()))
        .map(|app| Browser { name: (*app).into(), command: format!("open -a '{app}'") })
        .collect()
}

#[cfg(windows)]
fn detect_windows() -> Vec<Browser> {
    const EXES: &[(&str, &str)] = &[
        ("Firefox", r"Mozilla Firefox\firefox.exe"),
        ("Google Chrome", r"Google\Chrome\Application\chrome.exe"),
        ("Microsoft Edge", r"Microsoft\Edge\Application\msedge.exe"),
        ("Brave", r"BraveSoftware\Brave-Browser\Application\brave.exe"),
        ("Vivaldi", r"Vivaldi\Application\vivaldi.exe"),
    ];
    let roots: Vec<std::path::PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .iter()
        .filter_map(|v| std::env::var_os(v).map(std::path::PathBuf::from))
        .collect();
    EXES.iter()
        .filter_map(|(name, rel)| {
            roots.iter().map(|r| r.join(rel)).find(|p| p.is_file()).map(|p| Browser {
                name: (*name).into(),
                command: format!("\"{}\"", p.display()),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_on_whitespace_and_honours_quotes() {
        assert_eq!(split_command("  firefox   --new-window "), vec!["firefox", "--new-window"]);
        assert_eq!(split_command(r#"open -a "Google Chrome""#), vec!["open", "-a", "Google Chrome"]);
        assert_eq!(split_command("open -a 'Brave Browser'"), vec!["open", "-a", "Brave Browser"]);
        assert_eq!(
            split_command(r#""C:\Program Files\Mozilla Firefox\firefox.exe" -P work"#),
            vec![r"C:\Program Files\Mozilla Firefox\firefox.exe", "-P", "work"],
        );
        assert_eq!(split_command(r#"x """#), vec!["x", ""]);
        assert!(split_command("   ").is_empty());
    }

    #[test]
    fn blank_command_means_system_default() {
        assert_eq!(argv_for("", "https://a.example"), None);
        assert_eq!(argv_for("  ", "https://a.example"), None);
    }

    #[test]
    fn url_is_appended_or_substituted() {
        assert_eq!(argv_for("firefox", "https://a.example").unwrap(), vec!["firefox", "https://a.example"]);
        assert_eq!(
            argv_for("flatpak run org.mozilla.firefox %u --new-tab", "https://a.example").unwrap(),
            vec!["flatpak", "run", "org.mozilla.firefox", "https://a.example", "--new-tab"],
        );
    }

    #[test]
    fn the_desktop_files_capital_placeholder_works_too() {
        assert_eq!(argv_for("chromium %U", "https://a.example/%U").unwrap(), vec!["chromium", "https://a.example/%U"]);
    }

    #[test]
    fn settings_may_store_only_the_default_or_a_found_browser() {
        let found = [Browser { name: "Firefox".into(), command: "firefox".into() }];
        assert!(is_choice("", &found));
        assert!(is_choice("firefox", &found));
        assert!(!is_choice("firefox --new-window", &found));
        assert!(!is_choice("sh -c 'touch /tmp/x'", &found));
    }

    #[test]
    fn url_stays_one_argument() {
        // No shell is involved, so metacharacters in a URL are inert.
        let url = "https://a.example/?q=$(touch x);rm -rf ~ 'b'";
        assert_eq!(argv_for("firefox", url).unwrap(), vec!["firefox", url]);
    }

    #[cfg(unix)]
    #[test]
    fn detects_executables_on_path_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("quark-browsers-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mk = |name: &str, mode: u32| {
            let p = dir.join(name);
            std::fs::write(&p, "").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        mk("chromium-browser", 0o755);
        mk("firefox", 0o755);
        mk("brave", 0o644); // not executable

        let found = detect_on_path(Some(dir.as_os_str()));
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(
            found,
            vec![
                Browser { name: "Firefox".into(), command: "firefox".into() },
                Browser { name: "Chromium".into(), command: "chromium-browser".into() },
            ],
        );
    }
}
