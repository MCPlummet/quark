//! The one place Kotlin calls Rust without Tauri in between.
//!
//! Every other Rust⇄Kotlin call in this app goes through Tauri's mobile-plugin
//! bridge, which needs an `Activity` and a running Tauri runtime. A push wakes a
//! process that has neither: `PushSyncService` starts, loads the library itself
//! and calls straight in. So this module owns the three things Tauri would
//! otherwise have provided — a log sink, an async runtime, and a panic boundary.
//!
//! Nothing above this layer knows it exists. The work is `push_wake::run_wake`,
//! which is ordinary testable Rust; this file only carries values across the
//! boundary and refuses to let a panic cross it.

//! Compiled on every platform on purpose. PR CI type-checks Linux only and the
//! Android APK is built at release-tag time, so an Android-gated JNI signature
//! would first fail weeks after it was written. Nothing here links to Android
//! libraries except the logcat sink, which is the one genuinely gated part.

use jni::objects::{JObject, JString};
use jni::sys::jstring;
use jni::JNIEnv;

/// What `nativeHandlePush` hands back. Kotlin posts `specs`, takes down the
/// notifications for every room in `dismiss` and each notification in
/// `dismissIds`, and logs `error`; all of them being empty/absent is the
/// ordinary "nothing to do" outcome.
///
/// The dismissal lists are omitted rather than sent empty, which is the common
/// case — the Kotlin side reads them with `optJSONArray` and treats absent as
/// none.
#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct PushResult {
    specs: Vec<crate::notify::NotificationSpec>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    dismiss: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    dismiss_ids: Vec<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl PushResult {
    fn failed(error: impl Into<String>) -> Self {
        PushResult { error: Some(error.into()), ..Default::default() }
    }
}

/// Handle a push delivered to a cold (or merely Tauri-less) process.
///
/// Bound to `PushNative` rather than to the service that usually calls it:
/// Android can refuse to start a foreground service from the background, and
/// the fallback path then has to make this same call from the broadcast
/// receiver. A class whose only job is the binding can be called from both.
///
/// `PushNative` is a Kotlin `object`, whose members are instance methods on the
/// singleton — so the symbol is this plain name. A `companion object` would
/// mangle it to `…_00024Companion_…` and fail at call time, not at build time.
///
/// `live` is a JSON array of the message notifications on screen, each
/// `{"id": …, "room": …}` (`PushNotifier.liveNotifications`): what a counts
/// push that names no room is answered against. Unreadable, it counts as none —
/// that only ever means dismissing less.
///
/// Returns a JSON `PushResult` string. Errors travel in the payload rather than
/// as a Java exception because the caller is a short-lived service with nothing
/// useful to do with a throwable except log it.
#[no_mangle]
pub extern "system" fn Java_tel_quark_app_PushNative_nativeHandlePush<'local>(
    mut env: JNIEnv<'local>,
    _this: JObject<'local>,
    payload: JString<'local>,
    data_dir: JString<'local>,
    live: JString<'local>,
) -> jstring {
    init_logging();

    // A panic unwinding into the JVM is undefined behaviour, and this path runs
    // code (matrix-sdk, SQLite, TLS) far too large to audit for panics. Catch
    // it here and report it as an ordinary failure.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let payload: String = env
            .get_string(&payload)
            .map_err(|e| format!("Unreadable push payload: {e}"))?
            .into();
        let data_dir: String = env
            .get_string(&data_dir)
            .map_err(|e| format!("Unreadable data dir: {e}"))?
            .into();
        let live = env
            .get_string(&live)
            .ok()
            .map(String::from)
            .map(|json| parse_live_notifications(&json))
            .unwrap_or_default();
        Ok::<_, String>(handle_push(&payload, std::path::Path::new(&data_dir), &live))
    }));

    let result = match result {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => PushResult::failed(e),
        Err(_) => PushResult::failed("Push handler panicked"),
    };

    let json = serde_json::to_string(&result).unwrap_or_else(|e| {
        format!(r#"{{"specs":[],"error":"Could not serialise the push result: {e}"}}"#)
    });
    // If even handing the string back fails there is nothing left to report to,
    // so return a null jstring and let Kotlin treat it as "no notifications".
    env.new_string(json)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

/// Render a notification from a synthetic event, with no session and no
/// network — the other half of what `PushDebugReceiver` can prove.
///
/// Debug builds only, so a release APK does not export a symbol that
/// manufactures notifications. `PushDebugReceiver` is the sole caller and is
/// itself debug-only, but the two gates are independent and both are cheap.
#[cfg(debug_assertions)]
#[no_mangle]
pub extern "system" fn Java_tel_quark_app_PushNative_nativeSelfTest<'local>(
    mut env: JNIEnv<'local>,
    _this: JObject<'local>,
    data_dir: JString<'local>,
) -> jstring {
    init_logging();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let data_dir: String = env
            .get_string(&data_dir)
            .map_err(|e| format!("Unreadable data dir: {e}"))?
            .into();
        crate::push_wake::self_test_spec(std::path::Path::new(&data_dir))
    }));

    let result = match outcome {
        Ok(Ok(spec)) => {
            tracing::info!("Push self-test rendered: {}", spec.title);
            PushResult { specs: vec![spec], ..Default::default() }
        }
        Ok(Err(e)) => PushResult::failed(e),
        Err(_) => PushResult::failed("Push self-test panicked"),
    };
    let json = serde_json::to_string(&result)
        .unwrap_or_else(|_| r#"{"specs":[],"error":"unserialisable"}"#.to_owned());
    env.new_string(json).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// The distributor handed us a new endpoint (or re-announced the old one).
///
/// Separate from the message path because it is cheap and must not be skipped:
/// it records the address that everything else depends on.
#[no_mangle]
pub extern "system" fn Java_tel_quark_app_PushNative_nativeOnNewEndpoint<'local>(
    mut env: JNIEnv<'local>,
    _this: JObject<'local>,
    endpoint: JString<'local>,
    data_dir: JString<'local>,
) -> jstring {
    two_string_call(&mut env, endpoint, data_dir, |endpoint, data_dir| {
        block_on(crate::unifiedpush::on_new_endpoint(data_dir, endpoint))
    })
}

/// The distributor revoked our registration.
#[no_mangle]
pub extern "system" fn Java_tel_quark_app_PushNative_nativeOnUnregistered<'local>(
    mut env: JNIEnv<'local>,
    _this: JObject<'local>,
    data_dir: JString<'local>,
) -> jstring {
    let unused = JString::from(JObject::null());
    two_string_call(&mut env, unused, data_dir, |_, data_dir| {
        block_on(crate::unifiedpush::on_unregistered(data_dir))
    })
}

/// Shared shape for the endpoint callbacks: read two strings, run the closure,
/// hand back a `PushResult` carrying only an error (there is nothing to post).
fn two_string_call<'local>(
    env: &mut JNIEnv<'local>,
    first: JString<'local>,
    second: JString<'local>,
    work: impl FnOnce(&str, &std::path::Path) -> Result<(), String>,
) -> jstring {
    init_logging();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let first: String = if first.is_null() {
            String::new()
        } else {
            env.get_string(&first).map_err(|e| format!("Unreadable argument: {e}"))?.into()
        };
        let second: String = env
            .get_string(&second)
            .map_err(|e| format!("Unreadable data dir: {e}"))?
            .into();
        work(&first, std::path::Path::new(&second))
    }));

    let result = match outcome {
        Ok(Ok(())) => PushResult::default(),
        Ok(Err(e)) => PushResult::failed(e),
        Err(_) => PushResult::failed("Push callback panicked"),
    };
    let json = serde_json::to_string(&result)
        .unwrap_or_else(|_| r#"{"specs":[],"error":"unserialisable"}"#.to_owned());
    env.new_string(json).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// Run `future`, then drop anything whose lifetime is tied to the runtime it
/// ran on — while that runtime is still alive to drop it on.
///
/// Every entry point in this file builds a runtime and drops it when the call
/// returns, but the client the wake builds is cached in a process-wide slot
/// that outlives both. See `push_wake::release_cold_client` for what that costs
/// if it is skipped.
async fn scoped<T>(future: impl std::future::Future<Output = T>) -> T {
    let outcome = future.await;
    crate::push_wake::release_cold_client().await;
    outcome
}

/// Run one future to completion on a runtime built for the purpose.
///
/// The endpoint callbacks are short — a file write and at most one HTTP
/// round-trip — so a single-threaded runtime is enough.
fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
    match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime.block_on(scoped(future)),
        Err(e) => {
            // Only reachable if the OS refuses a reactor; nothing to fall back
            // to, and the caller's own timeout will notice.
            panic!("Could not start a runtime: {e}");
        }
    }
}

/// Blocking bridge into the async wake path.
///
/// Builds its own runtime because there is no guarantee one exists — and when
/// the app *is* running, this is called from a Kotlin service thread rather than
/// a tokio worker, so blocking on it is safe. Two worker threads: the work is
/// one sync, and a woken phone should not pay for a thread per core.
fn handle_push(
    payload: &str,
    data_dir: &std::path::Path,
    live: &[crate::push_wake::LiveNotification],
) -> PushResult {
    let wake = match crate::push_wake::parse_wake(payload) {
        Ok(wake) => wake,
        Err(e) => return PushResult::failed(e),
    };

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => return PushResult::failed(format!("Could not start a runtime: {e}")),
    };

    match runtime.block_on(scoped(crate::push_wake::run_wake(data_dir, &wake, live))) {
        Ok(outcome) => {
            PushResult {
                specs: outcome.specs,
                dismiss: outcome.dismiss,
                dismiss_ids: outcome.dismiss_ids,
                error: None,
            }
        }
        Err(e) => PushResult::failed(e),
    }
}

/// The notifications Kotlin reported as on screen. Malformed input is logged
/// and read as none, so it can only make a wake dismiss less.
fn parse_live_notifications(json: &str) -> Vec<crate::push_wake::LiveNotification> {
    serde_json::from_str(json).unwrap_or_else(|e| {
        tracing::warn!("Unreadable list of live notifications ({e}); treating it as empty");
        Vec::new()
    })
}

// ─── Rust → Kotlin: posting without the plugin bridge ────────────────────────
//
// The warm path used to post through tauri-plugin-notification, whose calls go
// through `run_mobile_plugin` → wry's `dispatch`, which runs the closure on the
// Activity and `expect`s there to be one. A process kept alive after its
// Activity was destroyed — by the push service, or simply not yet reclaimed —
// has none, so the first notification panicked the calling thread. That thread is the sync loop, running the event handler.
//
// A notification needs a `Context`, not an Activity. So Kotlin hands over the
// application context and `PushNotifier`'s class once (`nativeInstall`), and
// the warm path calls `PushNotifier` directly — the same code the cold path
// posts with, which also retires the plugin's `FLAG_CANCEL_CURRENT` intents
// (#87).

/// What Rust needs to reach `PushNotifier` from any thread.
struct Notifier {
    vm: jni::JavaVM,
    context: jni::objects::GlobalRef,
    /// Resolved on a Java thread: `FindClass` from a native thread consults
    /// only the system class loader and would never find an app class.
    class: jni::objects::GlobalRef,
}

static NOTIFIER: std::sync::OnceLock<Notifier> = std::sync::OnceLock::new();

#[no_mangle]
pub extern "system" fn Java_tel_quark_app_PushNative_nativeInstall<'local>(
    mut env: JNIEnv<'local>,
    _this: JObject<'local>,
    context: JObject<'local>,
) {
    init_logging();
    if NOTIFIER.get().is_some() {
        return;
    }
    let installed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let vm = env.get_java_vm().map_err(|e| e.to_string())?;
        let context = env.new_global_ref(&context).map_err(|e| e.to_string())?;
        let class = env
            .find_class("tel/quark/app/PushNotifier")
            .map_err(|e| e.to_string())?;
        let class = env.new_global_ref(class).map_err(|e| e.to_string())?;
        let _ = NOTIFIER.set(Notifier { vm, context, class });
        Ok::<_, String>(())
    }));
    match installed {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            // A pending ClassNotFoundException would poison the next JNI call
            // the caller makes; clear it along with reporting.
            let _ = env.exception_clear();
            tracing::error!("Could not install the native notifier: {e}");
        }
        Err(_) => tracing::error!("Installing the native notifier panicked"),
    }
}

/// Call a static `(Context, String) -> void` method on `PushNotifier`.
fn call_notifier(method: &str, arg: &str) -> Result<(), String> {
    use jni::objects::{JClass, JValue};

    let notifier = NOTIFIER.get().ok_or("The native notifier is not installed")?;
    let mut env = notifier
        .vm
        .attach_current_thread()
        .map_err(|e| format!("Could not attach to the JVM: {e}"))?;
    let arg = env
        .new_string(arg)
        .map_err(|e| format!("Could not pass the argument to Kotlin: {e}"))?;
    let class: &JClass = notifier.class.as_obj().into();
    let called = env.call_static_method(
        class,
        method,
        "(Landroid/content/Context;Ljava/lang/String;)V",
        &[JValue::Object(notifier.context.as_obj()), JValue::Object(&arg)],
    );
    if let Err(e) = called {
        // The Kotlin side catches its own Throwables, so this is a JNI-level
        // failure (a renamed method, a missing class). Clear any pending
        // exception, or every later JNI call on this thread fails with it.
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        return Err(format!("PushNotifier.{method} failed: {e}"));
    }
    Ok(())
}

/// Post rendered notifications through `PushNotifier`, bypassing Tauri.
///
/// `Err` when the notifier was never installed or the call failed, so the
/// caller can fall back rather than drop the notification.
pub fn post_notifications(specs: &[crate::notify::NotificationSpec]) -> Result<(), String> {
    let json = serde_json::to_string(specs)
        .map_err(|e| format!("Could not serialise notifications: {e}"))?;
    call_notifier("postJson", &json)
}

/// Dismiss a room's live notifications through `PushNotifier`, bypassing Tauri.
pub fn cancel_room(room_id: &str) -> Result<(), String> {
    call_notifier("cancelRoomJni", room_id)
}

// ─── Logcat ──────────────────────────────────────────────────────────────────
//
// The app's `tracing` subscriber writes to stdout, which Android discards, and
// it is installed by `run()` — which never executes on this path. Without a sink
// here a failing push is completely silent, and "push does nothing" is exactly
// the bug that needs logs to diagnose. Bridging to liblog costs one extern
// declaration and makes `adb logcat -s quark` work for the cold path.

#[cfg(target_os = "android")]
mod logcat {
    const LOG_TAG: &str = "quark\0";
    /// `ANDROID_LOG_INFO` from `<android/log.h>`.
    const ANDROID_LOG_INFO: i32 = 4;

    #[link(name = "log")]
    extern "C" {
        fn __android_log_write(
            prio: i32,
            tag: *const std::os::raw::c_char,
            text: *const std::os::raw::c_char,
        ) -> i32;
    }

    /// A `tracing` writer that emits each line to logcat.
    pub struct Logcat;

    impl std::io::Write for Logcat {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            // An interior NUL would truncate the message; replacing keeps the
            // line readable rather than dropping it.
            let text = String::from_utf8_lossy(buf).replace('\0', "?");
            if let Ok(text) = std::ffi::CString::new(text) {
                // SAFETY: both pointers are NUL-terminated and outlive the call.
                unsafe {
                    __android_log_write(ANDROID_LOG_INFO, LOG_TAG.as_ptr().cast(), text.as_ptr());
                }
            }
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
}

/// Install the logcat subscriber once per process.
///
/// `try_init` failing is the expected case in a warm process — the app already
/// installed its own subscriber — so the result is deliberately discarded.
/// Public so the app's own startup can install it too: `run()`'s subscriber
/// writes to stdout, which Android discards, so without this the warm app
/// produces no logs on a device at all.
#[cfg(target_os = "android")]
pub fn init_logging() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = tracing_subscriber::fmt()
            .with_writer(|| logcat::Logcat)
            .with_ansi(false)
            .with_env_filter(
                tracing_subscriber::EnvFilter::from_default_env()
                    .add_directive("quark=debug".parse().expect("static directive"))
                    // matrix-sdk explains its own sync decisions at info — including
                    // "Got the same sync response twice", which is the difference
                    // between a real incremental sync and a short-circuited one.
                    // Without this the cold path only ever sees our side of it.
                    .add_directive("matrix_sdk_base=info".parse().expect("static directive"))
                    // The SDK's verification decisions (dropped/cancelled
                    // requests, start collisions); quiet unless verifying.
                    .add_directive(
                        "matrix_sdk_crypto::verification=info".parse().expect("static directive"),
                    ),
                    // For request-level detail (URIs, response sizes — how the
                    // oversized-sync bug was found) set RUST_LOG to include
                    // `matrix_sdk::http_client=debug`. Left off by default: it
                    // logs a line per request, which is a lot on a sync loop.
            )
            .try_init();
    });
}

/// Off Android this entry point exists only to be type-checked; whatever
/// subscriber the host already has is the right one.
#[cfg(not(target_os = "android"))]
pub fn init_logging() {}

#[cfg(test)]
mod tests {
    use super::{parse_live_notifications, PushResult};
    use crate::push_wake::LiveNotification;

    #[test]
    fn live_notifications_arrive_as_a_json_array_and_garbage_reads_as_none() {
        assert_eq!(
            parse_live_notifications(r#"[{"id":-12,"room":"!a:x"},{"id":7,"room":"!b:x"}]"#),
            vec![
                LiveNotification { id: -12, room: "!a:x".to_owned() },
                LiveNotification { id: 7, room: "!b:x".to_owned() },
            ]
        );
        assert!(parse_live_notifications("[]").is_empty());
        assert!(parse_live_notifications("not json").is_empty());
        // The old wire shape, a bare list of room ids, is not mistaken for one.
        assert!(parse_live_notifications(r#"["!a:x"]"#).is_empty());
    }

    #[test]
    fn dismissed_ids_cross_to_kotlin_under_the_name_it_reads() {
        let result = PushResult { dismiss_ids: vec![-5, 9], ..Default::default() };
        let json = serde_json::to_value(&result).expect("serializes");
        assert_eq!(json["dismissIds"], serde_json::json!([-5, 9]));
        assert!(json.get("dismiss").is_none(), "empty lists stay off the wire");
        let json = serde_json::to_value(PushResult::default()).expect("serializes");
        assert!(json.get("dismissIds").is_none());
    }
}
