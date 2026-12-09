-- Stage 7, task 0.7: count reopens within the cooldown, so the signal audit can tell new
-- signals, reopens and edits apart.
ALTER TABLE "signals" ADD COLUMN "reopens" INTEGER NOT NULL DEFAULT 0;
