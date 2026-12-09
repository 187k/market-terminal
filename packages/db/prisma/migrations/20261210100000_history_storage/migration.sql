-- Stage 7, Phase 1C: history and storage.
-- market_snapshots and candles_1m are partitioned by UTC day. The partitions live in the schema
-- "partitions", which Prisma does not inspect, so the collector can create and drop them every day
-- without schema drift. A DEFAULT partition catches rows outside the created days.

CREATE SCHEMA IF NOT EXISTS "partitions";

-- Creates one daily partition of `parent` for `day` (no-op when it exists).
CREATE OR REPLACE FUNCTION "partitions"."ensure_day"(parent TEXT, day DATE) RETURNS VOID AS $$
BEGIN
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS "partitions".%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
    parent || '_p' || to_char(day, 'YYYYMMDD'), parent,
    (day::timestamp AT TIME ZONE 'UTC'), ((day + 1)::timestamp AT TIME ZONE 'UTC'));
END;
$$ LANGUAGE plpgsql;

-- market_snapshots: rebuilt as a partitioned table, rows copied over.
ALTER TABLE "market_snapshots" RENAME TO "market_snapshots_old";
ALTER TABLE "market_snapshots_old" RENAME CONSTRAINT "market_snapshots_pkey" TO "market_snapshots_old_pkey";
ALTER INDEX "market_snapshots_ts_idx" RENAME TO "market_snapshots_old_ts_idx";

CREATE TABLE "market_snapshots" (
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "mark" DOUBLE PRECISION,
    "last" DOUBLE PRECISION,
    "openInterest" DOUBLE PRECISION,
    "fundingRate" DOUBLE PRECISION,
    "fundingInterval" DOUBLE PRECISION,
    "nextFundingTime" TIMESTAMPTZ(3),
    "turnover24h" DOUBLE PRECISION,

    CONSTRAINT "market_snapshots_pkey" PRIMARY KEY ("exchange","symbol","ts")
) PARTITION BY RANGE ("ts");
CREATE INDEX "market_snapshots_ts_idx" ON "market_snapshots"("ts");
CREATE TABLE "partitions"."market_snapshots_default" PARTITION OF "market_snapshots" DEFAULT;

DO $$
DECLARE
  d DATE;
  first DATE := COALESCE((SELECT min("ts") AT TIME ZONE 'UTC' FROM "market_snapshots_old")::date,
                         (now() AT TIME ZONE 'UTC')::date);
BEGIN
  d := first;
  WHILE d <= (now() AT TIME ZONE 'UTC')::date + 2 LOOP
    PERFORM "partitions"."ensure_day"('market_snapshots', d);
    d := d + 1;
  END LOOP;
END $$;

INSERT INTO "market_snapshots" SELECT "ts", "exchange", "symbol", "mark", "last", "openInterest",
  "fundingRate", "fundingInterval", "nextFundingTime", "turnover24h" FROM "market_snapshots_old";
DROP TABLE "market_snapshots_old";

-- candles_1m: partitioned from the start.
CREATE TABLE "candles_1m" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "openTime" TIMESTAMPTZ(3) NOT NULL,
    "open" DOUBLE PRECISION NOT NULL,
    "high" DOUBLE PRECISION NOT NULL,
    "low" DOUBLE PRECISION NOT NULL,
    "close" DOUBLE PRECISION NOT NULL,
    "volume" DOUBLE PRECISION,
    "turnover" DOUBLE PRECISION,

    CONSTRAINT "candles_1m_pkey" PRIMARY KEY ("exchange","symbol","openTime")
) PARTITION BY RANGE ("openTime");
CREATE INDEX "candles_1m_openTime_idx" ON "candles_1m"("openTime");
CREATE TABLE "partitions"."candles_1m_default" PARTITION OF "candles_1m" DEFAULT;

DO $$
DECLARE
  d DATE := (now() AT TIME ZONE 'UTC')::date - 8;
BEGIN
  WHILE d <= (now() AT TIME ZONE 'UTC')::date + 2 LOOP
    PERFORM "partitions"."ensure_day"('candles_1m', d);
    d := d + 1;
  END LOOP;
END $$;

-- CreateTable
CREATE TABLE "funding_settlements" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL,
    "mark" DOUBLE PRECISION,

    CONSTRAINT "funding_settlements_pkey" PRIMARY KEY ("exchange","symbol","ts")
);

-- CreateTable
CREATE TABLE "market_bars" (
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "resolution" INTEGER NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "open" DOUBLE PRECISION,
    "high" DOUBLE PRECISION,
    "low" DOUBLE PRECISION,
    "close" DOUBLE PRECISION,
    "volume" DOUBLE PRECISION,
    "turnover" DOUBLE PRECISION,
    "candleMinutes" INTEGER NOT NULL,
    "mark" DOUBLE PRECISION,
    "last" DOUBLE PRECISION,
    "openInterest" DOUBLE PRECISION,
    "fundingRate" DOUBLE PRECISION,
    "fundingInterval" DOUBLE PRECISION,
    "turnover24h" DOUBLE PRECISION,
    "snapshotMinutes" INTEGER NOT NULL,

    CONSTRAINT "market_bars_pkey" PRIMARY KEY ("exchange","symbol","resolution","ts")
);

-- CreateTable
CREATE TABLE "rollup_days" (
    "day" DATE NOT NULL,
    "rolledAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "rollup_days_pkey" PRIMARY KEY ("day")
);

-- CreateIndex
CREATE INDEX "funding_settlements_ts_idx" ON "funding_settlements"("ts");

-- CreateIndex
CREATE INDEX "market_bars_resolution_ts_idx" ON "market_bars"("resolution", "ts");
