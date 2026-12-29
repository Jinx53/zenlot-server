# MT4 historical import (SCRUM-94): deploy notes

Phase 1 imports closed trades from the native MetaTrader 4 desktop history
report (Account History → All History → Save as Report). It ships dark: every
flag defaults off.

## Order

1. Deploy the settlement-evidence PR (`20261228180000_trade_settlement_evidence`)
   and its migration first. Nothing else depends on the import being on.
2. Deploy this PR and run `20261228181000_mt4_import` (additive; plan fields
   become nullable, manual validation is unchanged) and
   `20261229060000_import_item_decided_at` (adds a nullable column) and
   `20261229080000_import_item_regrade_pending` (adds a defaulted column and
   an index). Flags stay off.
3. Ship app builds that send `x-zenlot-trade-contract: 2`. Older builds never
   receive imported trades (they are filtered out of `/trade` responses).
4. Turn on `IMPORT_ENABLED` for staging, verify, then `IMPORT_COMMIT_ENABLED`,
   then `IMPORT_WEB_ENABLED` once the web uploader is hosted.

A `link` decision must send `candidateRevision` (the candidate's `revision`
from the item list); a stale revision gets `409 candidate_changed` and the app
reloads the rows.

Merging to `dev` is not a production release.

## Environment

| Variable | Purpose |
| --- | --- |
| `IMPORT_ENABLED` | Uploads and parsing (default off) |
| `IMPORT_COMMIT_ENABLED` | Confirm/commit into History (default off) |
| `IMPORT_WEB_ENABLED` | Web uploader code exchange and cookie sessions (default off) |
| `IMPORT_WEB_ORIGINS` | Exact HTTPS origin(s) of the web uploader, comma-separated; also added to CORS |
| `IMPORT_ACCOUNT_KEY_SECRET` | HMAC secret for broker account identity (required; keep stable) |
| `IMPORT_ACCOUNT_KEY_VERSION` | Version of that secret (default 1) |
| `IMPORT_R2_ACCOUNT_ID`, `IMPORT_R2_BUCKET`, `IMPORT_R2_ACCESS_KEY_ID`, `IMPORT_R2_SECRET_ACCESS_KEY` | Private R2 bucket for raw reports; optional `IMPORT_R2_ENDPOINT` |
| `IMPORT_STORAGE=local` | Local disk instead of R2 (refused when `NODE_ENV` is production) |
| `IMPORT_MAX_ROWS` (10000), `IMPORT_PARSE_TIMEOUT_MS` (60000), `IMPORT_PARSER_MEMORY_MB` (128), `IMPORT_MAX_QUEUED` (20), `IMPORT_UPLOADS_PER_HOUR` (10), `IMPORT_BATCH_SIZE` (200), `IMPORT_PREVIEW_TTL_MS` (24h), `IMPORT_UPLOAD_TTL_MS` (15m) | Limits |

Without R2 credentials and the account-key secret, `/import/v1/capabilities`
reports `enabled: false` and uploads are refused.

## R2 bucket

Private bucket, separate per environment, no public access or website
endpoint. Add a lifecycle rule that deletes objects under `imports/` after
1 day as a backstop; the server deletes each object as soon as its preview
is saved, fails or is cancelled.

## Production Nginx (not in this repo)

The Nginx default request body limit is 1 MB. The import route needs room for
a 10 MiB file plus multipart overhead:

```nginx
# Inside the api.zenlot.net server block, next to `location /`
# (see DEPLOYMENT_NGINX_REVERSE_PROXY_EACCES_443.md for the full block).
location = /import/v1/sessions {
    client_max_body_size 12m;
    proxy_pass         http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header   accessToken $http_accesstoken;
    proxy_set_header   Host $host;
    proxy_set_header   X-Real-IP $remote_addr;
    proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Keep the global limit as it is. Staging uses Caddy (`deploy/staging/Caddyfile`),
which has no default body limit. Verify after the change: a 10 MiB report is
accepted and an 11 MB one gets `413 file_too_large`.

## API (v1)

`/import/v1/capabilities`, `POST /sessions` (multipart `file`, `surface`;
`Idempotency-Key` header), `GET /sessions/:id`, `GET /sessions/:id/items`,
`PATCH /sessions/:id/review`, `POST /sessions/:id/confirm`,
`POST /sessions/:id/cancel`, `GET /receipts`, `GET /receipts/:id`,
`POST /receipts/:id/undo-preview`, `POST /receipts/:id/undo`,
`POST /web-session/code`, `POST /web-session/exchange`, `POST /web-session/signin`,
`POST /web-session/signout`.
Errors carry a stable `code` for clients to localize.

## Web uploader (SCRUM-103)

The page is `https://zenlot.net/import`, served by the `zenlot-net` Worker in the
app repo (`hosting/zenlot.net`). It talks to `https://api.zenlot.net` (staging:
`https://staging.zenlot.net/import` talks to `https://staging-api.zenlot.net`).
Both pairs are the same site, so the `SameSite=Strict` cookie is sent on the
page's credentialed `fetch`.

- **From the app:** `POST /web-session/code` (accessToken), then the app opens
  `https://zenlot.net/import#code=…`. The page removes the fragment from the
  address bar and history before anything else, then calls
  `POST /web-session/exchange`.
- **Direct visit:** `POST /web-session/signin` with email and password. It
  opens the same import-only cookie and returns a CSRF token. It does not call
  `/auth/signin`, because that revokes every refresh token and bumps
  `authVersion`, which would sign the trader out of the app they review in.
  For the same reason the page never calls `/auth/signout` (it would also
  invalidate the import cookie): it calls `POST /web-session/signout`.
  Failed and successful sign-ins are audited as `IMPORT_WEB_SIGNIN_FAILED` /
  `IMPORT_WEB_SIGNIN_SUCCESS`. Per-IP limits: sign-in 8 and exchange 30 per
  15 minutes, on top of the global limit.
- Every write sends `x-csrf-token` from an allowed `Origin`; the CSRF token
  lives only in the page's memory.
- Each cookie names a server-side `importWebSession` row (migration
  `20261229100000_import_web_session`, which also adds
  `importWebSignInThrottle`). `POST /web-session/signout` needs the
  page's `x-csrf-token` (`400 csrf_required` without it) and revokes that
  row; it never sets a cookie, so a late answer can't clear a cookie that a
  newer tab has set since. A revoked or replayed token is refused. The page
  treats any answer other than `{ signedOut: true }` as not signed out and
  offers a retry.
- The cookie may call only `GET /capabilities`, `POST /sessions` (always
  recorded as `surface: web`) and `GET /sessions/:id`. Both `POST /sessions`
  (including an idempotent replay) and `GET /sessions/:id` return only
  `receiptId`, `status` and `errorCode` to the cookie. Every other route answers
  `403 app_only`: review, confirm, undo, items and receipts need the app's
  access token.
- Sign-in limits: 8 per 15 minutes per client address, and 5 attempts per
  email per 15 minutes from any address, then `429 rate_limited`. Each
  attempt is reserved in `importWebSignInThrottle` with one atomic upsert
  before the password is checked, so parallel guesses can't exceed it, and a
  correct password clears the count. It works the same for unknown emails and
  doesn't depend on the audit log. The client address is the
  proxy-owned `X-Real-IP` header (`IMPORT_CLIENT_IP_HEADER`), never the
  client-supplied `X-Forwarded-For` chain that `req.ip` follows. Production
  Nginx already overwrites `X-Real-IP` with `$remote_addr`; while Cloudflare
  proxies `api.zenlot.net`, that is a Cloudflare address unless Nginx restores
  the real IP from Cloudflare's ranges, so the per-email limit is the one to
  rely on until then.
- Telemetry: the web-session routes are dropped from Sentry like the private
  auth routes, and every `/import/v1` request loses its body, cookies,
  `x-csrf-token` and `Idempotency-Key` before sending.

To turn it on in an environment: set `IMPORT_WEB_ORIGINS` to the page's
origin (`https://zenlot.net`, or `https://staging.zenlot.net`), deploy, then
set `IMPORT_WEB_ENABLED=true`. `IMPORT_ENABLED` must already be on.

## Re-grading linked trades

A link (and its Undo) replaces a graded manual trade's exit and realized R. The
same transaction marks the import item `regradePending`; afterwards
`PostTradeGradingService.regradeSilently` writes a new execution grade and
verdict together with clearing the marker, with no coaching job. A crash or a
failed write leaves the marker set, and the import dispatcher retries it every
minute.
