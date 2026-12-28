-- Optional upload-draft idempotency, old clients omit it.
ALTER TABLE "journal" ADD COLUMN "clientRequestId" TEXT;
CREATE UNIQUE INDEX "journal_userId_clientRequestId_key" ON "journal" ("userId","clientRequestId");
