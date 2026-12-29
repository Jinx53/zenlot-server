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
`POST /web-session/code`, `POST /web-session/exchange`, `POST /web-session/signout`.
Errors carry a stable `code` for clients to localize.

## Re-grading linked trades

A link (and its Undo) replaces a graded manual trade's exit and realized R. The
same transaction marks the import item `regradePending`; afterwards
`PostTradeGradingService.regradeSilently` writes a new execution grade and
verdict together with clearing the marker, with no coaching job. A crash or a
failed write leaves the marker set, and the import dispatcher retries it every
minute.
