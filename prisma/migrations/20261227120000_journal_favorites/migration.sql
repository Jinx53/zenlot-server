-- Favorites are note metadata, separate from pin/archive and trade results.
ALTER TABLE "journal" ADD COLUMN "isFavorite" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "trade" ADD COLUMN "journalIsFavorite" BOOLEAN NOT NULL DEFAULT false;
