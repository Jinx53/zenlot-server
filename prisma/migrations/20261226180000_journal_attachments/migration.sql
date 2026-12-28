-- Additive Journal V3 phase 3. Existing rows/content are untouched.
ALTER TABLE "trade" ADD COLUMN "reflection" TEXT,
  ADD COLUMN "reflectionPlainText" TEXT,
  ADD COLUMN "reflectedAt" TIMESTAMP(3);

CREATE TABLE "journalAttachment" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "journalId" TEXT REFERENCES "journal"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "tradeId" TEXT REFERENCES "trade"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "objectKey" TEXT NOT NULL UNIQUE,
  "uploadKey" TEXT NOT NULL UNIQUE,
  "filename" TEXT NOT NULL,
  "contentType" TEXT NOT NULL,
  "byteSize" INTEGER NOT NULL CHECK ("byteSize" > 0 AND "byteSize" <= 10485760),
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "uploadExpiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "attachment_owner_state" CHECK (
     ("status" = 'pending' AND "tradeId" IS NULL AND "journalId" IS NULL)
     OR ("status" = 'ready' AND (("tradeId" IS NULL) <> ("journalId" IS NULL)))
  )
);
CREATE INDEX "journalAttachment_userId_status_idx" ON "journalAttachment" ("userId","status");
CREATE INDEX "journalAttachment_journalId_status_idx" ON "journalAttachment" ("journalId","status");
CREATE INDEX "journalAttachment_tradeId_status_idx" ON "journalAttachment" ("tradeId","status");
CREATE INDEX "journalAttachment_status_createdAt_idx" ON "journalAttachment" ("status","createdAt");

CREATE TABLE "attachmentDeletion" (
  "objectKey" TEXT PRIMARY KEY,
  "notBefore" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX "attachmentDeletion_notBefore_idx" ON "attachmentDeletion" ("notBefore");

CREATE TABLE "tradeDeletionReceipt" (
  "tradeId" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "disposition" TEXT NOT NULL,
  "keptJournalId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "tradeDeletionReceipt_userId_idx" ON "tradeDeletionReceipt" ("userId");

-- Every deletion path, including an account's FK cascade, queues its keys in
-- the same transaction. No storage I/O can run before the DB transaction commits.
-- A re-parented row isn't deleted and retains both its id and ready key.
CREATE FUNCTION enqueue_attachment_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "attachmentDeletion"("objectKey","notBefore")
    VALUES (OLD."objectKey", CURRENT_TIMESTAMP),
           (OLD."uploadKey", GREATEST(CURRENT_TIMESTAMP, OLD."uploadExpiresAt" + INTERVAL '10 minutes'))
    ON CONFLICT ("objectKey") DO NOTHING;
  RETURN OLD;
END;
$$;
CREATE TRIGGER journal_attachment_delete_outbox AFTER DELETE ON "journalAttachment"
  FOR EACH ROW EXECUTE FUNCTION enqueue_attachment_deletion();
