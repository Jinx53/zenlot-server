-- Web uploader cookie sessions (SCRUM-103). Additive.
-- CreateTable
CREATE TABLE "importWebSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "csrfHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "importWebSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "importWebSession_csrfHash_key" ON "importWebSession"("csrfHash");

-- CreateIndex
CREATE INDEX "importWebSession_userId_idx" ON "importWebSession"("userId");

-- CreateIndex
CREATE INDEX "importWebSession_expiresAt_idx" ON "importWebSession"("expiresAt");

-- AddForeignKey
ALTER TABLE "importWebSession" ADD CONSTRAINT "importWebSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- Web uploader per-email sign-in attempts (SCRUM-103). Additive.
-- CreateTable
CREATE TABLE "importWebSignInThrottle" (
    "key" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL,

    CONSTRAINT "importWebSignInThrottle_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "importWebSignInThrottle_windowStart_idx" ON "importWebSignInThrottle"("windowStart");
