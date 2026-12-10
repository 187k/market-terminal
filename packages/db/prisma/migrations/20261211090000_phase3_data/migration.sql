-- Stage 7, Phase 3: trade flow per minute (CVD, activity), its roll-up into market_bars, and
-- exchange long/short ratios.

-- trade_flow_1m: partitioned by UTC day like candles_1m (partitions in schema "partitions").
CREATE TABLE "trade_flow_1m" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "openTime" TIMESTAMPTZ(3) NOT NULL,
    "volume" DOUBLE PRECISION NOT NULL,
    "buyVolume" DOUBLE PRECISION NOT NULL,
    "trades" INTEGER NOT NULL,
    "high" DOUBLE PRECISION,
    "low" DOUBLE PRECISION,

    CONSTRAINT "trade_flow_1m_pkey" PRIMARY KEY ("exchange","symbol","openTime")
) PARTITION BY RANGE ("openTime");
CREATE INDEX "trade_flow_1m_openTime_idx" ON "trade_flow_1m"("openTime");
CREATE TABLE "partitions"."trade_flow_1m_default" PARTITION OF "trade_flow_1m" DEFAULT;

DO $$
DECLARE
  d DATE := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  WHILE d <= (now() AT TIME ZONE 'UTC')::date + 2 LOOP
    PERFORM "partitions"."ensure_day"('trade_flow_1m', d);
    d := d + 1;
  END LOOP;
END $$;

-- Flow columns of the 5-minute and hourly bars (nullable, no default: catalogue-only change).
ALTER TABLE "market_bars" ADD COLUMN "flowVolume" DOUBLE PRECISION,
ADD COLUMN "flowBuyVolume" DOUBLE PRECISION,
ADD COLUMN "flowTrades" INTEGER,
ADD COLUMN "flowHigh" DOUBLE PRECISION,
ADD COLUMN "flowLow" DOUBLE PRECISION,
ADD COLUMN "flowMinutes" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "long_short_ratios" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "ratio" DOUBLE PRECISION NOT NULL,
    "longShare" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "long_short_ratios_pkey" PRIMARY KEY ("exchange","symbol","kind","ts")
);

-- CreateIndex
CREATE INDEX "long_short_ratios_ts_idx" ON "long_short_ratios"("ts");
