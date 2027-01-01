-- Stage 8, Phase 5: spot pairs, kept apart from the perpetuals.

-- A leg of a virtual trade may be bought on the spot market. Every leg stored so far is a perpetual.
ALTER TABLE "sim_legs" ADD COLUMN     "market" TEXT NOT NULL DEFAULT 'perp';

-- Partitioned by UTC day like "candles_1m"; the collector creates and drops the days.
CREATE TABLE "spot_candles_1m" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "openTime" TIMESTAMPTZ(3) NOT NULL,
    "open" DOUBLE PRECISION NOT NULL,
    "high" DOUBLE PRECISION NOT NULL,
    "low" DOUBLE PRECISION NOT NULL,
    "close" DOUBLE PRECISION NOT NULL,
    "volume" DOUBLE PRECISION,
    "turnover" DOUBLE PRECISION,

    CONSTRAINT "spot_candles_1m_pkey" PRIMARY KEY ("exchange","symbol","openTime")
) PARTITION BY RANGE ("openTime");
CREATE INDEX "spot_candles_1m_openTime_idx" ON "spot_candles_1m"("openTime");
CREATE TABLE "partitions"."spot_candles_1m_default" PARTITION OF "spot_candles_1m" DEFAULT;
