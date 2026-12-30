-- One-time follow-up for accounts deleted before SCRUM-125: lists the accounts
-- whose Mixpanel data was never deleted, and with -v apply=1 queues the deletion.
-- New deletions queue themselves (src/analytics/deletion/).
--
-- List only (default). Review it before applying:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/queue-deleted-account-analytics.sql
-- Queue the listed accounts. Mixpanel can't undo a deletion:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v apply=1 -f scripts/queue-deleted-account-analytics.sql
--
-- It finds accounts by the audit row of their deletion, so an account removed
-- by hand in the database, or before those rows existed, is not listed.

BEGIN;

CREATE TEMP TABLE deleted_account ON COMMIT DROP AS
SELECT a."resourceId" AS "userId", min(a."createdAt") AS "deletedAt"
FROM "auditLog" a
WHERE a."action" IN ('ACCOUNT_DELETED', 'ADMIN_USER_HARD_DELETED')
  AND a."resource" = 'user'
  AND a."resourceId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = a."resourceId")
GROUP BY a."resourceId"
-- Accounts deleted since the release queue themselves. Their rows lose the
-- account ID when done, so they are told apart by date.
HAVING min(a."createdAt") < COALESCE(
  (SELECT min(q."createdAt") FROM "analyticsDeletion" q),
  now()
);

SELECT "userId", "deletedAt" FROM deleted_account ORDER BY "deletedAt";

\if :{?apply}
  INSERT INTO "analyticsDeletion" ("id", "userId", "project", "nextAttemptAt")
  SELECT gen_random_uuid()::text, d."userId", p."project", now()
  FROM deleted_account d
  CROSS JOIN (VALUES ('app'), ('server')) AS p("project")
  ON CONFLICT ("userId", "project") DO NOTHING;
  COMMIT;
  \echo 'Queued. The hourly job sends the requests.'
\else
  ROLLBACK;
  \echo 'Nothing changed. Add -v apply=1 to queue these accounts.'
\endif
