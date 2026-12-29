-- Excel report export requests (SCRUM-101). Additive: two new tables.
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
    "recipientAuthVersion" INTEGER,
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

-- CreateTable: files stored by export attempts, kept until confirmed deleted.
CREATE TABLE "reportExportObject" (
    "key" TEXT NOT NULL,
    "exportId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastDeletedAt" TIMESTAMP(3),

    CONSTRAINT "reportExportObject_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "reportExportObject_exportId_idx" ON "reportExportObject"("exportId");

-- CreateIndex
CREATE INDEX "reportExportObject_userId_idx" ON "reportExportObject"("userId");

-- CreateIndex
CREATE INDEX "reportExportObject_createdAt_idx" ON "reportExportObject"("createdAt");
