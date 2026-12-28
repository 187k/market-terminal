-- Stage 8, Phase 3: controls of the demo trades and texts of the variants.

-- AlterTable
ALTER TABLE "sim_trades" ADD COLUMN     "controlsAt" TIMESTAMPTZ(3),
ADD COLUMN     "controlsNote" TEXT;

-- AlterTable
ALTER TABLE "sim_variants" ADD COLUMN     "meta" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "sim_controls" (
    "id" BIGSERIAL NOT NULL,
    "tradeId" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "n" INTEGER NOT NULL DEFAULT 0,
    "entryAt" TIMESTAMPTZ(3) NOT NULL,
    "exitAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "netPct" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "sim_controls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sim_controls_tradeId_kind_n_key" ON "sim_controls"("tradeId", "kind", "n");

-- AddForeignKey
ALTER TABLE "sim_controls" ADD CONSTRAINT "sim_controls_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "sim_trades"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

