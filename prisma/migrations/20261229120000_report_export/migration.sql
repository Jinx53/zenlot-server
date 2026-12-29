-- Excel report export requests (SCRUM-101). Additive.
-- CreateTable
CREATE TABLE "reportExport" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reports" TEXT[],
    "fromDate" TEXT NOT NULL,
    "toDate" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "errorCode" TEXT,
    "rowCount" INTEGER,
    "byteSize" INTEGER,
    "objectKey" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseToken" TEXT,
    "claimedAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "recipientHash" TEXT,
    "pendingKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "tooLargeReason" TEXT,
    "tooLargeMeasured" INTEGER,
    "tooLargeLimit" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "objectDeletedAt" TIMESTAMP(3),

    CONSTRAINT "reportExport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "reportExport_userId_createdAt_idx" ON "reportExport"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "reportExport_status_expiresAt_idx" ON "reportExport"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "reportExport" ADD CONSTRAINT "reportExport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
