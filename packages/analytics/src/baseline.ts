/**
 * Adaptive thresholds (Stage 7, Phase 2.0): what is normal for one coin on one venue, measured
 * robustly (median and MAD), so a few extreme moments do not stretch "normal".
 */

/** MAD × 1.4826 estimates the standard deviation of normally distributed data. */
export const MAD_SCALE = 1.4826;

/** Median and median absolute deviation of a sample. */
export interface Baseline {
  median: number;
  /** Median of |x − median| (unscaled). */
  mad: number;
  /** Values the baseline was computed from. */
  n: number;
}

function medianOfSorted(s: Float64Array): number {
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Median and MAD of the finite values; null when there are none. */
export function medianMad(values: ArrayLike<number>): Baseline | null {
  const xs: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (Number.isFinite(v)) xs.push(v);
  }
  if (xs.length === 0) return null;
  const sorted = Float64Array.from(xs).sort();
  const median = medianOfSorted(sorted);
  const dev = sorted.map((v) => Math.abs(v - median)).sort();
  return { median, mad: medianOfSorted(dev), n: sorted.length };
}

export type ZScore =
  | { available: true; z: number }
  /** `warming_up`: too little history; `no_variation`: MAD is 0, so any change would be infinite. */
  | { available: false; reason: 'warming_up' | 'no_variation' };

/**
 * Robust z-score `(x − median) / (1.4826 × MAD)`. Never a guess: with fewer than `minSamples`
 * values behind the baseline it is `warming_up`, with MAD 0 it is `no_variation`.
 */
export function robustZ(x: number, baseline: Baseline | null, minSamples: number): ZScore {
  if (!baseline || baseline.n < Math.max(1, minSamples)) return { available: false, reason: 'warming_up' };
  if (!(baseline.mad > 0)) return { available: false, reason: 'no_variation' };
  return { available: true, z: (x - baseline.median) / (MAD_SCALE * baseline.mad) };
}

/** Typical size of a move: 1.4826 × MAD (one robust standard deviation). */
export const typicalMove = (b: Baseline): number => MAD_SCALE * b.mad;

export type ThresholdMode = 'absolute' | 'zscore' | 'both';

/** How a strength was reached; `absolute_warming_up` = `both` without a usable z-score. */
export type ThresholdBasis = 'absolute' | 'zscore' | 'both' | 'absolute_warming_up';

export interface AdaptiveStrength {
  /** Metric ÷ the open threshold, as the signal engine expects (≥ 1 opens). */
  strength: number;
  basis: ThresholdBasis;
  /** z ÷ zThreshold, when a z-score was used. */
  zRatio: number | null;
}

/**
 * Combines an absolute threshold with a z-score threshold (`thresholdMode`):
 * - `absolute`: absolute ratio only;
 * - `zscore`: z ÷ zThreshold only; no z-score, no signal;
 * - `both`: the weaker of the two (z above threshold AND absolute minimum met). Without a usable
 *   z-score it falls back to the absolute ratio when `absoluteWhileWarmingUp`, else no signal.
 * `z` must be oriented so that positive means "in the signal's direction". Returns null when the
 * mode cannot produce a strength.
 */
export function adaptiveStrength(x: {
  mode: ThresholdMode;
  absRatio: number;
  z: ZScore;
  zThreshold: number;
  absoluteWhileWarmingUp: boolean;
}): AdaptiveStrength | null {
  if (x.mode === 'absolute') return { strength: x.absRatio, basis: 'absolute', zRatio: null };
  const zRatio = x.z.available && x.zThreshold > 0 ? Math.max(0, x.z.z) / x.zThreshold : null;
  if (zRatio === null) {
    if (x.mode === 'both' && x.absoluteWhileWarmingUp)
      return { strength: x.absRatio, basis: 'absolute_warming_up', zRatio: null };
    return null;
  }
  if (x.mode === 'zscore') return { strength: zRatio, basis: 'zscore', zRatio };
  return { strength: Math.min(x.absRatio, zRatio), basis: 'both', zRatio };
}

/**
 * Percent changes between values `lag` steps apart in an evenly spaced series (NaN = missing).
 * Pairs with a missing value or a non-positive earlier value are skipped, never filled.
 */
export function lagChangesPct(values: ArrayLike<number>, lag: number): number[] {
  const out: number[] = [];
  if (lag < 1) return out;
  for (let i = lag; i < values.length; i++) {
    const v = values[i]!;
    const p = values[i - lag]!;
    if (Number.isFinite(v) && Number.isFinite(p) && p > 0) out.push(((v - p) / p) * 100);
  }
  return out;
}

/** Count, sum and sum of squares of a sample (what SQL can aggregate cheaply). */
export interface Moments {
  n: number;
  sum: number;
  sumSq: number;
}

/** Sample standard deviation (n − 1) from moments; null for fewer than two values. */
export function stdevFromMoments(m: Moments): number | null {
  if (m.n < 2) return null;
  const variance = (m.sumSq - (m.sum * m.sum) / m.n) / (m.n - 1);
  return Math.sqrt(Math.max(0, variance));
}

/**
 * Moments of 1-minute log returns in percent, ln(closeₜ / closeₜ₋₁) × 100, over consecutive
 * minutes only (a gap breaks the chain; nothing is interpolated). Candles sorted by time.
 * The engine computes the same aggregate in SQL over `candles_1m`.
 */
export function oneMinuteReturnMoments(candles: readonly { openTime: number; close: number }[]): Moments {
  const m: Moments = { n: 0, sum: 0, sumSq: 0 };
  for (let i = 1; i < candles.length; i++) {
    const a = candles[i - 1]!;
    const b = candles[i]!;
    if (b.openTime - a.openTime !== 60_000 || !(a.close > 0) || !(b.close > 0)) continue;
    const r = Math.log(b.close / a.close) * 100;
    m.n++;
    m.sum += r;
    m.sumSq += r * r;
  }
  return m;
}

/**
 * A price move in units of the coin's own volatility: move % ÷ (σ of 1-minute returns % × √minutes).
 * Under a random walk, 1 is a typical move over that time and 3 a rare one. Null without σ.
 */
export function volatilityScaledMove(movePct: number, sigma1mPct: number, minutes: number): number | null {
  if (!(sigma1mPct > 0) || !(minutes > 0) || !Number.isFinite(movePct)) return null;
  return movePct / (sigma1mPct * Math.sqrt(minutes));
}
