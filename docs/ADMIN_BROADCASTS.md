# Administrative service announcements

This operator-only tool sends plain-text **service announcements** to Zenlot's
in-app notification inbox and optionally to opted-in phone alerts. It is not a
marketing campaign tool and must not contain private data or trading advice.

## Deployment guardrails

The UI is intentionally separate from account management. Production user deletion
remains disabled in the existing admin portal. Access requires a real authenticated
admin, role check and an independent explicit broadcast-admin UUID allowlist. The
admin website must remain behind Cloudflare Access. The API only reads its own
environment's database; it does not accept external credentials or destination URLs.

Set each API's environment independently; do not reuse production credentials or
push tokens in staging. Verify database identity and UTC timezone before enabling.
Apply the additive broadcast migration using the approved migration workflow.

| Variable | Meaning |
|---|---|
| `ADMIN_BROADCASTS_ENABLED=false` | Off by default; independently enable after review. |
| `ADMIN_BROADCAST_ENVIRONMENT=` | Exactly `local`, `staging`, or `production`; must agree with server's deployment environment. |
| `SENTRY_ENVIRONMENT` | `staging` or `production` (local optional); a second fail-closed deployment check. |
| `ADMIN_BROADCAST_ADMIN_IDS=` | Comma-separated real administrator UUIDs for this environment. |
| `ADMIN_BROADCAST_PUSH_ENABLED=false` | Off by default. Enable only after environment-specific app/Expo token isolation is verified. |
| `ADMIN_BROADCAST_TEST_ONLY=false` | For verification set `true` on staging/local; **all-user previews, confirmations and deliveries are refused**. Never set it on production. |
| `ADMIN_BROADCAST_TEST_USER_IDS=` | Approved **disposable synthetic** account UUIDs, comma-separated. Invalid/empty lists deny test audiences. Never add real users for testing. Production cannot use this route. |

A preview expires after 10 minutes. It snapshots up to 5,000 eligible active users
by ID without returning their identity or tokens, or exactly one explicitly
allowlisted synthetic recipient in test mode. Phone eligibility at preview is an
upper bound; the user must have opted in to announcement phone alerts, enabled
master phone alerts, and have an enabled device token. Quiet hours and later
opt-outs/deletions are rechecked at delivery. Inbox announcements use their own
category (on by default, can be turned off). Phone opt-in is off by default and
turning off announcements revokes it. Older clients use the generic inbox display;
new mobile settings expose the separate controls. Do not use phone alerts for
marketing consent.

The admin confirms the exact preview count and environment; production requires
`SEND <count> PRODUCTION`. Confirming stores a durable campaign and audit record.
Schedules are UTC instants up to 30 days out and are swept minutely by the existing
BullMQ backend. Campaign/recipient leases and stable inbox event IDs prevent
concurrent duplicate delivery. The worker revalidates environment, role/allowlist,
audience/test allowlist, age, and user eligibility; stale or revoked campaigns
expire. A cancelled queued campaign cannot send. Push is attempted only after a
new inbox record commits. Uncertain transport outcomes are not retried blindly;
Expo acceptance is not guaranteed handset delivery. History exposes counts only.

## Synthetic staging verification (do not broadcast to real users)

1. Review/pin exact candidate SHA. Save current staging image tag and protected
   environment file. Agree on staging-only additive migration and temporary
   rollout; this workflow automatically migrates on API start. No dev release
   promotion, production deployment, or paid native build is needed.
2. Create a temporary synthetic administrator and one synthetic recipient on
   staging (Mailpit only). Use dedicated broadcast admin allowlist and the single
   approved synthetic test UUID; set test-only true and phone alerts false.
3. Verify capabilities return `testOnly: true`, reject all-user, wrong environment,
   wrong role and unrelated UUID. The admin UI must show the test-only banner,
   hide/disable all-user selection, preview exactly one account and require
   confirmation. Use a test title/body; test schedule and actual inbox on the
   synthetic account, check deduplication on retry and no other recipients.
4. Revoke test permission and ensure new previews are denied; verify cleanup of
   synthetic account and test campaign. Restore previous environment and image;
   verify `/health`. The additive schema is compatible with the prior API, and
   must not be removed automatically during image rollback.

No production broadcast or staging all-user send is part of this test.
