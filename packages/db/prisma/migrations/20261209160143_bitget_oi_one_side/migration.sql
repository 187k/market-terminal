-- Stage 7, task 0.5: Bitget `holdingAmount` counts both sides of open interest (live evidence,
-- docs/stage-7-improvements.md). The collector now stores half of it, like every other
-- exchange's one-sided OI. Halve the rows written before, so OI windows that span the change
-- do not show a false 50 % drop. Stop the collector before applying (rows the old collector
-- writes after this migration would keep the old scale).
UPDATE "market_snapshots"
SET "openInterest" = "openInterest" / 2
WHERE "exchange" = 'bitget' AND "openInterest" IS NOT NULL;
