// Session lifecycle actions: login, session restore, logout.

import { AppState } from "../state.js";
import { clearLegacySession } from "../session.js";

import {
  login as ipcLogin,
  restoreSession as ipcRestoreSession,
  clearStoredSession as ipcClearStoredSession,
  logout as ipcLogout,
  getOwnProfile,
  downloadMedia,
  getAppConfig,
  setAppConfig,
  requestUserColors,
  verificationPromptTarget,
  logVerificationPromptChoice,
  getPlatform,
} from "../../ipc/index.js";
import type { RestoreOutcome } from "../../ipc/index.js";
import type { RestoreAttempt } from "../restore_retry.js";
import { startVerification, verificationInProgress } from "./verification.js";

import { showMainLayout } from "../../ui/App.js";
import { showSuccess } from "../../ui/NotificationToast.js";

import { getComponents } from "./context.js";
import { refreshRooms, applyCacheConfig } from "./rooms.js";
import { loadThemeFromConfig } from "./theme.js";
import { initUserColors, resetUserColors } from "../user_colors.js";

/** Apply persisted runtime preferences from config at session start: the
 *  in-memory cache budgets, the read-receipt display setting and the typing
 *  opt-out (non-critical). */
function _applyStartupConfig(): void {
  void getAppConfig().then((cfg) => {
    applyCacheConfig(cfg);
    initUserColors({ config: cfg.user_colors, request: requestUserColors });
    AppState.set("showReadReceipts", cfg.general.show_read_receipts);
    AppState.set("sendTypingNotices", cfg.general.send_typing_notifications);
  }).catch(() => { /* defaults stand */ });
}

/** Fetch own profile and store userId + displayName in AppState. Non-critical. */
async function _loadOwnProfile(): Promise<void> {
  try {
    const profile = await getOwnProfile();
    AppState.set("ownUserId", profile.user_id);
    AppState.set("ownDisplayName", profile.display_name);

    // Render the user's avatar on the status line's profile button. Mxc URLs
    // need downloading; the initial fallback works without network, and the
    // status bar's renderer handles either case.
    const initialSource = profile.display_name || profile.user_id.replace(/^@/, "");
    const { statusBar } = getComponents();
    statusBar.setOwnProfile(initialSource, null);

    if (profile.avatar_url?.startsWith("mxc://")) {
      try {
        const dl = await downloadMedia(profile.avatar_url);
        const dataUrl = `data:${dl.mime_type};base64,${dl.data_base64}`;
        statusBar.setOwnProfile(initialSource, dataUrl);
      } catch {
        // Network or media error — leave the initial fallback in place.
      }
    }
  } catch {
    // Non-critical — sendMessage falls back to user ID string
  }
}

/**
 * Poll refreshRooms() until the room cache populates, capped at ~8s.
 *
 * Rationale: on first login the backend `start_sync` has only just been
 * spawned and the long-poll sync hasn't returned any rooms yet. Calling
 * refreshRooms() once at this point gets an empty list. The matrix-sdk
 * sync loop runs internally and exits the `Ok(_)` arm of our Rust loop
 * rarely — so the EVENT_CONNECTED frontend listener can't be relied on
 * for the initial population on slower mobile networks.
 *
 * We poll instead, backing off as we go: tight 500ms ticks early (fast networks
 * land rooms in a second or two), then easing off so a slow first sync — common
 * on mobile networks and when the initial E2EE/room state is large — still gets
 * picked up without hammering IPC. The window is ~30s (the old 8s cap gave up
 * before slow first syncs completed, leaving the list blank until an app
 * restart, when the persisted store makes getRooms() instant). Stops the moment
 * rooms appear; after that the sync/connected and sync/rooms listeners take over.
 */
async function _pollUntilRoomsLoaded(): Promise<void> {
  const DELAYS_MS = [
    ...Array<number>(10).fill(500),   // 0–5s
    ...Array<number>(10).fill(1000),  // 5–15s
    ...Array<number>(8).fill(2000),   // 15–31s
  ];
  for (const delay of DELAYS_MS) {
    if (AppState.get("roomListCache").length > 0) return;
    await new Promise((r) => setTimeout(r, delay));
    try { await refreshRooms(); } catch { /* keep polling */ }
  }
}

/**
 * Attempt password login. On success, transitions to main layout and loads rooms.
 */
export async function login(homeserver: string, username: string, password: string): Promise<void> {
  const { loginScreen } = getComponents();
  loginScreen.setLoading(true);

  try {
    // The backend persists the session in the OS keyring; nothing comes back to
    // the frontend and nothing is written to localStorage.
    await ipcLogin(homeserver, username, password);
    AppState.set("loggedIn", true);

    showMainLayout(getComponents());
    loginScreen.hide();

    void _loadOwnProfile();
    await loadThemeFromConfig();
    _applyStartupConfig();
    await refreshRooms();
    // First-login race: the Rust sync loop is up but hasn't returned rooms yet.
    // Keep retrying in the background so the user doesn't have to relaunch.
    void _pollUntilRoomsLoaded();

    showSuccess("Connected successfully");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    loginScreen.setStatus(message, "error");
  } finally {
    loginScreen.setLoading(false);
  }
}

/** The message shown when secure storage can't be read at startup. Each
 *  platform's has to promise only what will actually happen:
 *
 *  - iOS retries by itself once the device is unlocked (`restore_retry.ts`);
 *  - Android keeps secrets in app-private files that are never locked, so an
 *    unreadable one is an I/O failure that no unlock will cure;
 *  - a desktop keyring is unlocked by the user, and nothing tells Quark when,
 *    so only a restart picks the session back up. */
async function lockedStorageMessage(): Promise<string> {
  let platform = "";
  try { platform = await getPlatform(); } catch { /* fall through to desktop wording */ }
  if (platform === "ios") {
    return "Your device was locked when Quark started, so it couldn't read your " +
      "saved login yet. Quark will resume your session as soon as it can.";
  }
  if (platform === "android") {
    return "Quark couldn't read your saved login from its app storage. Restart " +
      "Quark to try again.";
  }
  return "Secure storage is locked. Unlock your system keyring (GNOME Keyring / " +
    "KWallet on Linux, Keychain on macOS), then restart Quark to resume your " +
    "session.";
}

/** Shown when the session was found but its local store wouldn't open. It has
 *  to say that signing in replaces the store: login wipes local state first. */
const STORE_UNAVAILABLE_MESSAGE =
  "Quark couldn't open the data it keeps on this device, so your session " +
  "wasn't resumed. Nothing was deleted: restart Quark to try again. Signing in " +
  "here instead replaces that data, including this device's encryption keys.";

/**
 * Attempt to restore a previously saved session. `startSessionRestore` calls
 * this on startup before the login form shows, and again as a retry
 * (`isRetry`) while it answers `"locked"`.
 *
 * - `"restored"` — the main layout is showing and sync can start;
 * - `"login"` — nothing restorable, or a store that wouldn't open; the login
 *   form stays up;
 * - `"locked"` — secure storage couldn't be read. Nothing was touched, so a
 *   later attempt may still succeed.
 */
export async function attemptSessionRestore(
  components: import("../../ui/App.js").AppComponents,
  isRetry = false,
): Promise<RestoreAttempt> {
  // Scrub any plaintext session left by a pre-keyring build before doing
  // anything else — those users are sent through a fresh (encrypted) login.
  clearLegacySession();

  let outcome: RestoreOutcome;
  try {
    // The backend loads the session from the keyring itself and reports how it
    // went; only `Invalid` means the stored session should be thrown away.
    outcome = await ipcRestoreSession();
  } catch (err) {
    // Unexpected internal failure (e.g. the backend task panicked). Be
    // conservative — never wipe on an error we can't classify — and show login.
    console.warn("Session restore failed, showing login:", err);
    return "login";
  }

  switch (outcome) {
    case "Restored":
      break; // continue to the success path below
    case "NoSession":
      // Fresh install or pre-keyring upgrade — nothing to restore.
      return "login";
    case "Unavailable":
      // The keyring is locked/unreachable. Crucially, do NOT clear anything: a
      // transient lock must not destroy the encrypted local store. Show login
      // with guidance. Only the startup attempt says so: by the time a retry
      // runs, the status line may hold a manual login's error, which matters
      // more than repeating this.
      if (!isRetry) {
        getComponents().loginScreen.setStatus(await lockedStorageMessage(), "error");
      }
      return "locked";
    case "StoreUnavailable":
      // The session was read, but the local store it belongs to wouldn't open
      // (a failed migration, a lock, an I/O error). Like `Unavailable`, do NOT
      // clear anything: the store holds this device's encryption keys, and a
      // restart may well open it. No automatic retry — nothing signals when a
      // store becomes openable — and a manual login is the user's choice.
      // Said on a retry too, unlike `Unavailable`: an iOS retry can get here
      // after the startup attempt promised an automatic resume, and the status
      // line can't be holding a failed manual login's error instead, because
      // login wipes local state first and a retry after it finds no session.
      getComponents().loginScreen.setStatus(STORE_UNAVAILABLE_MESSAGE, "error");
      return "login";
    case "Invalid":
      // A stored session existed but is unusable (missing key, corrupt value,
      // a crypto store that belongs to another account). Drop it so the next
      // launch starts from a clean login instead of looping.
      try { await ipcClearStoredSession(); } catch { /* best effort */ }
      return "login";
  }

  AppState.set("loggedIn", true);
  showMainLayout(components);
  void _loadOwnProfile();
  await loadThemeFromConfig();
  _applyStartupConfig();
  await refreshRooms();
  // Persisted sync state usually makes getRooms() instant on restore, but if
  // the store hasn't hydrated yet (cold start) the first call can be empty —
  // keep retrying in the background so the list isn't blank until a relaunch.
  // Same race the login path guards against. (#33/#43)
  void _pollUntilRoomsLoaded();
  return "restored";
}

/**
 * On startup, prompt the user to verify this session if it isn't verified yet
 * and there's another device to emoji-compare against. Honors the
 * `prompt_session_verification` config flag ("Never ask" turns it off). Safe to
 * call on both fresh login and session restore; every check is best-effort and
 * silently no-ops on error so it can never block sign-in.
 *
 * Note: on a brand-new login the homeserver's device list may not have synced
 * yet, so `others` can be empty here — callers run this after a short delay, and
 * if it still misses, the prompt simply appears on the next launch (restore).
 */
export async function maybePromptSessionVerification(): Promise<void> {
  try {
    // The backend decides (and logs at INFO why it skips: disabled, already
    // cross-signed, or no other device). It returns the own user ID to verify
    // against, or null to skip.
    const userId = await verificationPromptTarget();
    if (!userId) return;
    // A verification is already under way (typically another device's request
    // arrived first): the prompt would only cover it, and "Verify now" would
    // race it with a competing request.
    if (verificationInProgress()) return;

    getComponents().verificationPrompt.show((choice) => {
      void logVerificationPromptChoice(choice); // record the choice in the log
      if (choice === "verify") {
        // Reuses the SAS flow: device picker (if >1) → emoji compare. If the
        // chosen device has already asked us, the backend joins that request.
        void startVerification(userId);
      } else if (choice === "never") {
        void getAppConfig()
          .then((cfg) =>
            setAppConfig({
              ...cfg,
              general: { ...cfg.general, prompt_session_verification: false },
            }),
          )
          .catch(() => { /* best-effort; will just prompt again next time */ });
      }
      // "later" → do nothing; the prompt re-appears on the next startup.
    });
  } catch (err) {
    console.warn("Verification prompt check skipped:", err);
  }
}

/**
 * Logout: revoke server session, clear local session, show login screen.
 */
export async function logout(): Promise<void> {
  try {
    // Revokes the token server-side and clears the keyring session + store key.
    await ipcLogout();
  } catch (err) {
    console.warn("Logout IPC failed (continuing anyway):", err);
  }
  clearLegacySession();
  resetUserColors();
  AppState.set("loggedIn", false);
  window.location.reload();
}
