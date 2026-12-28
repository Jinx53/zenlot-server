CREATE TABLE "marketingConsent" (
  "userId" TEXT NOT NULL,
  "emailFingerprint" TEXT,
  "productUpdates" BOOLEAN NOT NULL DEFAULT false,
  "tradingTips" BOOLEAN NOT NULL DEFAULT false,
  "productUpdatesAt" TIMESTAMP(3),
  "tradingTipsAt" TIMESTAMP(3),
  "productUpdatesRevokedAt" TIMESTAMP(3),
  "tradingTipsRevokedAt" TIMESTAMP(3),
  "noticeVersion" TEXT,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "createAttemptedAt" TIMESTAMP(3),
  "providerContactId" TEXT,
  "needsDeletion" BOOLEAN NOT NULL DEFAULT false,
  "syncState" TEXT NOT NULL DEFAULT 'pending',
  "nextSyncAt" TIMESTAMP(3),
  "leaseToken" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "failureCount" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "marketingConsent_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX "marketingConsent_nextSyncAt_idx" ON "marketingConsent"("nextSyncAt");
-- All account paths (normal change, recovery, soft and hard/admin deletion)
-- revoke atomically, including when the old application version is running.
CREATE FUNCTION revoke_marketing_account_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD."email" IS DISTINCT FROM NEW."email"
     OR (OLD."emailVerified" AND NOT NEW."emailVerified")
     OR NEW."deletedAt" IS NOT NULL OR NEW."deleteScheduledFor" IS NOT NULL THEN
    UPDATE "marketingConsent"
    SET "productUpdatesRevokedAt" = CASE WHEN "productUpdates" THEN CURRENT_TIMESTAMP AT TIME ZONE 'UTC' ELSE "productUpdatesRevokedAt" END,
        "tradingTipsRevokedAt" = CASE WHEN "tradingTips" THEN CURRENT_TIMESTAMP AT TIME ZONE 'UTC' ELSE "tradingTipsRevokedAt" END,
        "productUpdates" = false, "tradingTips" = false,
        "needsDeletion" = ("createAttemptedAt" IS NOT NULL),
        "revision" = "revision" + 1,
        "syncState" = 'pending', "failureCount" = 0,
        "nextSyncAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
        "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE "userId" = OLD."id";
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER revoke_marketing_account_consent
AFTER UPDATE OF "email", "emailVerified", "deletedAt", "deleteScheduledFor" OR DELETE ON "user"
FOR EACH ROW EXECUTE FUNCTION revoke_marketing_account_consent();
