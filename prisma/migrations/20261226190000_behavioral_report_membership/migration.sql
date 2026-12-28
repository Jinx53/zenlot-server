-- Old cached reports contain no complete analyzed-trade membership; empty is
-- intentional so tag context is absent until the normal report refresh.
ALTER TABLE "behavioralReport" ADD COLUMN "analyzedTradeIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
