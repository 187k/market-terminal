-- Stage 7, Phase 4: instrument listings and delistings (Bot 9), lead-lag moves (Bot 11).

-- CreateTable
CREATE TABLE "instrument_listings" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "multiplier" DOUBLE PRECISION NOT NULL,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL,
    "launchTime" TIMESTAMPTZ(3),
    "seeded" BOOLEAN NOT NULL,
    "delistedAt" TIMESTAMPTZ(3),
    "delistedTracked" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "instrument_listings_pkey" PRIMARY KEY ("exchange","symbol")
);

-- CreateIndex
CREATE INDEX "instrument_listings_firstSeenAt_idx" ON "instrument_listings"("firstSeenAt");

-- CreateIndex
CREATE INDEX "instrument_listings_delistedAt_idx" ON "instrument_listings"("delistedAt");

-- Stage 7, Phase 4: lead-lag moves (Bot 11).

-- CreateTable
CREATE TABLE "lead_lag_moves" (
    "id" BIGSERIAL NOT NULL,
    "assetId" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "direction" TEXT NOT NULL,
    "leader" TEXT NOT NULL,
    "leaderMovePct" DOUBLE PRECISION NOT NULL,
    "thresholdPct" DOUBLE PRECISION NOT NULL,
    "windowMs" INTEGER NOT NULL,
    "venues" JSONB NOT NULL,

    CONSTRAINT "lead_lag_moves_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lead_lag_moves_ts_idx" ON "lead_lag_moves"("ts");

-- CreateIndex
CREATE INDEX "lead_lag_moves_assetId_ts_idx" ON "lead_lag_moves"("assetId", "ts");
