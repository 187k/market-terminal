-- Stage 8, Phase 1: the simulator's read position in sim_triggers.

-- CreateTable
CREATE TABLE "sim_state" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sim_state_pkey" PRIMARY KEY ("key")
);

