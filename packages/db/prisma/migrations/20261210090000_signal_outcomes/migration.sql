-- Stage 7, tasks 1.7–1.9: signal outcomes per horizon and Spread paper trades.
-- AlterTable
ALTER TABLE "signals" ADD COLUMN     "outcome" JSONB,
ADD COLUMN     "strength" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "signal_outcomes" (
    "id" BIGSERIAL NOT NULL,
    "signalId" BIGINT NOT NULL,
    "horizon" TEXT NOT NULL,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "status" TEXT NOT NULL,
    "observedAt" TIMESTAMPTZ(3),
    "last" DOUBLE PRECISION,
    "mark" DOUBLE PRECISION,
    "fundingRate" DOUBLE PRECISION,
    "openInterest" DOUBLE PRECISION,
    "metric" DOUBLE PRECISION,
    "movePct" DOUBLE PRECISION,
    "maxFavourablePct" DOUBLE PRECISION,
    "maxAdversePct" DOUBLE PRECISION,
    "pathComplete" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT,

    CONSTRAINT "signal_outcomes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paper_trades" (
    "id" BIGSERIAL NOT NULL,
    "signalId" BIGINT NOT NULL,
    "scanner" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "longExchange" TEXT NOT NULL,
    "longSymbol" TEXT NOT NULL,
    "longMultiplier" DOUBLE PRECISION NOT NULL,
    "longContractSize" DOUBLE PRECISION NOT NULL,
    "shortExchange" TEXT NOT NULL,
    "shortSymbol" TEXT NOT NULL,
    "shortMultiplier" DOUBLE PRECISION NOT NULL,
    "shortContractSize" DOUBLE PRECISION NOT NULL,
    "qty" DOUBLE PRECISION NOT NULL,
    "positionUsd" DOUBLE PRECISION NOT NULL,
    "longFeeRate" DOUBLE PRECISION NOT NULL,
    "shortFeeRate" DOUBLE PRECISION NOT NULL,
    "entryAt" TIMESTAMPTZ(3) NOT NULL,
    "entryLong" DOUBLE PRECISION NOT NULL,
    "entryShort" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL,
    "exitAt" TIMESTAMPTZ(3),
    "exitLong" DOUBLE PRECISION,
    "exitShort" DOUBLE PRECISION,
    "exitReason" TEXT,
    "grossUsd" DOUBLE PRECISION,
    "feesUsd" DOUBLE PRECISION,
    "fundingUsd" DOUBLE PRECISION,
    "netUsd" DOUBLE PRECISION,
    "netPct" DOUBLE PRECISION,
    "notes" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "paper_trades_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "signal_outcomes_status_dueAt_idx" ON "signal_outcomes"("status", "dueAt");

-- CreateIndex
CREATE UNIQUE INDEX "signal_outcomes_signalId_horizon_key" ON "signal_outcomes"("signalId", "horizon");

-- CreateIndex
CREATE UNIQUE INDEX "paper_trades_signalId_key" ON "paper_trades"("signalId");

-- CreateIndex
CREATE INDEX "paper_trades_scanner_entryAt_idx" ON "paper_trades"("scanner", "entryAt" DESC);

-- AddForeignKey
ALTER TABLE "signal_outcomes" ADD CONSTRAINT "signal_outcomes_signalId_fkey" FOREIGN KEY ("signalId") REFERENCES "signals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_trades" ADD CONSTRAINT "paper_trades_signalId_fkey" FOREIGN KEY ("signalId") REFERENCES "signals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
