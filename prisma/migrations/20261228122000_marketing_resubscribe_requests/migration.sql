CREATE TABLE "marketingResubscribeRequest" (
  "id" TEXT NOT NULL,
  "environment" TEXT NOT NULL,
  "userId" TEXT,
  "emailFingerprint" TEXT,
  "topic" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  "resolvedBy" TEXT,
  "notificationState" TEXT NOT NULL DEFAULT 'pending',
  "notificationAttemptedAt" TIMESTAMP(3),
  "notificationCompletedAt" TIMESTAMP(3),
  CONSTRAINT "marketingResubscribeRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "marketingResubscribeRequest_topic_check" CHECK ("topic" IN ('productUpdates','tradingTips')),
  CONSTRAINT "marketingResubscribeRequest_status_check" CHECK ("status" IN ('pending','reviewed','declined','cancelled')),
  CONSTRAINT "marketingResubscribeRequest_notification_check" CHECK ("notificationState" IN ('pending','sending','sent','unknown','cancelled'))
);
CREATE INDEX "marketingResubscribeRequest_env_user_topic_requested_idx" ON "marketingResubscribeRequest" ("environment","userId","topic","requestedAt");
CREATE INDEX "marketingResubscribeRequest_env_status_requested_idx" ON "marketingResubscribeRequest" ("environment","status","requestedAt");
CREATE INDEX "marketingResubscribeRequest_env_notification_requested_idx" ON "marketingResubscribeRequest" ("environment","notificationState","requestedAt");
CREATE UNIQUE INDEX "marketingResubscribeRequest_one_pending_topic" ON "marketingResubscribeRequest" ("environment","userId","topic") WHERE "status" = 'pending';
-- Revoke pending requests on every identity/account-deletion path.
CREATE FUNCTION cancel_marketing_resubscribe_requests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD."email" IS DISTINCT FROM NEW."email"
     OR (OLD."emailVerified" AND NOT NEW."emailVerified")
     OR NEW."deletedAt" IS NOT NULL OR NEW."deleteScheduledFor" IS NOT NULL THEN
    UPDATE "marketingResubscribeRequest"
    SET "status" = 'cancelled', "resolvedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
        "emailFingerprint" = NULL,
        "notificationState" = CASE WHEN "notificationState" = 'pending' THEN 'cancelled' ELSE "notificationState" END
    WHERE "userId" = OLD."id" AND "status" = 'pending';
  END IF;
  IF TG_OP = 'DELETE' THEN
    UPDATE "marketingResubscribeRequest" SET "userId" = NULL, "emailFingerprint" = NULL WHERE "userId" = OLD."id";
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER cancel_marketing_resubscribe_requests
AFTER UPDATE OF "email", "emailVerified", "deletedAt", "deleteScheduledFor" OR DELETE ON "user"
FOR EACH ROW EXECUTE FUNCTION cancel_marketing_resubscribe_requests();
