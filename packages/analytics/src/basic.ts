/** Relative difference in percent: (value - reference) / reference × 100. Null if undefined. */
export function pctDiff(value: number, reference: number): number | null {
  if (!Number.isFinite(value) || !Number.isFinite(reference) || reference === 0) return null;
  return ((value - reference) / reference) * 100;
}

export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((s, v) => s + v, 0) / values.length;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Sample standard deviation (n − 1). Null for fewer than two values. */
export function stdev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values)!;
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / (values.length - 1));
}

/** Coefficient of variation (stdev / mean). Small values mean very regular series. */
export function coefficientOfVariation(values: readonly number[]): number | null {
  const m = mean(values);
  const sd = stdev(values);
  if (m === null || sd === null || m === 0) return null;
  return sd / Math.abs(m);
}

/**
 * The q-quantile (0 ≤ q ≤ 1) with linear interpolation between closest ranks (the usual
 * "type 7" definition: q = 0.5 is the median, q = 0.95 the 95th percentile). Null when empty
 * or q is out of range.
 */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0 || !(q >= 0 && q <= 1)) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/**
 * Per-instrument trade filter (Stage 7, 2D): a share of the instrument's 24 h turnover, clamped to
 * [floor, cap], so small coins keep their small trades and big coins do not flood the stream.
 * Without a turnover figure the floor applies.
 */
export function tradeNotionalFilter(
  turnover24h: number | null,
  o: { floorUsd: number; turnoverShare: number; capUsd: number },
): number {
  if (turnover24h === null || !Number.isFinite(turnover24h) || turnover24h <= 0) return o.floorUsd;
  return Math.min(Math.max(turnover24h * o.turnoverShare, o.floorUsd), Math.max(o.capUsd, o.floorUsd));
}
