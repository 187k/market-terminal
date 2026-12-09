-- Stage 7, tasks 1.2–1.3: importance levels and findings merged by the cooldown scope.
ALTER TABLE "signals" ADD COLUMN "importance" TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE "signals" ADD COLUMN "importanceReason" TEXT;
ALTER TABLE "signals" ADD COLUMN "related" JSONB NOT NULL DEFAULT '[]';
