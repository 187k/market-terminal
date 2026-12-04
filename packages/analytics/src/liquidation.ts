import { median } from './basic.js';

/**
 * Estimated liquidation levels ("liquidation map / heatmap"). No exchange publishes where open
 * positions would be liquidated, so this is a model built only from observed open interest and
 * price, plus stated assumptions:
 *
 * - every rise in open interest (one side) opens that much in long positions AND the same in
 *   short positions (each contract has both a buyer and a seller), at the minute's average price;
 * - those positions are split evenly over the assumed leverage tiers, isolated margin, with one
 *   maintenance margin rate;
 * - a fall in open interest closes positions proportionally across all of them (also across a
 *   gap in the snapshots, since at least that much was closed);
 * - a level is liquidated (removed) once the sampled price reaches it.
 *
 * Positions opened before the window, or during a gap in the snapshots, are unknown and not shown.
 */

export type PositionSide = 'long' | 'short';

/**
 * Isolated-margin liquidation price of a linear contract, ignoring fees and funding:
 * long:  entry × (1 − 1/L) / (1 − mmr);  short: entry × (1 + 1/L) / (1 + mmr).
 * Null when the inputs make no sense (e.g. the maintenance margin exceeds the initial margin).
 */
export function liquidationPrice(
  entry: number,
  leverage: number,
  mmr: number,
  side: PositionSide,
): number | null {
  if (!(entry > 0) || !(leverage >= 1) || !(mmr >= 0) || mmr >= 1 / leverage) return null;
  return side === 'long'
    ? (entry * (1 - 1 / leverage)) / (1 - mmr)
    : (entry * (1 + 1 / leverage)) / (1 + mmr);
}

/**
 * Tiers usable on an instrument: those at or below its maximum leverage. When every tier is
 * above it, the maximum itself is the only tier. Without a known maximum all tiers are used.
 */
export function allowedLeverages(tiers: readonly number[], maxLeverage: number | null): number[] {
  if (maxLeverage === null || !(maxLeverage >= 1)) return [...tiers];
  const ok = tiers.filter((t) => t <= maxLeverage);
  return ok.length > 0 ? ok : [maxLeverage];
}

/** Price buckets: bucket i spans [min + i × step, min + (i + 1) × step). */
export interface LiquidationGrid {
  min: number;
  step: number;
  size: number;
}

/**
 * A grid wide enough for every level the lowest leverage can produce from the observed price
 * range, with a 1 % margin each side. Null without prices.
 */
export function liquidationGrid(
  prices: readonly number[],
  leverages: readonly number[],
  mmr: number,
  size: number,
): LiquidationGrid | null {
  const valid = prices.filter((p) => p > 0 && Number.isFinite(p));
  if (valid.length === 0 || leverages.length === 0 || size < 1) return null;
  const lo = Math.min(...valid);
  const hi = Math.max(...valid);
  const lowest = Math.min(...leverages);
  const down = liquidationPrice(lo, lowest, mmr, 'long') ?? lo * (1 - 1 / lowest);
  const up = liquidationPrice(hi, lowest, mmr, 'short') ?? hi * (1 + 1 / lowest);
  const min = down * 0.99;
  const max = up * 1.01;
  return { min, step: (max - min) / size, size };
}

export interface LiquidationSeriesPoint {
  ts: number;
  /** Price per asset unit. */
  price: number;
  /** Open interest, one side, asset units. */
  oi: number;
}

export interface LiquidationSeries {
  key: string;
  /** Per-minute observations in time order. */
  points: readonly LiquidationSeriesPoint[];
  leverages: readonly number[];
}

export interface LiquidationMapOptions {
  /** Start of the first column (and of the window). */
  from: number;
  to: number;
  columnMs: number;
  grid: LiquidationGrid;
  mmr: number;
  /** Open interest changes across a longer gap between two points are not attributed. */
  maxGapMs: number;
}

export interface LiquidationMapSeriesResult {
  key: string;
  /** Points used (inside the window, valid price and open interest). */
  points: number;
  /** Estimated value (quote) still open per bucket at the end of the window. */
  long: Float64Array;
  short: Float64Array;
  /** Last observed price, or null. */
  lastPrice: number | null;
  /** Value of new positions whose level fell outside the grid (not shown). */
  outside: number;
}

export interface LiquidationMapResult {
  /** Start of each column. */
  columns: number[];
  /** Whether any series had a point in each column. */
  observed: boolean[];
  /** Median over series of the last price in each column (null where nothing was observed). */
  price: (number | null)[];
  /** Open value per bucket at the end of each column, all series summed; column after column. */
  heat: Float64Array;
  series: LiquidationMapSeriesResult[];
}

/** Below this the lazy scale factor is folded into the arrays to keep precision. */
const RESCALE_BELOW = 1e-6;

export function estimateLiquidationMap(
  series: readonly LiquidationSeries[],
  opts: LiquidationMapOptions,
): LiquidationMapResult {
  const { grid, columnMs, from, to, mmr, maxGapMs } = opts;
  const nColumns = Math.max(1, Math.ceil((to - from) / columnMs));
  const columns = Array.from({ length: nColumns }, (_, i) => from + i * columnMs);
  const observed = new Array<boolean>(nColumns).fill(false);
  const heat = new Float64Array(nColumns * grid.size);
  const lastPrices: number[][] = Array.from({ length: nColumns }, () => []);
  const results: LiquidationMapSeriesResult[] = [];
  const bucketOf = (price: number) => Math.floor((price - grid.min) / grid.step);

  for (const s of series) {
    const long = new Float64Array(grid.size);
    const short = new Float64Array(grid.size);
    let scale = 1;
    let prev: LiquidationSeriesPoint | null = null;
    let col = 0;
    let used = 0;
    let outside = 0;
    let colPrice: number | null = null;
    const weight = s.leverages.length > 0 ? 1 / s.leverages.length : 0;

    const closeColumn = () => {
      const base = col * grid.size;
      for (let b = 0; b < grid.size; b++) heat[base + b]! += (long[b]! + short[b]!) * scale;
      if (colPrice !== null) lastPrices[col]!.push(colPrice);
      colPrice = null;
      col++;
    };

    for (const p of s.points) {
      if (p.ts < from || p.ts > to || !(p.price > 0) || !(p.oi >= 0) || !Number.isFinite(p.oi)) continue;
      while (col < nColumns - 1 && p.ts >= from + (col + 1) * columnMs) closeColumn();
      used++;
      observed[col] = true;
      colPrice = p.price;

      if (prev) {
        // Levels the price has reached are liquidated. Long levels always sit below the price
        // and short levels above it, so a fall clears every long level at or above the new
        // price, and a rise every short level at or below it (bucket centres).
        if (p.price < prev.price) {
          const start = Math.max(0, Math.ceil((p.price - grid.min) / grid.step - 0.5));
          for (let b = start; b < grid.size; b++) long[b] = 0;
        } else if (p.price > prev.price) {
          const end = Math.min(grid.size - 1, Math.floor((p.price - grid.min) / grid.step - 0.5));
          for (let b = 0; b <= end; b++) short[b] = 0;
        }

        // A rise across a gap is not attributed (when and at what price is unknown). A fall is
        // applied even across a gap: at least that much was closed in the meantime.
        const d = p.oi - prev.oi;
        const contiguous = p.ts - prev.ts <= maxGapMs;
        if (d > 0 && contiguous) {
          const entry = (prev.price + p.price) / 2;
          for (const lev of s.leverages) {
            const lp = liquidationPrice(entry, lev, mmr, 'long');
            const sp = liquidationPrice(entry, lev, mmr, 'short');
            // A level the price has already passed would have been liquidated at once.
            if (lp !== null && lp < p.price) {
              const b = bucketOf(lp);
              if (b >= 0 && b < grid.size) long[b]! += (d * weight * lp) / scale;
              else outside += d * weight * lp;
            }
            if (sp !== null && sp > p.price) {
              const b = bucketOf(sp);
              if (b >= 0 && b < grid.size) short[b]! += (d * weight * sp) / scale;
              else outside += d * weight * sp;
            }
          }
        } else if (d < 0 && prev.oi > 0) {
          scale *= Math.max(0, 1 + d / prev.oi);
          if (scale < RESCALE_BELOW) {
            for (let b = 0; b < grid.size; b++) {
              long[b] = long[b]! * scale;
              short[b] = short[b]! * scale;
            }
            scale = 1;
          }
        }
      }
      prev = p;
    }
    // Positions persist after the last observation; carry the state to the end of the window.
    while (col < nColumns) closeColumn();

    for (let b = 0; b < grid.size; b++) {
      long[b] = long[b]! * scale;
      short[b] = short[b]! * scale;
    }
    results.push({ key: s.key, points: used, long, short, lastPrice: prev?.price ?? null, outside });
  }

  return {
    columns,
    observed,
    price: lastPrices.map((ps) => median(ps)),
    heat,
    series: results,
  };
}

/**
 * Bytes 0..255 for a heatmap: each value divided by `max` (values above it clip to 255). `max` is
 * the given quantile of the non-zero values, so one extreme cluster does not wash out the rest.
 */
export function quantizeHeat(values: Float64Array, quantile = 0.99): { bytes: Uint8Array; max: number } {
  const nonZero = Array.from(values)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const max =
    nonZero.length === 0 ? 0 : nonZero[Math.min(nonZero.length - 1, Math.floor(quantile * nonZero.length))]!;
  const bytes = new Uint8Array(values.length);
  if (max > 0)
    for (let i = 0; i < values.length; i++) {
      const v = values[i]!;
      bytes[i] = v <= 0 ? 0 : Math.max(1, Math.min(255, Math.round((v / max) * 255)));
    }
  return { bytes, max };
}
