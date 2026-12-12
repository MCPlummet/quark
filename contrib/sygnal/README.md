# Sygnal: counts pushes as alerts

`counts-push-as-alert.patch` applies to upstream Sygnal
(`matrix-org/sygnal`, built against `4700184`). It lets Quark's iOS notification
extension clear notifications read on another device while the phone is locked
(#58). See DESIGN.md § iOS: the notification service extension.

## Don't enable it yet

Every read on another device then reaches the phone as an alert push, which the
extension suppresses. Suppression needs all three of these; without them, users
see a banner on every read:

1. **The entitlement.** Apple must have granted
   `com.apple.developer.usernotifications.filtering` for the extension, and it
   must be in `QuarkNSE.entitlements` in the build users run. Quark does not
   hold it yet; without it iOS shows the push's "Notification" placeholder.
2. **Every iOS install on Quark 0.25.0 or later.** The apps below are shared by
   every installed version, and an older extension shows this push as a stray
   "Notification" that never clears.
3. **`push_type: alert`.** iOS only lets an extension silence a push sent with
   `apns-push-type: alert`, and Sygnal sends no push-type header unless it is
   configured.

## Enabling it

Apply the patch to the Sygnal the gateway runs, then opt in the Quark APNs apps:

```yaml
apps:
  tel.quark.app.ios.prod:
    type: apns
    # ...existing key settings...
    push_type: alert
    counts_push_as_alert: true
  tel.quark.app.ios.dev:
    type: apns
    # ...existing key settings...
    push_type: alert
    counts_push_as_alert: true
```

Other apps are untouched. Opted-in apps change only for counts-only
notifications (no `event_id`, no `type`) sent to `event_id_only` pushers. Those
go out as a `mutable-content` alert carrying `unread_count` and the badge,
instead of a badge-only push.

Run the patched tests with `trial tests.test_apns`.
