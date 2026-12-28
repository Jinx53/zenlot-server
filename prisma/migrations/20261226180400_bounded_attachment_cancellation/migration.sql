-- Cancel-before-init is owner-local and bounded by the API. No arbitrary
-- missing UUID inserts a global permanent retired upload record.
CREATE TABLE "attachmentCancellation" (
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "attemptId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("userId","attemptId")
);
CREATE INDEX "attachmentCancellation_expiresAt_idx" ON "attachmentCancellation" ("expiresAt");
CREATE INDEX "attachmentCancellation_userId_expiresAt_idx" ON "attachmentCancellation" ("userId","expiresAt");
