-- One-time cleanup for accounts deleted before SCRUM-107: removes the feedback
-- and the personal audit details that those deletions left behind. New
-- deletions do this themselves (src/user/erase-account-traces.ts).
--
-- Dry run (default): reports what would change, then rolls back.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/erase-deleted-account-traces.sql
-- Apply. This cannot be undone, so take a backup first:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v apply=1 -f scripts/erase-deleted-account-traces.sql
--
-- Feedback sent without signing in has no userId and is left alone, because
-- nothing shows whether its sender ever had an account.

BEGIN;

-- Audit rows of deleted accounts have userId = NULL. So do sign-in attempts
-- for unknown accounts, so a row counts only if it points at a missing user or
-- at the feedback of one.
CREATE TEMP TABLE orphan_audit ON COMMIT DROP AS
SELECT a."id"
FROM "auditLog" a
WHERE a."userId" IS NULL
  AND (
    (
      a."resource" IN ('user', 'auth', 'riskProfile')
      AND a."resourceId" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = a."resourceId")
    )
    OR (
      a."resource" = 'feedback'
      AND EXISTS (
        SELECT 1 FROM "feedback" f
        WHERE f."id" = a."resourceId"
          AND f."userId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = f."userId")
      )
    )
    -- These are only ever written for a signed-in user.
    OR a."action" IN ('MARKETING_RESUBSCRIBE_REQUESTED', 'IMPORT_WEB_SIGNIN_SUCCESS')
  );

\echo 'Audit rows to clear:'
UPDATE "auditLog" a
SET "ipAddress" = NULL,
    "userAgent" = NULL,
    "changes" = CASE
      WHEN a."action" IN ('ACCOUNT_RECOVERY_OPENED', 'ADMIN_USER_HARD_DELETED')
      THEN a."changes"
    END
FROM orphan_audit o
WHERE a."id" = o."id"
  AND (
    a."ipAddress" IS NOT NULL
    OR a."userAgent" IS NOT NULL
    OR (
      a."changes" IS NOT NULL
      AND a."action" NOT IN ('ACCOUNT_RECOVERY_OPENED', 'ADMIN_USER_HARD_DELETED')
    )
  );

\echo 'Feedback rows to delete:'
DELETE FROM "feedback" f
WHERE f."userId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = f."userId");

\if :{?apply}
  COMMIT;
  \echo 'Applied.'
\else
  ROLLBACK;
  \echo 'Dry run: rolled back. Add -v apply=1 to apply.'
\endif
