// Retry a session restore that found secure storage locked.
//
// `restore_session` answers `Unavailable` when the keyring/Keychain can't be
// read. On iOS that is usually not the user's doing: the OS launched Quark in
// the background while the phone was locked (a push, a relaunch after a memory
// kill), the webview ran the normal startup path, and the Keychain refused.
// Without a retry the user unlocks their phone, opens Quark, and finds the
// login screen of a process that started hours earlier — and only quitting and
// relaunching gets them back in.
//
// `Unavailable` never wipes anything, so retrying is always safe. This arms a
// retry on the two signals that mean "storage may be readable now":
//
//  - `quark://protected-data/available` — iOS-native, emitted from `main.mm` on
//    device unlock and on the app becoming active;
//  - `visibilitychange` to visible — every platform's portable approximation.
//
// It disarms itself once a retry gets any answer other than "still locked", or
// once the user signs in by hand.

export const PROTECTED_DATA_EVENT = "quark://protected-data/available";

/** What a restore attempt came to, from the retry's point of view. */
export type RestoreAttempt = "restored" | "login" | "locked";

type Unlisten = () => void;

export interface RestoreRetryDeps {
  /** Subscribe to a backend event. Rejects or no-ops outside Tauri. */
  listen: (event: string, cb: () => void) => Promise<Unlisten>;
  /** Where `visibilitychange` is observed. */
  doc: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
  /** True once a session is live — a manual login beat the retry to it. */
  isLoggedIn: () => boolean;
}

async function tauriListen(event: string, cb: () => void): Promise<Unlisten> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen(event, () => cb());
}

function defaultDeps(): RestoreRetryDeps {
  return {
    listen: tauriListen,
    doc: document,
    isLoggedIn: () => false,
  };
}

/**
 * Re-run `attempt` whenever storage may have become readable, until it stops
 * answering `"locked"`. Returns a function that disarms the retry early.
 *
 * At most one attempt runs at a time; a signal that lands mid-attempt queues
 * exactly one follow-up, so an unlock that races a still-failing attempt is not
 * lost.
 */
export function armRestoreRetry(
  attempt: () => Promise<RestoreAttempt>,
  deps: Partial<RestoreRetryDeps> = {},
): () => void {
  const d = { ...defaultDeps(), ...deps };
  let disarmed = false;
  let running = false;
  let queued = false;
  let unlistenNative: Unlisten | null = null;

  const onVisibility = (): void => {
    if (d.doc.visibilityState === "visible") trigger();
  };

  function disarm(): void {
    if (disarmed) return;
    disarmed = true;
    d.doc.removeEventListener("visibilitychange", onVisibility);
    unlistenNative?.();
    unlistenNative = null;
  }

  function trigger(): void {
    if (disarmed) return;
    if (d.isLoggedIn()) {
      disarm();
      return;
    }
    if (running) {
      queued = true;
      return;
    }
    running = true;
    void attempt()
      .then((result) => {
        if (result !== "locked") disarm();
      })
      .catch((err: unknown) => {
        // An unclassifiable failure — stop rather than loop on it. The user
        // still has the login form.
        console.warn("Session restore retry failed:", err);
        disarm();
      })
      .finally(() => {
        running = false;
        if (queued) {
          queued = false;
          trigger();
        }
      });
  }

  d.doc.addEventListener("visibilitychange", onVisibility);
  void d
    .listen(PROTECTED_DATA_EVENT, trigger)
    .then((un) => {
      if (disarmed) un();
      else unlistenNative = un;
    })
    .catch(() => {
      /* Not in Tauri (browser dev mode) — visibility alone will do. */
    });

  return disarm;
}
