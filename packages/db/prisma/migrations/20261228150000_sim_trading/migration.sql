-- Stage 8, Phase 1: demo trading on virtual accounts (docs/stage-8-demo-trading.md).

-- CreateTable
CREATE TABLE "sim_triggers" (
    "id" BIGSERIAL NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "scanner" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "findingKey" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "exchange" TEXT,
    "symbol" TEXT,
    "direction" TEXT,
    "value" DOUBLE PRECISION NOT NULL,
    "strength" DOUBLE PRECISION NOT NULL,
    "ageKnown" BOOLEAN NOT NULL,
    "settingsHash" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "sim_triggers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_variants" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "paramsHash" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "hypothesis" TEXT NOT NULL,
    "wave" INTEGER NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'exploration',
    "stageSince" TIMESTAMPTZ(3) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sim_variants_pkey" PRIMARY KEY ("id","version")
);

-- CreateTable
CREATE TABLE "sim_accounts" (
    "id" SERIAL NOT NULL,
    "variantId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "delaySec" INTEGER NOT NULL,
    "startBalance" DECIMAL(28,8) NOT NULL,
    "balance" DECIMAL(28,8) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sim_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_intents" (
    "id" BIGSERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "triggerId" BIGINT,
    "asset" TEXT NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,
    "plannedAt" TIMESTAMPTZ(3) NOT NULL,
    "priority" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "skipReason" TEXT,
    "detail" TEXT,
    "resolvedAt" TIMESTAMPTZ(3),
    "plan" JSONB NOT NULL,
    "signal" JSONB,

    CONSTRAINT "sim_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_trades" (
    "id" BIGSERIAL NOT NULL,
    "intentId" BIGINT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "variantId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "paramsHash" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "signal" JSONB,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,
    "plannedAt" TIMESTAMPTZ(3) NOT NULL,
    "openedAt" TIMESTAMPTZ(3) NOT NULL,
    "closedAt" TIMESTAMPTZ(3),
    "stopPrice" DOUBLE PRECISION,
    "targetPrice" DOUBLE PRECISION,
    "expiresAt" TIMESTAMPTZ(3),
    "exitReason" TEXT,
    "exitDetail" TEXT,
    "notionalUsd" DECIMAL(28,8) NOT NULL,
    "grossUsd" DECIMAL(28,8),
    "slippageUsd" DECIMAL(28,8) NOT NULL DEFAULT 0,
    "feesUsd" DECIMAL(28,8) NOT NULL DEFAULT 0,
    "fundingUsd" DECIMAL(28,8) NOT NULL DEFAULT 0,
    "netUsd" DECIMAL(28,8),
    "mfePct" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "maePct" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "flags" JSONB NOT NULL DEFAULT '[]',
    "provisional" BOOLEAN NOT NULL DEFAULT true,
    "checkedAt" TIMESTAMPTZ(3) NOT NULL,
    "state" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "sim_trades_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_legs" (
    "id" BIGSERIAL NOT NULL,
    "tradeId" BIGINT NOT NULL,
    "legNo" INTEGER NOT NULL,
    "exchange" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "side" INTEGER NOT NULL,
    "qty" DOUBLE PRECISION NOT NULL,
    "multiplier" DOUBLE PRECISION NOT NULL,
    "contractSize" DOUBLE PRECISION NOT NULL,
    "leverage" DOUBLE PRECISION NOT NULL,
    "marginUsd" DECIMAL(28,8) NOT NULL,
    "maintenanceRate" DOUBLE PRECISION NOT NULL,
    "liqPrice" DOUBLE PRECISION NOT NULL,
    "nextFundingAt" TIMESTAMPTZ(3),
    "fundingHours" DOUBLE PRECISION,
    "alternatives" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "sim_legs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_fills" (
    "id" BIGSERIAL NOT NULL,
    "legId" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "qty" DOUBLE PRECISION NOT NULL,
    "mid" DOUBLE PRECISION,
    "fx" DOUBLE PRECISION NOT NULL,
    "notionalUsd" DECIMAL(28,8) NOT NULL,
    "feeRate" DOUBLE PRECISION NOT NULL,
    "feeSource" TEXT NOT NULL,
    "feeUsd" DECIMAL(28,8) NOT NULL,
    "slippagePct" DOUBLE PRECISION,
    "slippageUsd" DECIMAL(28,8) NOT NULL,
    "source" TEXT NOT NULL,
    "bookTs" TIMESTAMPTZ(3),
    "levels" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "sim_fills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_funding" (
    "id" BIGSERIAL NOT NULL,
    "legId" BIGINT NOT NULL,
    "settleAt" TIMESTAMPTZ(3) NOT NULL,
    "status" TEXT NOT NULL,
    "rate" DOUBLE PRECISION,
    "mark" DOUBLE PRECISION,
    "markSource" TEXT,
    "fx" DOUBLE PRECISION,
    "amountUsd" DECIMAL(28,8),

    CONSTRAINT "sim_funding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sim_equity" (
    "accountId" INTEGER NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "balance" DECIMAL(28,8) NOT NULL,
    "openPnl" DECIMAL(28,8),
    "openTrades" INTEGER NOT NULL,

    CONSTRAINT "sim_equity_pkey" PRIMARY KEY ("accountId","at")
);

-- CreateTable
CREATE TABLE "sim_coverage" (
    "minute" TIMESTAMPTZ(3) NOT NULL,
    "ticks" INTEGER NOT NULL,
    "freshExchanges" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "sim_coverage_pkey" PRIMARY KEY ("minute")
);

-- CreateIndex
CREATE INDEX "sim_triggers_scanner_findingKey_id_idx" ON "sim_triggers"("scanner", "findingKey", "id" DESC);

-- CreateIndex
CREATE INDEX "sim_triggers_at_idx" ON "sim_triggers"("at");

-- CreateIndex
CREATE UNIQUE INDEX "sim_variants_id_paramsHash_key" ON "sim_variants"("id", "paramsHash");

-- CreateIndex
CREATE UNIQUE INDEX "sim_accounts_variantId_version_delaySec_key" ON "sim_accounts"("variantId", "version", "delaySec");

-- CreateIndex
CREATE INDEX "sim_intents_status_plannedAt_idx" ON "sim_intents"("status", "plannedAt");

-- CreateIndex
CREATE INDEX "sim_intents_triggerId_idx" ON "sim_intents"("triggerId");

-- CreateIndex
CREATE UNIQUE INDEX "sim_intents_accountId_dedupeKey_key" ON "sim_intents"("accountId", "dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "sim_trades_intentId_key" ON "sim_trades"("intentId");

-- CreateIndex
CREATE INDEX "sim_trades_accountId_openedAt_idx" ON "sim_trades"("accountId", "openedAt" DESC);

-- CreateIndex
CREATE INDEX "sim_trades_status_idx" ON "sim_trades"("status");

-- CreateIndex
CREATE UNIQUE INDEX "sim_legs_tradeId_legNo_key" ON "sim_legs"("tradeId", "legNo");

-- CreateIndex
CREATE UNIQUE INDEX "sim_fills_legId_kind_key" ON "sim_fills"("legId", "kind");

-- CreateIndex
CREATE INDEX "sim_funding_status_idx" ON "sim_funding"("status");

-- CreateIndex
CREATE UNIQUE INDEX "sim_funding_legId_settleAt_key" ON "sim_funding"("legId", "settleAt");

-- CreateIndex
CREATE INDEX "sim_equity_at_idx" ON "sim_equity"("at");

-- AddForeignKey
ALTER TABLE "sim_accounts" ADD CONSTRAINT "sim_accounts_variantId_version_fkey" FOREIGN KEY ("variantId", "version") REFERENCES "sim_variants"("id", "version") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_intents" ADD CONSTRAINT "sim_intents_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "sim_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_trades" ADD CONSTRAINT "sim_trades_intentId_fkey" FOREIGN KEY ("intentId") REFERENCES "sim_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_trades" ADD CONSTRAINT "sim_trades_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "sim_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_legs" ADD CONSTRAINT "sim_legs_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "sim_trades"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_fills" ADD CONSTRAINT "sim_fills_legId_fkey" FOREIGN KEY ("legId") REFERENCES "sim_legs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_funding" ADD CONSTRAINT "sim_funding_legId_fkey" FOREIGN KEY ("legId") REFERENCES "sim_legs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sim_equity" ADD CONSTRAINT "sim_equity_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "sim_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

