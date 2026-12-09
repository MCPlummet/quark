# Sygnal: counts pushes as alerts

`counts-push-as-alert.patch` applies to upstream Sygnal
(`matrix-org/sygnal`, built against `4700184`). It lets Quark's iOS notification
extension clear notifications for rooms read on another device while the phone
is locked (#58). See DESIGN.md § iOS: the notification service extension.

Apply it to the Sygnal the gateway runs, then opt in the Quark APNs apps:

```yaml
apps:
  tel.quark.app.ios.prod:
    type: apns
    # ...existing key settings...
    counts_push_as_alert: true
  tel.quark.app.ios.dev:
    type: apns
    # ...existing key settings...
    counts_push_as_alert: true
```

Other apps are untouched. Opted-in apps change only for counts-only
notifications (no `event_id`, no `type`) sent to `event_id_only` pushers.

Run the patched tests with `trial tests.test_apns`.
