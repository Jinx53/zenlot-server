-- Revision metadata validates Redis lists after outages without storing tags a second time.
CREATE TABLE "tagLibraryRevision" (
  "userId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "tagLibraryRevision_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "tagLibraryRevision_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
