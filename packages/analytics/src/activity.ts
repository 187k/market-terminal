import { medianMad, robustZ, type Baseline, type ZScore } from './baseline.js';

/**
 * Activity anomalies (Stage 7, Phase 3, Bot 8): volume, trade count, price range and open-interest
 * change of a window against the same time of day on earlier days. Volume, trades and range are
 * right-skewed, so they are compared on a log scale; a value then reads "x times normal".
 */

export interface LogBaseline {
  /** Baseline of ln(x) over the positive sample values. */
  log: Baseline | null;
  /** Median of the raw sample (the "normal" value). */
  median: number | null;
  /** Sample values behind it. */
  n: number;
}

/** Baseline of a positive, skewed metric: median and MAD of ln(x). Non-positive values are skipped. */
export function logBaseline(sample: readonly number[]): LogBaseline {
  const pos = sample.filter((v) => Number.isFinite(v) && v > 0);
  const raw = medianMad(pos);
  return { log: medianMad(pos.map(Math.log)), median: raw?.median ?? null, n: pos.length };
}

/** Robust z-score of ln(x) against a log baseline; null for x ≤ 0 (nothing to measure on a log scale). */
export function logZ(x: number, b: LogBaseline, minSamples: number): ZScore | null {
  if (!(x > 0)) return null;
  return robustZ(Math.log(x), b.log, minSamples);
}

/** x ÷ the normal (median) value; null without a positive median. */
export const timesNormal = (x: number, median: number | null): number | null =>
  median !== null && median > 0 && Number.isFinite(x) ? x / median : null;

/**
 * The first minute (openTime) at which a per-minute value reached `factor` × its normal level,
 * or null. Used for "which exchange moved first" in an anomaly.
 */
export function firstAbove(
  minutes: readonly { openTime: number; value: number }[],
  normalPerMinute: number | null,
  factor: number,
): number | null {
  if (normalPerMinute === null || !(normalPerMinute > 0)) return null;
  for (const m of minutes) if (m.value >= factor * normalPerMinute) return m.openTime;
  return null;
}
