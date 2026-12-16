-- CreateTable
CREATE TABLE "price_alerts" (
    "id" BIGSERIAL NOT NULL,
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "condition" TEXT NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "note" TEXT,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "createdLast" DOUBLE PRECISION,
    "triggeredAt" TIMESTAMPTZ(3),
    "triggerPrice" DOUBLE PRECISION,

    CONSTRAINT "price_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "price_alerts_status_idx" ON "price_alerts"("status");

-- CreateIndex
CREATE INDEX "price_alerts_triggeredAt_idx" ON "price_alerts"("triggeredAt");

-- CreateIndex
CREATE INDEX "signals_asset_firstSeenAt_idx" ON "signals"("asset", "firstSeenAt");
