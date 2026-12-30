-- Holds that keep security records for an open investigation (SCRUM-124).
-- Additive: one new table.
CREATE TABLE "auditLogHold" (
    "id" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "userId" TEXT,
    "ipAddress" TEXT,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auditLogHold_pkey" PRIMARY KEY ("id")
);
