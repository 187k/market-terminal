/**
 * Trade flow (Stage 7, Phase 3, task 3.6): every public trade the collector receives is added up
 * per instrument and minute before the trade stream's size filter, so volume, trade count and
 * CVD (taker buys minus taker sells) cover all trades, not only the large ones.
 */

/** One instrument in one minute; only minutes whose trade feed was connected throughout exist. */
export interface FlowMinute {
  /** Minute start (local receive time), Unix ms. */
  openTime: number;
  /** Base units traded. */
  volume: number;
  /** Base units bought by takers (aggressive buys). */
  buyVolume: number;
  trades: number;
  /** Highest and lowest trade price (per contract base unit); null in a minute without trades. */
  high: number | null;
  low: number | null;
}

export interface FlowWindow {
  /** Recorded minutes inside the window. */
  minutes: number;
  /** Minutes the window spans. */
  expected: number;
  /** Every minute of the window was recorded. Sums of an incomplete window understate. */
  complete: boolean;
  volume: number;
  buyVolume: number;
  sellVolume: number;
  /** buyVolume − sellVolume, base units. */
  cvd: number;
  trades: number;
  high: number | null;
  low: number | null;
  /** (high − low) / low × 100; null without trades. */
  rangePct: number | null;
}

const MINUTE = 60_000;

/** CVD of a period: taker buys minus taker sells, from the traded and the taker-bought size. */
export function cvdOf(buyVolume: number, volume: number): number {
  return buyVolume - (volume - buyVolume);
}

/** Sums the minutes with openTime in [from, to). Missing minutes are counted, never filled. */
export function flowWindow(minutes: readonly FlowMinute[], from: number, to: number): FlowWindow {
  let n = 0;
  let volume = 0;
  let buy = 0;
  let trades = 0;
  let high: number | null = null;
  let low: number | null = null;
  for (const m of minutes) {
    if (m.openTime < from || m.openTime >= to) continue;
    n++;
    volume += m.volume;
    buy += m.buyVolume;
    trades += m.trades;
    if (m.high !== null && (high === null || m.high > high)) high = m.high;
    if (m.low !== null && (low === null || m.low < low)) low = m.low;
  }
  const expected = Math.max(0, Math.round((to - from) / MINUTE));
  return {
    minutes: n,
    expected,
    complete: expected > 0 && n >= expected,
    volume,
    buyVolume: buy,
    sellVolume: volume - buy,
    cvd: cvdOf(buy, volume),
    trades,
    high,
    low,
    rangePct: high !== null && low !== null && low > 0 ? ((high - low) / low) * 100 : null,
  };
}

/** Sum of the `len` values ending at index `i`; NaN unless all of them are present. */
export function rollingSumAt(values: ArrayLike<number>, i: number, len: number): number {
  if (len < 1 || i - len + 1 < 0 || i >= values.length) return Number.NaN;
  let s = 0;
  for (let j = i - len + 1; j <= i; j++) {
    const v = values[j]!;
    if (!Number.isFinite(v)) return Number.NaN;
    s += v;
  }
  return s;
}

/**
 * Sums of `len` consecutive values of an evenly spaced series (NaN = missing). A sum is NaN unless
 * all `len` values are present, so a gap never shrinks a sum into looking quiet.
 */
export function rollingSums(values: ArrayLike<number>, len: number): Float64Array {
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = rollingSumAt(values, i, len);
  return out;
}

/**
 * Values at the same time of day on earlier days, read point by point through `at(j)` (NaN =
 * missing) for a series of `length` evenly spaced buckets: for each of the `days` previous days,
 * the buckets within ±`halfWidth` of `index − k × perDay`. Also counts the distinct days that
 * contributed. Reading points avoids building a whole derived series (rolling sums over weeks of
 * buckets) when only a few hundred of its values are needed.
 */
export function sameTimeOfDayAt(
  length: number,
  index: number,
  perDay: number,
  halfWidth: number,
  days: number,
  at: (j: number) => number,
): { sample: number[]; days: number } {
  const sample: number[] = [];
  let n = 0;
  for (let k = 1; k <= days; k++) {
    const centre = index - k * perDay;
    let found = false;
    for (let j = centre - halfWidth; j <= centre + halfWidth; j++) {
      if (j < 0 || j >= length) continue;
      const v = at(j);
      if (Number.isFinite(v)) {
        sample.push(v);
        found = true;
      }
    }
    if (found) n++;
  }
  return { sample, days: n };
}

/**
 * Values at the same time of day on earlier days: for each of the `days` previous days, the
 * buckets within ±`halfWidth` of `index − k × perDay`. Missing (NaN) and out-of-range buckets
 * are skipped. Used for activity baselines (Bot 8), where volume depends strongly on the hour.
 */
export function sameTimeOfDay(
  values: ArrayLike<number>,
  index: number,
  perDay: number,
  halfWidth: number,
  days: number,
): number[] {
  return sameTimeOfDayAt(values.length, index, perDay, halfWidth, days, (j) => values[j]!).sample;
}

/** Distinct days that contributed to a same-time-of-day sample (how much history is behind it). */
export function sameTimeOfDayDays(
  values: ArrayLike<number>,
  index: number,
  perDay: number,
  halfWidth: number,
  days: number,
): number {
  return sameTimeOfDayAt(values.length, index, perDay, halfWidth, days, (j) => values[j]!).days;
}

/** Price range of the `len` buckets ending at `i`, (max high − min low) / min low × 100; NaN unless all are present. */
export function rollingRangePctAt(
  highs: ArrayLike<number>,
  lows: ArrayLike<number>,
  i: number,
  len: number,
): number {
  if (len < 1 || i - len + 1 < 0 || i >= highs.length) return Number.NaN;
  let hi = Number.NEGATIVE_INFINITY;
  let lo = Number.POSITIVE_INFINITY;
  for (let j = i - len + 1; j <= i; j++) {
    const h = highs[j]!;
    const l = lows[j]!;
    if (!Number.isFinite(h) || !Number.isFinite(l)) return Number.NaN;
    if (h > hi) hi = h;
    if (l < lo) lo = l;
  }
  return lo > 0 ? ((hi - lo) / lo) * 100 : Number.NaN;
}

/**
 * Price range of `len` consecutive buckets, (max high − min low) / min low × 100, from evenly
 * spaced high and low series; NaN unless all `len` buckets are present.
 */
export function rollingRangePct(
  highs: ArrayLike<number>,
  lows: ArrayLike<number>,
  len: number,
): Float64Array {
  const out = new Float64Array(highs.length);
  for (let i = 0; i < highs.length; i++) out[i] = rollingRangePctAt(highs, lows, i, len);
  return out;
}

/** |percent change| from `lag` steps before index `i` (NaN where unknown). */
export function absLagChangePctAt(values: ArrayLike<number>, i: number, lag: number): number {
  if (i - lag < 0 || i >= values.length) return Number.NaN;
  const v = values[i]!;
  const p = values[i - lag]!;
  return Number.isFinite(v) && Number.isFinite(p) && p > 0 ? Math.abs((v - p) / p) * 100 : Number.NaN;
}

/** |percent change| between values `lag` steps apart, aligned to the later index (NaN where unknown). */
export function absLagChangesPct(values: ArrayLike<number>, lag: number): Float64Array {
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = absLagChangePctAt(values, i, lag);
  return out;
}
