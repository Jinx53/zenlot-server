ALTER TABLE "notificationPreference"
  ADD COLUMN "announcements" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "announcementPushEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "notificationPreference_announcement_push_optin_check" CHECK ("announcements" OR NOT "announcementPushEnabled");

CREATE TABLE "adminBroadcast" (
  "id" TEXT NOT NULL,
  "environment" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "audience" TEXT NOT NULL DEFAULT 'all',
  "testRecipientId" TEXT,
  "leaseToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "scheduledAt" TIMESTAMP(3),
  "requestedSchedule" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'draft',
  "recipientCount" INTEGER NOT NULL,
  "pushEligibleCount" INTEGER NOT NULL,
  "previewExpiresAt" TIMESTAMP(3) NOT NULL,
  "confirmedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "adminBroadcast_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "adminBroadcast_environment_check" CHECK ("environment" IN ('local','staging','production')),
  CONSTRAINT "adminBroadcast_audience_check" CHECK ("audience" IN ('all','test') AND ("audience" <> 'all' OR "testRecipientId" IS NULL) AND ("environment" <> 'production' OR "audience" = 'all')),
  CONSTRAINT "adminBroadcast_testRecipientId_fkey" FOREIGN KEY ("testRecipientId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "adminBroadcast_channel_check" CHECK ("channel" IN ('inbox','inboxAndPush')),
  CONSTRAINT "adminBroadcast_status_check" CHECK ("status" IN ('draft','queued','running','completed','cancelled','expired')),
  CONSTRAINT "adminBroadcast_counts_check" CHECK ("recipientCount" >= 0 AND "pushEligibleCount" >= 0 AND "pushEligibleCount" <= "recipientCount")
);
CREATE INDEX "adminBroadcast_environment_status_scheduledAt_idx" ON "adminBroadcast" ("environment","status","scheduledAt");
CREATE INDEX "adminBroadcast_environment_createdAt_idx" ON "adminBroadcast" ("environment","createdAt");
CREATE INDEX "adminBroadcast_testRecipientId_idx" ON "adminBroadcast" ("testRecipientId");

CREATE TABLE "adminBroadcastRecipient" (
  "broadcastId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "leaseToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "pushStatus" TEXT,
  "pushAllowed" BOOLEAN NOT NULL DEFAULT false,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "adminBroadcastRecipient_pkey" PRIMARY KEY ("broadcastId","userId"),
  CONSTRAINT "adminBroadcastRecipient_status_check" CHECK ("status" IN ('pending','processing','recorded','skipped','failed')),
  CONSTRAINT "adminBroadcastRecipient_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "adminBroadcast"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "adminBroadcastRecipient_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "adminBroadcastRecipient_broadcastId_status_leaseExpiresAt_idx" ON "adminBroadcastRecipient" ("broadcastId","status","leaseExpiresAt");
CREATE INDEX "adminBroadcastRecipient_userId_idx" ON "adminBroadcastRecipient" ("userId");
