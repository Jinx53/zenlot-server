# Excel report export (SCRUM-101): deploy notes

Traders pick reports (trade history, journal, calendar, analytics) and a date
range in the app. The server builds one `.xlsx` (one sheet per report) in a
BullMQ worker, stores it privately in Cloudflare R2 for 24 hours and emails a
signed download link to the account's verified email. Nothing is attached and
the address can't be changed. It ships dark behind `EXPORT_ENABLED`.

## Order

1. Deploy and run `20261229120000_report_export` (additive: one new table).
2. Set the environment below on staging, keep `EXPORT_ENABLED=false`, deploy.
3. Add an R2 lifecycle rule as a backstop: delete objects with prefix
   `exports/` after 1 day. The worker already deletes each file when its link
   expires (delayed job plus a 15-minute sweep); the rule covers a lost queue.
4. Turn on `EXPORT_ENABLED` for staging, request an export from the app, open
   the link, then wait for (or force) expiry and open it again.
5. Ship app builds with the Export reports screen; it appears only while
   `GET /export/v1/capabilities` says `enabled`.

## Environment

| Variable | Purpose |
| --- | --- |
| `EXPORT_ENABLED` | Kill switch, default off. |
| `EXPORT_LINK_SECRET` | HMAC key for links, 32+ characters. Rotating it invalidates every open link. |
| `EXPORT_PUBLIC_BASE_URL` | API origin put in the email, e.g. `https://api.zenlot.net`. |
| `EXPORT_R2_BUCKET` | Optional own bucket; defaults to `IMPORT_R2_BUCKET` under `exports/`. |
| `EXPORT_MAX_ROWS` | Row cap across sheets (default 50,000). |
| `EXPORT_MAX_BYTES` | File size cap (default 20 MB). |
| `EXPORT_MAX_RANGE_DAYS` | Longest range (default 3,660 days). |
| `EXPORT_REQUESTS_PER_HOUR` | Per user (default 3); one export at a time. |
| `EXPORT_STORAGE=local` | Local development only; refused in production. |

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
- `GET /export/v1/download?token=…` (public; the link is the credential). A valid
  link redirects to a 5-minute R2 URL. An expired or invalid link shows a page
  (EN, FR, ES, HI) whose button opens the app at Export reports
  (`https://zenlot.net/open?next=export`).

When nothing will arrive (too large once built, or failed after 3 attempts),
the trader gets a short email saying why and what to try.
