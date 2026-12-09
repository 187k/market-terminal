-- Stage 7, Phase 2A: best bid / ask and their sizes in the minute snapshots and the bars, so the
-- Fair Price baselines (executable premium, consensus deviation) can be built from stored history.
-- Nullable columns without a default: a catalogue-only change, also on the partitioned table
-- (ADD COLUMN on the parent applies to every partition).

ALTER TABLE "market_snapshots" ADD COLUMN "bid" DOUBLE PRECISION,
ADD COLUMN "ask" DOUBLE PRECISION,
ADD COLUMN "bidSize" DOUBLE PRECISION,
ADD COLUMN "askSize" DOUBLE PRECISION;

ALTER TABLE "market_bars" ADD COLUMN "bid" DOUBLE PRECISION,
ADD COLUMN "ask" DOUBLE PRECISION,
ADD COLUMN "bidSize" DOUBLE PRECISION,
ADD COLUMN "askSize" DOUBLE PRECISION;
