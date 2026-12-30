# Loops marketing consent (development draft — do not enable)

This is a deliberately conservative backend foundation, not a launch-ready
marketing integration. Existing SMTP security, account/welcome, verification,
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

Provider unsubscribe works immediately in Loops. A signed revocation-only
webhook at `POST /marketing/webhooks/loops` accepts the documented
`contact.unsubscribed`, `contact.deleted`, and
`contact.mailingList.unsubscribed` events. The endpoint verifies the HMAC
over the exact raw body, signed event ID and timestamp (five-minute
tolerance, multiple signatures supported), environment-prefixed identity,
email fingerprint, known provider contact ID, event date and exact list
mapping. It stores only a hashed event receipt, not event bodies or addresses;
duplicates cannot replay a preference transition. Receipts expire
opportunistically after 30 days (longer than the provider retry window).
Signed positive membership events are ignored: these can also be caused
by an administrator or API and do not independently prove consent.
Same-identity negative events within the original contact epoch are monotonic,
even when delivered out of order. Remote deletion blocks recreation and
does not cancel an account's already-pending remote deletion cleanup.

The webhook is separately flag-gated and can receive revocations while
outbound export is stopped. Run the provider-signed test in an isolated team
before production. Loops only allows one webhook endpoint per account.
Periodic reconciliation (hourly nominal indexed due checks, five contacts
per minute) remains a fallback if provider webhook delivery fails. Large
backlogs can delay fallback UI propagation. User-facing UI must say pending
while unsynced. Do not run campaigns if provider revocation/backlog checks
are stale, or if the webhook is disabled/unreachable.

### Re-subscription / later-topic decision

Official Loops list docs distinguish two cases:

- An existing subscribed contact can join an additional list they have
  never self-unsubscribed from. However, the API update endpoint is an
  unconditional upsert; there is no documented atomic conditional
  update-only or version precondition. Do not add a positive list value
  until a controlled provider test confirms a **userId-only** request
  (no email, no global subscribed field) against a missing/deleted contact
  cannot create a deliverable contact, including a deletion race. Ask Loops
  to confirm this behavior contract. Never turn global subscribed true on
  from routine synchronization.
- A contact that self-unsubscribed from a private list cannot be added back
  by the team/API. They can rejoin a **public** list themselves through
  the contact-specific Preference Center supplied in a previous marketing
  email. Public means every existing audience contact can discover the
  topic; it does not make the contact list or addresses public. Product
  Updates and Trading Tips are general topics, so public visibility could
  make sense, but it requires the owner's decision and a verified
  user-owned rejoin flow. Do not expose a public signup form by default.
  Loops' public forms can add an existing contact to new lists, but their
  double-opt-in documentation covers **new** contacts via forms, not API
  or all existing-contact changes. Existing form contacts cannot update
  their user ID. Consequently a form is not enough to prove a current
  Zenlot user initiated a later choice; it must not be treated as a
  reliable re-subscription endpoint without additional verification.

These paths are recommendations for provider verification, not implemented
positive writes. The signed webhook deliberately rejects affirmative state
changes; it cannot distinguish a user-owned Preference Center subscribe
from an administrator/API subscribe based on the documented payload.
If we adopt a provider-owned rejoin flow, design explicit pending app
intent with a consent version/current email identity, a user-owned
confirmation, provider state check, and reliable source/actor proof before
a true app choice is recorded. The current draft intentionally blocks
later affirmative choices and will revoke a provider membership not
present locally. Do not manually change a contact's subscribed state to
work around this release gate.

Provider verification matrix (isolated synthetic test team only):

- User-ID-only positive list update against known, nonexistent and deleted
  contacts, including an unsubscribe/delete race; no global subscribed
  setting and no email supplied.
- Add never-selected topic versus rejoin self-unsubscribed topic; global
  opt-out and hard-bounce/complaint suppression remain respected.
- Public Preference Center link after a previous topic/global unsubscribe,
  ability to rejoin and whether there is a supported authenticated link
  retrieval path from the app. Confirm link cannot be guessed or shared
  as another user's consent.
- Existing-contact form submission, consent confirmation and webhook
  source/actor semantics; confirm positive events can be reliably
  attributed to the user before using them. Do not infer affirmative consent
  merely from a provider list becoming true.
- Confirm all actual campaign and workflow eligibility respects current
  provider global/list unsubscribe, and any app-side send eligibility
  gate, at send time.

Official references:

- https://loops.so/docs/contacts/mailing-lists
- https://loops.so/docs/contacts/double-opt-in
- https://loops.so/docs/forms/simple-form
- https://loops.so/docs/api-reference/update-contact
- https://loops.so/docs/webhooks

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
LOOPS_MARKETING_WEBHOOK_ENABLED=false
LOOPS_SIGNING_SECRET=
```

LOOPS_MARKETING_ENVIRONMENT must equal the explicit SENTRY_ENVIRONMENT;
allowed values local, staging, production. Two distinct list IDs are
required. Staging additionally requires an explicit synthetic UUID allowlist,
while contact userIds include the environment prefix to prevent accidental cross-environment mutation. Both flags must be true for any export or positive preference
write; the API allows existing opt-outs while disabled, but they cannot reach
the provider while sync is disabled. Inbound signed revocations may remain
enabled independently with explicit environment/list configuration and a
server-only signing secret. Enable only the three revocation events specified
above in the isolated provider settings; no positive events are necessary.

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

## Explicit request-to-re-subscribe (support review, not consent)

A verified active account that cannot directly add a topic (prior attempted
contact creation, blocked or action-required state) may request human review
of an OFF topic. The user is told that this does not subscribe them or
change their marketing preferences. Identity cleanup must be complete
before requesting review. No actual provider writes are performed by any
request/review endpoint.

- GET and PUT `/marketing/preferences` additionally return
  `resubscribeRequestsEnabled` (per-account capability) and
  `resubscribeRequests` (latest request per topic, if any).
- POST `/marketing/preferences/resubscribe-requests` with literal
  `{topic: "productUpdates" | "tradingTips", revision: number}` returns
  `{id, topic, status, requestedAt, resolvedAt}`. HTTP 200 for both newly
  created and idempotent duplicate pending requests. Only one pending
  request per account/environment/topic; the user row lock and partial
  unique index enforce this even under concurrent/replayed requests.
  Stale revision or topic already on returns 409. Unverified, malformed
  requests return 400; feature/config disabled returns 503. A resolved,
  declined or cancelled request cannot be reopened for 24 hours (429).
- The request and its audit entry are committed together. Account change,
  verification loss, or deletion cancels pending requests atomically. Hard
  deletion redacts the account ID/fingerprint from the request history.
  Resolving a request does not modify consent or send any customer email.

Admin queue (requires existing authenticated admin role, current DB role,
plus explicit marketing review UUID allowlist and environment):

- GET `/admin/marketing/resubscribe-requests?environment=staging&status=pending`.
  Accepts status pending/reviewed/declined/cancelled and optional UUID cursor.
  Returns `{environment, requests, nextCursor}`, max 50 rows oldest first.
  Rows contain request ID, topic, status, dates, environment, account UUID
  (or null after deletion), notification state and reviewer UUID. No
  email address, trading data, or provider credentials.
- POST `/admin/marketing/resubscribe-requests/:id/resolve` with
  `{environment, status:"reviewed" | "declined"}` marks the request as
  reviewed or declined, not approved for marketing. The exact same resolution
  is idempotent; an already closed request cannot be changed to another status.
  Separate admin UI is still needed if the operator wants a dashboard queue.
  Human support must follow the safe provider verification/re-consent path
  above rather than manually changing subscriptions.

### Internal support email

A dedicated minute worker reads at most five pending requests and
atomically claims one notification attempt per request. The internal email
uses the existing primary configured SMTP transport and includes request ID,
topic, Zenlot account UUID and instructions to review the admin queue.
No requester email, financial data, direct customer message, marketing
campaign, or Loops call. The subject includes the request ID for manual
correlation. The support route deliberately disables the normal email
provider fallback **only for this internal alert**: SMTP has no durable
idempotency token, so a provider error/timeout can be ambiguous.
The app records the attempt before calling SMTP; an ambiguous or interrupted
attempt is marked `unknown` and never automatically resent, avoiding a
second support email. Pending review itself remains durable in the admin
queue even if delivery was unknown. The operator should inspect the queue,
not infer receipt from the user's API success. If the request is resolved,
cancelled or invalidated before delivery, the unnecessary alert is cancelled.
An already in-flight internal email may still arrive after resolution;
support must read the latest request status. No other SMTP email behavior
is changed.

Feature and destination configuration (default disabled):

```text
LOOPS_MARKETING_RESUBSCRIBE_REQUESTS_ENABLED=false
LOOPS_MARKETING_REQUEST_ADMIN_IDS=
LOOPS_MARKETING_REQUEST_SUPPORT_EMAIL=
```

Production requires the existing `SUPPORT_EMAIL` mailbox `support@zenlot.net`
(with or without the Zenlot Support display name), `EMAIL_PROVIDER=nodemailer`
(or its default), an explicitly configured primary `SMTP_HOST` DNS hostname (not a
local/test sink), and configured sender. The provider is not hardcoded. The
internal alert uses the canonical single mailbox. Non-production requires an
explicit local Mailpit /
Mailhog SMTP host (or localhost), and a `.test` or `.invalid` sink
recipient. Staging also requires the dedicated synthetic user UUID allowlist.
Production support email cannot be used from staging/local. No runtime
secrets or shared environment changes are part of this draft.

Release checks: verify the source of truth is the admin queue, one support
attempt per unique request, consent unaffected by every review state,
recipient routing to the approved internal mailbox only, synthetic sink
delivery and no marketing/customer sends. Verify production sender/SMTP
configuration and admin access before separately enabling this feature.

### Temporary staging-only isolated provider verification

`LOOPS_MARKETING_TEST_MODE=true` is valid only for an explicitly named
staging deployment, exact synthetic marker `LOOPS_API_KEY=synthetic-test-only`,
list IDs `staging-test-product` / `staging-test-tips`, and allowlisted
synthetic account UUIDs. The provider URL is fixed to the internal Docker
alias `zenlot-loops-mock:8787`, with no live fallback. The synthetic marker
and list IDs are rejected on the real provider path. The independent support
SMTP sink uses fixed Docker alias `zenlot-loops-mail-mock:1025` and exact
email `support@marketing.test`; this never changes ordinary staging SMTP
or contacts the production mailbox. Webhook, worker and support-admin
queries are scoped to the same synthetic allowlist. Production rejects
test mode. Default false; remove all temporary configuration and test
fixtures on completion.

`scripts/qa/loops-marketing-mock.cjs` provides an isolated in-memory
contact/SMTP sink fixture for one or two explicitly approved synthetic
accounts, with no external calls and no published host ports. It accepts
only fake list IDs, fake API key, and synthetic `@example.invalid`
addresses. The SMTP fixture rejects all but the synthetic sender and
recipient and records only request ID/recipient metadata. Use a protected
staging backup, record exact prior config/image, bind the mock to a
temporary container on the existing internal network, then restore the
previous staged image/config and remove fixtures. Passing this test
validates Zenlot's staging integration only; it does not prove real Loops
provider semantics, private-list rejoin, or deliverability.
