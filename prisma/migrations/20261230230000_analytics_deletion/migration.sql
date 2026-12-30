-- Mixpanel data to delete for deleted accounts (SCRUM-125). Additive: one new table.
-- CreateTable
CREATE TABLE "analyticsDeletion" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "project" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "trackingId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "alertedAt" TIMESTAMP(3),

    CONSTRAINT "analyticsDeletion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "analyticsDeletion_status_nextAttemptAt_idx" ON "analyticsDeletion"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "analyticsDeletion_userId_project_key" ON "analyticsDeletion"("userId", "project");
