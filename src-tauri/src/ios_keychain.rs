//! iOS Keychain writes with an explicit accessibility class.
//!
//! The `keyring` crate writes through `security_framework::set_generic_password`,
//! which leaves `kSecAttrAccessible` at the Keychain default:
//! `kSecAttrAccessibleWhenUnlocked`. That class makes the item unreadable
//! whenever the device is locked — and iOS starts Quark while locked more often
//! than it looks: a background launch for a push (`remote-notification` is in
//! `UIBackgroundModes`) or a relaunch after a memory kill. The webview then runs
//! the normal startup path, `restore_session` gets `errSecInteractionNotAllowed`,
//! and the user unlocks their phone to find the login screen.
//!
//! Every write here uses `kSecAttrAccessibleAfterFirstUnlock` instead: readable
//! from the first unlock after boot until the next reboot, which is what
//! messaging apps that sync in the background use. Deliberately not the
//! `…ThisDeviceOnly` variant — that keeps the item out of encrypted backups, so
//! restoring a phone from backup would drop the login.
//!
//! Reads and deletes still go through `keyring`: neither carries an
//! accessibility class, and its error mapping is fine for them.
//!
//! Before the first unlock after a reboot nothing can read the item, whichever
//! class it carries. That case is covered by the frontend retrying the restore
//! once protected data becomes available (see `quark_protected_data_available`).
//!
//! Reads that fail on a locked device land in `secrets::ReadError::Storage`,
//! which `restore_session` reports as `Unavailable`: retryable, never a wipe.

use std::fmt;

const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
/// The device is locked and the item's accessibility class forbids reading it.
const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;
const ERR_SEC_NOT_AVAILABLE: i32 = -25291;
const ERR_SEC_READ_ONLY: i32 = -25292;

/// A Keychain `OSStatus`, as an error `keyring::Error` can box.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeychainStatus(pub i32);

impl fmt::Display for KeychainStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.0 {
            ERR_SEC_INTERACTION_NOT_ALLOWED => {
                write!(f, "the Keychain is locked until the device is unlocked (OSStatus {})", self.0)
            }
            code => write!(f, "Keychain error (OSStatus {code})"),
        }
    }
}

impl std::error::Error for KeychainStatus {}

/// Map an `OSStatus` from a Keychain call to the `keyring` error the rest of
/// `secrets.rs` already handles. "Locked" lands on `NoStorageAccess`, which
/// `restore_session` reports as `Unavailable` — retryable, never a wipe.
///
/// Compiled on every platform but Android (`lib.rs` leaves the module out
/// there, where `keyring` isn't a dependency) so the mapping is tested in CI,
/// which never builds iOS.
pub fn status_to_keyring_error(status: i32) -> keyring::Error {
    match status {
        ERR_SEC_ITEM_NOT_FOUND => keyring::Error::NoEntry,
        ERR_SEC_INTERACTION_NOT_ALLOWED | ERR_SEC_NOT_AVAILABLE | ERR_SEC_READ_ONLY => {
            keyring::Error::NoStorageAccess(Box::new(KeychainStatus(status)))
        }
        other => keyring::Error::PlatformFailure(Box::new(KeychainStatus(other))),
    }
}

/// Event telling the webview that Keychain items may have just become readable:
/// the device was unlocked, or the app came to the foreground. The frontend
/// retries a session restore that came back `Unavailable` when it hears this.
pub const EVENT_PROTECTED_DATA_AVAILABLE: &str = "quark://protected-data/available";

/// Called from `main.mm` on `UIApplicationProtectedDataDidBecomeAvailable` and
/// `UIApplicationDidBecomeActiveNotification`.
///
/// `#[no_mangle] extern "C"` for the reason `apns::quark_notification_tapped`
/// gives; compiled everywhere but Android, like the rest of this module, so CI
/// type-checks it, though only iOS calls it.
#[no_mangle]
pub extern "C" fn quark_protected_data_available() {
    let Some(app) = crate::push_wake::app_handle() else {
        // Before setup finished — the webview hasn't run a restore yet either.
        return;
    };
    use tauri::Emitter;
    if let Err(e) = app.emit(EVENT_PROTECTED_DATA_AVAILABLE, ()) {
        tracing::debug!("No webview heard protected-data-available: {e}");
    }
}

#[cfg(target_os = "ios")]
pub use imp::{relax_accessibility, set_password};

#[cfg(target_os = "ios")]
mod imp {
    use super::{status_to_keyring_error, ERR_SEC_ITEM_NOT_FOUND};

    const ERR_SEC_DUPLICATE_ITEM: i32 = -25299;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::{CFString, CFStringRef};
    use core_foundation_sys::base::{CFTypeRef, OSStatus};
    use core_foundation_sys::dictionary::CFDictionaryRef;

    // Declared here rather than taken from security-framework-sys, which does
    // not export `kSecAttrAccessible` itself (only its values).
    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecClass: CFStringRef;
        static kSecClassGenericPassword: CFStringRef;
        static kSecAttrService: CFStringRef;
        static kSecAttrAccount: CFStringRef;
        static kSecValueData: CFStringRef;
        static kSecAttrAccessible: CFStringRef;
        static kSecAttrAccessibleAfterFirstUnlock: CFStringRef;

        fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemUpdate(query: CFDictionaryRef, attributes_to_update: CFDictionaryRef) -> OSStatus;
    }

    /// Wrap a Security framework constant. Callers read the extern static in an
    /// `unsafe` block; the constants are valid, immortal CFStrings.
    fn key(k: CFStringRef) -> CFString {
        // SAFETY: see above — get rule, so the constant is retained, not adopted.
        unsafe { CFString::wrap_under_get_rule(k) }
    }

    /// `{class, service, account}` — identifies the item, matches it whatever
    /// accessibility class it currently carries.
    fn identity(service: &str, account: &str) -> Vec<(CFString, CFType)> {
        // SAFETY (each block): reading an immutable extern constant.
        vec![
            (key(unsafe { kSecClass }), key(unsafe { kSecClassGenericPassword }).into_CFType()),
            (key(unsafe { kSecAttrService }), CFString::new(service).into_CFType()),
            (key(unsafe { kSecAttrAccount }), CFString::new(account).into_CFType()),
        ]
    }

    fn accessible() -> (CFString, CFType) {
        // SAFETY (each block): reading an immutable extern constant.
        (
            key(unsafe { kSecAttrAccessible }),
            key(unsafe { kSecAttrAccessibleAfterFirstUnlock }).into_CFType(),
        )
    }

    fn update(query: &[(CFString, CFType)], attrs: &[(CFString, CFType)]) -> OSStatus {
        let q = CFDictionary::from_CFType_pairs(query);
        let a = CFDictionary::from_CFType_pairs(attrs);
        // SAFETY: both dictionaries are live for the call.
        unsafe { SecItemUpdate(q.as_concrete_TypeRef(), a.as_concrete_TypeRef()) }
    }

    /// Create or overwrite a generic password, readable after first unlock.
    ///
    /// An existing item is updated in place — value *and* accessibility in one
    /// `SecItemUpdate` — so an item written by an older build is migrated by
    /// its next save, and there is never a moment with no item at all.
    pub fn set_password(service: &str, account: &str, value: &str) -> Result<(), keyring::Error> {
        // SAFETY: reading an immutable extern constant.
        let data = (key(unsafe { kSecValueData }), CFData::from_buffer(value.as_bytes()).into_CFType());

        let mut add = identity(service, account);
        add.push(accessible());
        add.push(data.clone());
        let add = CFDictionary::from_CFType_pairs(&add);
        let mut result: CFTypeRef = std::ptr::null();
        // SAFETY: `add` is live for the call; `result` is only written on
        // success and is null here because no kSecReturn* key was set.
        let status = unsafe { SecItemAdd(add.as_concrete_TypeRef(), &mut result) };

        let status = if status == ERR_SEC_DUPLICATE_ITEM {
            update(&identity(service, account), &[accessible(), data])
        } else {
            status
        };
        if status == 0 {
            Ok(())
        } else {
            Err(status_to_keyring_error(status))
        }
    }

    /// Move an existing item to the after-first-unlock class, leaving its value
    /// alone. Atomic — a single `SecItemUpdate` — so a failure can never lose
    /// the secret. A missing item is not an error.
    ///
    /// Items written before this module existed carry `WhenUnlocked`; this is
    /// how they get migrated without waiting for the next login. Only succeeds
    /// while the device is unlocked, which is exactly when the read that
    /// precedes it succeeded.
    pub fn relax_accessibility(service: &str, account: &str) -> Result<(), keyring::Error> {
        match update(&identity(service, account), &[accessible()]) {
            0 | ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            status => Err(status_to_keyring_error(status)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_keychain_is_storage_access_not_platform_failure() {
        // `secrets::map_err` and `is_available` treat NoStorageAccess as
        // "unavailable" — the non-destructive restore outcome.
        assert!(matches!(
            status_to_keyring_error(ERR_SEC_INTERACTION_NOT_ALLOWED),
            keyring::Error::NoStorageAccess(_)
        ));
    }

    #[test]
    fn missing_item_is_no_entry() {
        assert!(matches!(status_to_keyring_error(ERR_SEC_ITEM_NOT_FOUND), keyring::Error::NoEntry));
    }

    #[test]
    fn unknown_status_is_platform_failure() {
        assert!(matches!(status_to_keyring_error(-1), keyring::Error::PlatformFailure(_)));
    }
}
