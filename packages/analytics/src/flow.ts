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
    cvd: buy - (volume - buy),
    trades,
    high,
    low,
    rangePct: high !== null && low !== null && low > 0 ? ((high - low) / low) * 100 : null,
  };
}

/**
 * Sums of `len` consecutive values of an evenly spaced series (NaN = missing). A sum is NaN unless
 * all `len` values are present, so a gap never shrinks a sum into looking quiet.
 */
export function rollingSums(values: ArrayLike<number>, len: number): Float64Array {
  const out = new Float64Array(values.length).fill(Number.NaN);
  if (len < 1) return out;
  for (let i = len - 1; i < values.length; i++) {
    let s = 0;
    let ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      const v = values[j]!;
      if (!Number.isFinite(v)) {
        ok = false;
        break;
      }
      s += v;
    }
    if (ok) out[i] = s;
  }
  return out;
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
  const out: number[] = [];
  for (let k = 1; k <= days; k++) {
    const centre = index - k * perDay;
    for (let j = centre - halfWidth; j <= centre + halfWidth; j++) {
      if (j < 0 || j >= values.length) continue;
      const v = values[j]!;
      if (Number.isFinite(v)) out.push(v);
    }
  }
  return out;
}

/** Distinct days that contributed to a same-time-of-day sample (how much history is behind it). */
export function sameTimeOfDayDays(
  values: ArrayLike<number>,
  index: number,
  perDay: number,
  halfWidth: number,
  days: number,
): number {
  let n = 0;
  for (let k = 1; k <= days; k++) {
    const centre = index - k * perDay;
    for (let j = centre - halfWidth; j <= centre + halfWidth; j++) {
      if (j >= 0 && j < values.length && Number.isFinite(values[j]!)) {
        n++;
        break;
      }
    }
  }
  return n;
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
  const out = new Float64Array(highs.length).fill(Number.NaN);
  if (len < 1) return out;
  for (let i = len - 1; i < highs.length; i++) {
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    let ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      const h = highs[j]!;
      const l = lows[j]!;
      if (!Number.isFinite(h) || !Number.isFinite(l)) {
        ok = false;
        break;
      }
      if (h > hi) hi = h;
      if (l < lo) lo = l;
    }
    if (ok && lo > 0) out[i] = ((hi - lo) / lo) * 100;
  }
  return out;
}

/** |percent change| between values `lag` steps apart, aligned to the later index (NaN where unknown). */
export function absLagChangesPct(values: ArrayLike<number>, lag: number): Float64Array {
  const out = new Float64Array(values.length).fill(Number.NaN);
  for (let i = lag; i < values.length; i++) {
    const v = values[i]!;
    const p = values[i - lag]!;
    if (Number.isFinite(v) && Number.isFinite(p) && p > 0) out[i] = Math.abs((v - p) / p) * 100;
  }
  return out;
}
