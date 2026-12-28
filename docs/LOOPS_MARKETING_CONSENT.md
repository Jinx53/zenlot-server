# Loops marketing consent (development draft — do not enable)

This is a deliberately conservative backend foundation, not a launch-ready
marketing integration. Existing AWS SES security, account/welcome, verification,
reset, and other transactional emails remain unchanged. No Loops transactional
email, event, campaign, workflow, or audience import is implemented.

## Contract and data minimization

`GET /marketing/preferences` and `PUT /marketing/preferences` use the existing
authenticated owner-only session; no account/email identifier can be supplied
by the client. GET returns two choices (default false), revision, enabled,
eligible, current notice version, syncState, and canAddChoices. A GET creates
nothing. PUT accepts partial boolean choices, current revision (stale writes
return 409), and for any affirmative choice the current noticeVersion. Null,
string booleans, unknown parameters, and unverified or inactive accounts are
rejected. The email must be uniquely associated with the verified account
(case insensitive). Old app clients and signup paths do not send consent,
and are not opted in. No backfill.

Suggested separately unchecked preferences for future frontend owner review:

- Product Updates: “Email me occasional Zenlot product updates.”
- Trading Tips: “Email me educational trading tips from Zenlot.”

The notice must explicitly say these are optional marketing emails, identify
Zenlot, explain how to withdraw at any time (including unsubscribe links),
and link the approved privacy notice. A notice version is required when granting
permission and recorded with per-topic grant/revocation timestamps.
Final wording, consent UI, localization, and privacy review are release gates.

The only exported data is current verified email, environment-namespaced Zenlot user UUID and
the two boolean mailing-list choices. No names, balances, journals, trades,
analytics events, or provider credentials are sent to the client. Consent records
retain an email fingerprint (not another copy of the address), timestamps,
current choices, revision, and minimal sync state. The database trigger revokes
atomically on email change, verification loss, scheduled/soft delete and hard
delete irrespective of which API path or old app version changes the account.
On hard deletion the temporary sync record persists only to remove the remote
contact, then is purged once remote absence is verified. A no-recreation
marker remains for an extant account.

## Safe provider behavior and remaining release blocker

Provider docs:

- https://loops.so/docs/api-reference/update-contact
- https://loops.so/docs/contacts/properties
- https://loops.so/docs/webhooks
- https://loops.so/docs/api-reference/examples/contacts

Loops documents that ordinary Update Contact is an unconditional **upsert**.
Setting `subscribed:true` can silently re-subscribe a previously opted-out
contact; a missing remote contact may be recreated. Self-unsubscription from
a mailing list cannot be reversed by the team, and the contact can only rejoin
a public list via the preference center. These two lists are private.

This draft therefore only makes a positive write on **first** explicit opt-in:
find by user UUID and email (must both be absent), persist an attempt marker,
then Create Contact (duplicate-safe). No upsert of positive preferences,
no suppression removal, no automatic recreation after remote deletion. An
ambiguous timeout cannot trigger another Create request. Provider reads
reconcile global and topic-level unsubscribe as authoritative; regular reads
and stale local preferences can never override them. An existing provider
record before creation or an identity mismatch stops for operator review
instead of adopting or changing it. Remote identity includes the UUID and
email fingerprint; after confirmation the provider contact ID is also checked.

Local opt-out of either topic is sent only as negative list membership; both
off sets `subscribed:false`. The update never includes an email or any true
choice. No global audience sends should be configured. Account change/deletion
removes the previously owned provider record using its UUID; no transfer of
consent to a new address. Operator must not edit contact UUIDs externally.

**A second positive topic after the first create, rejoining after any
unsubscribe, and subscribing after a changed email are explicitly blocked
(409, canAddChoices=false) until a safe verified re-consent path exists.**
We deliberately do not pretend conditional membership writes exist. This is
a release blocker: before exposing a complete two-choice feature, validate the
private-list rejoin semantics with Loops and use a verified user-owned
preference-center flow or another safe provider design. Do not change
the private lists to public without owner approval.

Provider unsubscribe works immediately in Loops. Reconciliation uses
hourly nominal indexed due checks (five records per minute, so a large
backlog can extend UI propagation). No inbound webhook is installed/configured
in this draft; this is safe against **automatic re-subscription** because
no positive updates ever occur. For responsive UI and operational confidence,
verify the provider's signed contact unsubscribe/deleted and list-unsubscribed
webhooks, replay handling and dedicated endpoint before launch, or explicitly
accept the measured reconciliation lag. Loops only allows one webhook
endpoint per account. External unsubscribe state is not immediately reflected
in app until sync completes. User-facing UI must say pending while unsynced.

## Configuration and rollout

Defaults are off; missing/mismatched configuration fails closed. Set up an
independent Loops team/key and two private list IDs for each environment.
Never use production keys or real customer email addresses in staging or local
QA. No API key or real list ID is committed. Keep one key server-side only.

```text
LOOPS_MARKETING_ENABLED=false
LOOPS_MARKETING_SYNC_ENABLED=false
LOOPS_MARKETING_ENVIRONMENT=
LOOPS_API_KEY=
LOOPS_PRODUCT_UPDATES_LIST_ID=
LOOPS_TRADING_TIPS_LIST_ID=
LOOPS_MARKETING_TEST_USER_IDS=
```

LOOPS_MARKETING_ENVIRONMENT must equal the explicit SENTRY_ENVIRONMENT;
allowed values local, staging, production. Two distinct list IDs are
required. Staging additionally requires an explicit synthetic UUID allowlist,
while contact userIds include the environment prefix to prevent accidental cross-environment mutation. Both flags must be true for any export or positive preference
write; the API allows existing opt-outs while disabled, but they cannot reach
the provider while sync is disabled.

Before release:

1. Review frontend choices, notice, account-deletion/privacy policy, contact
   retention, applicable marketing rules, and safe later-topic/rejoin path.
2. Confirm no audience import, signup workflow or automatic email is running;
   verify exact team/list isolation and approved sending domain/DNS. Loops
   free-tier quota/recipient count remain an operator constraint; do not
   purchase or upgrade automatically.
3. Apply the additive migration in protected staging after backup. The trigger
   is compatible with old API versions; do not remove or roll back the migration
   destructively. Use synthetic recipients and a separate test team only after
   owner approves real API testing. Verify actual provider semantics for
   opt-outs, missing/duplicate contacts, suppression, list privacy, deletion,
   unsubscribe-link flow and no email sent by contact create.
4. Verify pending/retry/blocked/action-required metrics, oldest due record age,
   sync capacity/plan and operator alert routing. Run actual frontend staging
   test against these endpoints. Confirm external unsubscribe delivery and
   UI state; confirm re-consent path and consent copy version.
5. Only enable after explicit approval. Campaigns must always target exactly the
   intended list, never the entire audience or a critical-notice override.
   Before any campaign, confirm the revocation/cleanup backlog is empty and
   provider status matches the consent list. Disable campaigns/automations first
   if provider sync fails or is paused. There is no distributed transaction
   between Loops and PostgreSQL: an opt-out or deletion during an in-flight
   create triggers compensating cleanup on the next sweep.

The bounded worker uses a single minute BullMQ repeat trigger, five indexed
rows per sweep, per-row lease/revision, four-second HTTP timeout, and capped
backoff. After eight consecutive failures it reports action-required and
checks daily; pending withdrawals must be actively resolved before marketing
sends. No queue payload contains an email. Consent body and provider contact
URLs are excluded from diagnostic telemetry.

For rollback/disable, stop campaigns/workflows and verify remote opt-outs
before turning off the flags. Old API does not write provider data. Keep the
additive consent table and revocation trigger (especially pending deletions);
do not erase consent evidence or attempt markers, and do not restart marketing
until the backlog and provider state are reconciled. No independent deployment
or live-contact creation is authorized by this draft.
