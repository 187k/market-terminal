/**
 * Chart indicators (terminal): moving averages, RSI and anchored VWAP over exchange candles.
 * The dashboard draws them with exactly these functions, so a bot that uses an indicator later
 * gets the same numbers the chart shows. Conventions follow TradingView's Pine built-ins
 * (`ta.sma`, `ta.ema`, `ta.rsi`, `ta.vwap`) unless a comment says otherwise.
 *
 * Every function returns one value per input, NaN where the indicator is not defined yet (too
 * few values) or not defined at all (a NaN input, no volume). NaN is drawn as a gap, never as
 * a guess.
 */

/** Simple moving average of the last `period` values; NaN until `period` values in a row exist. */
export function sma(values: ArrayLike<number>, period: number): Float64Array {
  const out = new Float64Array(values.length).fill(Number.NaN);
  if (!(period >= 1)) return out;
  let sum = 0;
  let run = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) {
      sum = 0;
      run = 0;
      continue;
    }
    sum += v;
    run++;
    if (run > period) sum -= values[i - period]!;
    if (run >= period) out[i] = sum / period;
  }
  return out;
}

/**
 * Exponential moving average, α = 2 / (period + 1), seeded with the SMA of the first `period`
 * values (as Pine's `ta.ema`). A NaN input breaks the series: the EMA restarts after it.
 */
export function ema(values: ArrayLike<number>, period: number): Float64Array {
  return smoothed(values, period, 2 / (period + 1));
}

/** Wilder's moving average (RMA), α = 1 / period, seeded with an SMA (Pine's `ta.rma`). */
export function rma(values: ArrayLike<number>, period: number): Float64Array {
  return smoothed(values, period, 1 / period);
}

function smoothed(values: ArrayLike<number>, period: number, alpha: number): Float64Array {
  const out = new Float64Array(values.length).fill(Number.NaN);
  if (!(period >= 1)) return out;
  let prev = Number.NaN;
  let seed = 0;
  let run = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) {
      prev = Number.NaN;
      seed = 0;
      run = 0;
      continue;
    }
    if (Number.isNaN(prev)) {
      seed += v;
      run++;
      if (run === period) prev = seed / period;
      else continue;
    } else prev = alpha * v + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

/**
 * Relative Strength Index on closes: 100 − 100 / (1 + RMA(gains) / RMA(losses)), Wilder's
 * smoothing over `period` changes (Pine's `ta.rsi`). The first value is at index `period`.
 * Only losses → 0, only gains → 100; no movement at all → NaN (Pine shows 100 there, which
 * reads as "overbought" for a coin that did not trade).
 */
export function rsi(closes: ArrayLike<number>, period = 14): Float64Array {
  const n = closes.length;
  const gains = new Float64Array(n).fill(Number.NaN);
  const losses = new Float64Array(n).fill(Number.NaN);
  for (let i = 1; i < n; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (!Number.isFinite(d)) continue;
    gains[i] = d > 0 ? d : 0;
    losses[i] = d < 0 ? -d : 0;
  }
  const up = rma(gains, period);
  const down = rma(losses, period);
  const out = new Float64Array(n).fill(Number.NaN);
  for (let i = 0; i < n; i++) {
    const u = up[i]!;
    const d = down[i]!;
    if (!Number.isFinite(u) || !Number.isFinite(d)) continue;
    if (d === 0) out[i] = u === 0 ? Number.NaN : 100;
    else out[i] = 100 - 100 / (1 + u / d);
  }
  return out;
}

export const VWAP_ANCHORS = ['day', 'week', 'month'] as const;
/** VWAP restarts at 00:00 UTC each day, each Monday, or the first of each month. */
export type VwapAnchor = (typeof VWAP_ANCHORS)[number];

const DAY_MS = 86_400_000;

/** Start (Unix ms) of the UTC day, ISO week (Monday) or calendar month containing `ms`. */
export function utcPeriodStart(ms: number, anchor: VwapAnchor): number {
  const day = Math.floor(ms / DAY_MS) * DAY_MS;
  if (anchor === 'day') return day;
  if (anchor === 'week') {
    // 1970-01-01 was a Thursday: (days + 3) % 7 counts days since Monday.
    const days = day / DAY_MS;
    return day - ((((days + 3) % 7) + 7) % 7) * DAY_MS;
  }
  const d = new Date(day);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export interface VwapBar {
  /** Bar start, Unix ms. */
  openTime: number;
  high: number;
  low: number;
  close: number;
  /** Traded size; base units for candles. */
  volume: number;
}

/**
 * Anchored VWAP: Σ typical price × volume / Σ volume, typical price = (high + low + close) / 3,
 * restarting at each anchor period (Pine's `ta.vwap` with `hlc3`). A bar belongs to the period
 * its open time falls in, so it is only meaningful for candles shorter than the anchor period.
 * NaN until the period has traded volume.
 */
export function anchoredVwap(bars: readonly VwapBar[], anchor: VwapAnchor): Float64Array {
  const out = new Float64Array(bars.length).fill(Number.NaN);
  let period = Number.NaN;
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    const start = utcPeriodStart(b.openTime, anchor);
    if (start !== period) {
      period = start;
      pv = 0;
      vol = 0;
    }
    const tp = (b.high + b.low + b.close) / 3;
    if (Number.isFinite(tp) && b.volume > 0) {
      pv += tp * b.volume;
      vol += b.volume;
    }
    if (vol > 0) out[i] = pv / vol;
  }
  return out;
}

/** Running total; a NaN value adds nothing and stays NaN in the output (an unrecorded bucket). */
export function cumulativeSum(values: ArrayLike<number>): Float64Array {
  const out = new Float64Array(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (Number.isFinite(v)) {
      sum += v;
      out[i] = sum;
    } else out[i] = Number.NaN;
  }
  return out;
}
