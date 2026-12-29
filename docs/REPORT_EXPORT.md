# Excel report export (SCRUM-101): deploy notes

Traders pick reports (trade history, journal, calendar, analytics) and a date
range in the app. The server builds one `.xlsx` (one sheet per report) in a
BullMQ worker, stores it privately in Cloudflare R2 for 24 hours and emails a
signed download link to the account's verified email. Nothing is attached and
the address can't be changed. It ships dark behind `EXPORT_ENABLED`.

## Order

1. Deploy and run `20261229120000_report_export` (additive: two new tables,
   `reportExport` and `reportExportObject`).
2. Set the environment below on staging, keep `EXPORT_ENABLED=false`, deploy.
3. Add an R2 lifecycle rule as a backstop: delete objects with prefix
   `exports/` after 1 day. The worker already deletes each file when its link
   expires (delayed job plus a 15-minute sweep); the rule covers a lost queue.
4. Turn on `EXPORT_ENABLED` for staging, request an export from the app, open
   the link, then wait for (or force) expiry and open it again.
5. Ship app builds with the Export reports screen; it appears only while
   `GET /export/v1/capabilities` says `enabled`.

## Environment

| Variable                   | Purpose                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `EXPORT_ENABLED`           | Kill switch, default off.                                                             |
| `EXPORT_LINK_SECRET`       | HMAC key for links, 32+ characters. Rotating it invalidates every open link.          |
| `EXPORT_PUBLIC_BASE_URL`   | API origin put in the email, e.g. `https://api.zenlot.net`.                           |
| `EXPORT_R2_BUCKET`         | Optional own bucket; defaults to `IMPORT_R2_BUCKET` under `exports/`.                 |
| `EXPORT_MAX_ROWS`          | Row cap across sheets (default 50,000).                                               |
| `EXPORT_MAX_BYTES`         | File size cap (default 20 MB).                                                        |
| `EXPORT_MAX_TEXT_CHARS`    | Note, journal and reflection text one export may load (default 8,000,000 characters). |
| `EXPORT_MAX_RANGE_DAYS`    | Longest range (default 3,660 days).                                                   |
| `EXPORT_REQUESTS_PER_HOUR` | Per user (default 3); one export at a time.                                           |
| `EXPORT_STORAGE=local`     | Local development only; refused in production.                                        |

## API

- `GET /export/v1/capabilities` → `{ enabled, reports, maxRows, maxRangeDays, linkHours }`
- `POST /export/v1/reports` `{ reports, from, to }` (local dates, inclusive, profile
  timezone) → `202` with `{ id, status, email, linkHours }`. Errors carry a `code`:
  `export_disabled`, `export_unavailable`, `export_email_not_verified`,
  `export_range_invalid`, `export_range_in_future`, `export_range_too_long`,
  `export_too_large` (`413`, with `totalRows`, `maxRows`, `rowsByReport`,
  `suggestedDays`, `largestReport`), `export_in_progress` (`409`),
  `export_rate_limited` / `export_capacity` (`429`, `retryAfterSeconds`).
- `GET /export/v1/reports/:id` and `GET /export/v1/reports/latest` → status:
  `QUEUED`, `GENERATING`, `SENT`, `TOO_LARGE`, `FAILED`, `EMAIL_FAILED`, `EXPIRED`.
  `email` is the account's current address (where the next export goes), and
  `sentToCurrentEmail` says whether an issued link went to it. A `TOO_LARGE`
  export carries `tooLarge: { reason: rows | text | bytes, atLeast, limit,
suggestedDays }`, worked out from its own dates.
- `GET /export/v1/download?token=…` (public; the link is the credential). A valid
  link redirects to a 5-minute R2 URL. An expired or invalid link shows a page
  (EN, FR, ES, HI) whose button opens the app at Export reports
  (`https://zenlot.net/open?next=export`).

When nothing will arrive (too large once built, or failed after 3 attempts),
the trader gets a short email saying why and what to try.

## Safety and limits

- **Attempts are fenced.** Each worker attempt claims the row with its own
  lease token and writes its own object (`exports/<exportId>/<lease>.xlsx`).
  Every later change checks the lease, so an attempt that a redelivered job
  or the sweep took over deletes only its own file and sends nothing. Only
  one attempt can issue the link. A worker that crashes after uploading can
  leave an orphan object, which the R2 lifecycle rule above removes.
- **No file is lost to cleanup.** An attempt records its object in
  `reportExportObject` before the upload starts. That table has no relation to
  the export or the account, so it outlives both. The sweep deletes every
  recorded file that no link or running attempt needs, and drops a record
  only after a delete that comes 30 minutes after the record was made, when
  no upload of it can still land (uploads time out after 5 minutes). Account
  deletion deletes every recorded file and fails, then retries, if one delete
  fails.
- **Storage URLs never outlive the link.** The presigned URL's lifetime is the
  smaller of `EXPORT_DOWNLOAD_URL_TTL_SECONDS` and the link's remaining time.
- **Expiry jobs are per attempt.** A job for an earlier attempt's file deletes
  only that file; a job that fires before the file's own expiry reschedules.
- **The global cap is atomic.** Admission takes a short transaction-scoped
  advisory lock (`pg_advisory_xact_lock(94000101)`), so `EXPORT_MAX_QUEUED`
  holds across users.
- **The link is bound to the recipient.** The expiry job is scheduled first;
  then one transaction share-locks the user row, re-reads the account and
  issues the link with an HMAC of the address and the account's
  `authVersion`, which every email or credential change moves. Just before
  the email goes, the worker checks again that it still owns the export and
  the account is unchanged, and sends nothing otherwise. A download is
  refused, and the file deleted, if the email or `authVersion` changed, the
  email is unverified, or deletion has started, so a link doesn't come back
  if the email is changed back. The status endpoints report `linkUsable` and
  `linkEndedReason` (`expired`, `email_changed`, `access_changed`) from the
  same checks as the download. Problem emails go to the account's address as
  it is when they are sent. The sweep only fails an export in the exact state
  it read.
- **Memory is bounded.** Each export reads from one read-only, repeatable-read
  snapshot (a transaction of up to 5 minutes), so what the database measures
  first is exactly what the pages return. Before reading, the database measures the full
  length of every note, title and reflection the export would read, and the
  rich editor JSON blank notes would fall back to; over `EXPORT_MAX_TEXT_CHARS`
  (or four times that in JSON bytes) nothing is read. Source rows are then
  read in pages and counted, with note text, against `EXPORT_MAX_ROWS` and
  `EXPORT_MAX_TEXT_CHARS`; calendar and
  analytics read closed trades without any note text; rich editor states are
  read only for rows with no plain text, 50 at a time. The workbook is
  streamed, pauses every 250 rows so other requests are served, and stops
  shortly after it passes `EXPORT_MAX_BYTES` (the zip output trails the rows
  by its buffers). The worker builds one export at a
  time per API process. Measured locally against PostgreSQL: a 40,000-trade
  export with notes added about 95 MB to the process at its peak, and a
  refused export at the text limit about 120 MB.
