// Session restore at startup, and its retry while secure storage is locked.
//
// `restore_session` answers `Unavailable` when the keyring/Keychain can't be
// read. On iOS that is usually not the user's doing: the OS launched Quark in
// the background while the phone was locked (a push, a relaunch after a memory
// kill), the webview ran the normal startup path, and the Keychain refused.
// Without a retry the user unlocks their phone, opens Quark, and finds the
// login screen of a process that started hours earlier — and only quitting and
// relaunching gets them back in.
//
// `Unavailable` never wipes anything, so retrying is safe. The retry runs on
// the two signals that mean "storage may be readable now":
//
//  - `quark://protected-data/available` — iOS-native, emitted from `main.mm` on
//    device unlock and on the app becoming active;
//  - `visibilitychange` to visible — a fallback for a missed native event.
//
// Both are subscribed *before* the startup attempt runs. iOS can suspend the
// webview between the failed Keychain read and the attempt's answer; subscribing
// only once the answer was in would drop an unlock that lands in that gap, and
// leave the login screen promising a resume that never comes. A signal that
// arrives mid-attempt instead queues one follow-up.
//
// Whether to keep retrying after a "locked" answer is the caller's call
// (`retryWhenLocked`). Only iOS should: it is the one platform where storage
// locks on its own and says when it unlocks. A desktop keyring is unlocked by
// the user, and on Linux every attempt reopens the unlock prompt, so retrying
// on every focus change would only nag.
//
// A manual login runs under `hold`. Login wipes local state before it saves the
// new session, so a restore running beside it could clear the new store, delete
// the new session as `Invalid`, or build a second client over it. `hold` lets an
// attempt already in flight finish first and starts none until the login
// settles; a signal that arrives meanwhile is replayed only if the login failed.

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
  /** Asked after an attempt answers "locked": keep retrying? */
  retryWhenLocked: () => Promise<boolean>;
}

export interface SessionRestore {
  /** The startup attempt's answer. Rejects if the attempt threw. */
  readonly first: Promise<RestoreAttempt>;
  /**
   * Run `fn` — a manual login — with the retry held off: an attempt already in
   * flight finishes first, and none starts until `fn` settles.
   */
  hold<T>(fn: () => Promise<T>): Promise<T>;
  /** Stop retrying and drop the listeners. */
  stop(): void;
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
    retryWhenLocked: () => Promise.resolve(true),
  };
}

/**
 * Run the startup restore now, and re-run it whenever storage may have become
 * readable, for as long as it answers `"locked"` and `retryWhenLocked` agrees.
 * `attempt` is told whether it is a retry.
 *
 * At most one attempt runs at a time; a signal that lands mid-attempt queues
 * exactly one follow-up, so an unlock that races a still-failing attempt is not
 * lost.
 */
export function startSessionRestore(
  attempt: (isRetry: boolean) => Promise<RestoreAttempt>,
  deps: Partial<RestoreRetryDeps> = {},
): SessionRestore {
  const d = { ...defaultDeps(), ...deps };
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let held = 0;
  let queued = false;
  let unlistenNative: Unlisten | null = null;

  const onVisibility = (): void => {
    if (d.doc.visibilityState === "visible") trigger();
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    queued = false;
    d.doc.removeEventListener("visibilitychange", onVisibility);
    unlistenNative?.();
    unlistenNative = null;
  }

  /** Replay a signal that arrived while an attempt or a login was running. */
  function replayQueued(): void {
    if (!queued) return;
    queued = false;
    trigger();
  }

  function run(isRetry: boolean): Promise<RestoreAttempt> {
    const result = attempt(isRetry);
    inFlight = result
      .then(async (r) => {
        if (r !== "locked" || !(await d.retryWhenLocked().catch(() => false))) stop();
      })
      .catch((err: unknown) => {
        // An unclassifiable failure — stop rather than loop on it. The user
        // still has the login form.
        console.warn("Session restore failed:", err);
        stop();
      })
      .finally(() => {
        inFlight = null;
        if (held === 0) replayQueued();
      });
    return result;
  }

  function trigger(): void {
    if (stopped) return;
    if (d.isLoggedIn()) {
      stop();
      return;
    }
    if (inFlight || held > 0) {
      queued = true;
      return;
    }
    void run(true);
  }

  async function hold<T>(fn: () => Promise<T>): Promise<T> {
    held++;
    try {
      while (inFlight) await inFlight;
      return await fn();
    } finally {
      held--;
      if (held === 0) {
        if (d.isLoggedIn()) stop();
        else replayQueued();
      }
    }
  }

  d.doc.addEventListener("visibilitychange", onVisibility);
  void d
    .listen(PROTECTED_DATA_EVENT, trigger)
    .then((un) => {
      if (stopped) un();
      else unlistenNative = un;
    })
    .catch(() => {
      /* Not in Tauri (browser dev mode) — visibility alone will do. */
    });

  const first = run(false);
  return { first, hold, stop };
}
