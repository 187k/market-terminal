-- CreateTable
CREATE TABLE "liquidations" (
    "id" BIGSERIAL NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "size" DOUBLE PRECISION NOT NULL,
    "notional" DOUBLE PRECISION NOT NULL,
    "quote" TEXT NOT NULL,

    CONSTRAINT "liquidations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "liquidation_feed_minutes" (
    "exchange" TEXT NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "liquidation_feed_minutes_pkey" PRIMARY KEY ("exchange","ts")
);

-- CreateIndex
CREATE INDEX "liquidations_ts_idx" ON "liquidations"("ts");

-- CreateIndex
CREATE INDEX "liquidations_asset_ts_idx" ON "liquidations"("asset", "ts");

-- CreateIndex
CREATE INDEX "liquidation_feed_minutes_ts_idx" ON "liquidation_feed_minutes"("ts");
