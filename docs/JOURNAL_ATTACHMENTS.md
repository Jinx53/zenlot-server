# Journal V3 Phase 3 — attachments (SCRUM-86)

## Release boundary

Backend-first additive migrations. Uploads are **off by default**. Do not deploy the
mobile V3 phases individually to production; release together after their combined
staging checks. Apply the migrations before enabling uploads. Do not roll back to a
server that can cascade-delete V3 journal content after enabling writes.

One private S3-compatible bucket per environment, not the public media/welcome-image
bucket. R2 uses the S3 API endpoint, region `auto`, bucket-scoped credentials.
S3 uses its regional endpoint (or default SDK endpoint), region and IAM role or scoped
credentials. Required permissions: GetObject, PutObject, DeleteObject, ListBucket on
the attachment bucket only. No public read, public custom domain, or CDN cache.
Permit browser origins explicitly in bucket CORS for PUT/GET/HEAD and required
headers (Content-Type, x-amz-*), expose ETag where needed. Native apps do not need CORS.
Do not copy keys from one environment to another.

Environmental configuration: `ATTACHMENT_UPLOADS_ENABLED=true` only after the other
checks; `STORAGE_PROVIDER=r2|s3`, `STORAGE_BUCKET`, `STORAGE_REGION`,
`STORAGE_ENDPOINT`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`. Use
`BACKGROUND_DATABASE_URL` direct Postgres for bounded verification and the cleanup
worker to avoid Accelerate limits.

## Contract

All routes use authenticated `accessToken`; no client-declared user ID is trusted.
File names max 255; PDF, JPEG, PNG, HEIC only. Maximum 10 MiB (10,485,760 bytes) and ten
ready files per resource, enforced transactionally. Pending attempts limited to 20 per
account. Files are private. Never persist a signed URL or include it in logs.

- POST /attachments/upload-url: `{id: UUID, filename, contentType, byteSize}`. Status
  pending includes `uploadUrl` and `uploadHeaders`; PUT the raw file to URL with those
  headers, valid five minutes. SigV4 signs both content-type and exact Content-Length; browser Blob and native file upload transports set Content-Length themselves. The client should not add Content-Length as a manual header. Status uploaded (verified, not yet linked) or ready
  has no URL; call complete directly. UUID identifies a single file attempt.
- POST /attachments/:id/complete: `{tradeId}` **or** `{journalId}` (standalone only).
  HEAD checks size, copies staging bytes conditionally by ETag into a server-only
  immutable object key, then verifies final size and first signature bytes. The
  service never proxies the whole file. Copy metadata sets canonical MIME, no-store
  and encoded Content-Disposition; signed GET URLs do not include filenames. Verification holds only an attachment row,
  with bounded SDK operations; short DB-only publication rechecks parent ownership,
  capacity and status. Retry of a completed same-owner file returns same metadata.
- GET /attachments?tradeId=... or journalId=... lists ready metadata.
  GET /attachments/:id/download supplies fresh signed GET (15 minutes, no-store).
  DELETE /attachments/:id durably deletes metadata. Missing/foreign IDs both 404.
  Repeating deletion after a lost response can treat 404 as gone.
- Trade and journal list/search/details include attachmentCount; trade includes
  hasJournal. Trade appears as a projected journal when note, ready attachments or
  reflection exist. Separately linked legacy journals remain distinct. No attachment
  metadata belongs to tags or editor-state JSON.
- POST /journal optionally accepts `clientRequestId` (1–128 alnum/hyphen): retries
  return the same journal and `clientRequestReplayed:true`, preserving newer contents.
- DELETE /trade/:id?journalDisposition=keep_note|delete_everything. When no journal was
  shown in the confirmation, additionally use `expectedHasJournal=false`. Server
  rechecks under trade/user lock; newer journal content triggers refusal. Legacy
  omitted choice refuses attached/linked/reflected trades, but still deletes note-only
  or empty trades. Keep note creates a standalone journal only for trade-owned content;
  preserves note, tags, reflection, reuses ready object keys; clears separately linked
  journals' tradeId. Same transaction deletes trade and performs existing PnL reversal.
  Explicit lost-response retries return the original keptJournalId. The client must show
  update/changed-journal error and reconcile the list rather than claim success.

Stable API codes include ATTACHMENT_LIMIT, ATTACHMENT_TOO_LARGE,
ATTACHMENT_INVALID_FILE, ATTACHMENT_UPLOAD_EXPIRED, ATTACHMENT_TARGET_UNAVAILABLE,
ATTACHMENT_STORAGE_UNAVAILABLE, ATTACHMENT_UPLOADS_DISABLED,
TRADE_DELETE_UPDATE_REQUIRED, TRADE_DELETE_JOURNAL_CHANGED, TRADE_KEEP_NOTE_INVALID.
Client localizes the codes. Raw storage errors and filenames are not telemetry fields.

## Storage lifecycle / retry

Object keys are `users/{userId}/attachments/{opaqueServerUUID}` and a separate
`/pending` staging suffix. Ready key is never exposed for PUT; outstanding client PUT
cannot overwrite ready bytes. Each verification reserves a fresh immutable destination in the durable deletion outbox before starting CopyObject, and promotes that key in the same transaction that cancels its orphan reservation. An uncertain/late CopyObject can never overwrite a retried ready object. Verification records verifiedAt before publishing owner.
A verified but not-yet-published file is still pending and can safely retry.

A daily BullMQ job removes only pending rows older than 24h with neither resource owner.
Deletion triggers atomically add durable outbox records when attachments, journals,
trades or accounts are deleted. No FK to an owner can cascade away this work. The
worker checks live references; asynchronous deletion retries indefinitely with bounded
backoff. Staging deletion waits beyond upload URL expiry to avoid a late PUT resurrecting
temporary bytes. Ready keys are not deleted on reparent. Monitor backlog/error logs;
storage disabled or unavailable must not turn failed deletion into success.

Retired IDs are written only after an initialized attachment is actually deleted,
by the durable DB trigger. They contain opaque UUIDs/timestamps only, no owner or
file metadata. Arbitrary missing-ID cancellation instead writes a 24h owner-local
record (max 100 active/account; when saturated no fresh attempt starts until expiry,
so an unrecorded cancel cannot race through). Expired cancellation records are
removed during cleanup or when another unknown cancellation is checked; account
deletion cascades them. Other accounts cannot read or be blocked by these records.
Initial insert and cancel-before-initialization are serialized by attempt ID.
Re-selecting starts a fresh UUID.

For an R2→S3 switch: copy using administrator-side rclone, pause initiation, drain or
expire pending attempts (including in-flight URL TTLs), process all due deletion outbox
work, then catch up with a verified one-way copy. Retain private old bucket during rollback
window. Verify ready rows against copied keys/count, switch STORAGE_* settings, test
fresh signed reads and writes, then enable initiation. Never allow old pending or outbox
keys to direct cleanup into a different environment.

## Local integration

Use only isolated Postgres/Redis/S3-compatible testing services, separate disposable
synthetic accounts; not actual staging or prod credentials. Run Prisma migrations in
the local disposable DB. The gated integration test requires DB named scrum86 on
loopback, explicit API and storage ports, S3-compatible emulator bucket scrum86-private, test
credentials S3RVER/S3RVER. S3rver validates expiry but does not implement SigV4
cryptographic verification. For signature enforcement use S3Proxy configured
for aws-v4 (https://github.com/gaul/s3proxy) or a strict S3-compatible emulator
and set ATTACHMENT_STRICT_SIGNATURE=1. Example:

    ATTACHMENT_INTEGRATION=1 \
    ATTACHMENT_TEST_DB_URL=postgresql://scrum86:LOCAL_ONLY@127.0.0.1:54399/scrum86 \
    ATTACHMENT_TEST_API_PORT=30186 ATTACHMENT_TEST_STORAGE_PORT=45686 \
    yarn test --runInBand src/attachments/attachments.integration.spec.ts

It exercises actual local HTTP/API authentication and S3 requests, real migration
constraints and SQL transaction rollback, account isolation and cascade cleanup,
limits, pending retry/cancel, late upload during deletion, immutable ready keys,
same-key Keep note, expired signed links and lost response. MinIO/Cloudflare deployment,
physical devices/old released app against staging, access token scope and CORS remain
release checks; no paid CI or production deployment is required here.

R2 S3-compatible API reference: https://developers.cloudflare.com/r2/api/s3/api/ (CopyObject supports source ETag conditions and metadata replacement; GetObject supports ranged reads).
