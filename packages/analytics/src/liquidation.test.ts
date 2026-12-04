import { describe, expect, it } from 'vitest';
import {
  allowedLeverages,
  estimateLiquidationMap,
  liquidationGrid,
  liquidationPrice,
  quantizeHeat,
  type LiquidationSeriesPoint,
} from './liquidation.js';

const MIN = 60_000;
const pt = (minute: number, price: number, oi: number): LiquidationSeriesPoint => ({
  ts: minute * MIN,
  price,
  oi,
});
// A grid of 1-unit buckets from 50 to 150.
const grid = { min: 50, step: 1, size: 100 };
const opts = { from: 0, to: 10 * MIN, columnMs: 5 * MIN, grid, mmr: 0, maxGapMs: 3 * MIN };
const bucket = (price: number) => Math.floor(price - 50);

describe('liquidationPrice', () => {
  it('isolated margin: long entry × (1 − 1/L) / (1 − mmr), short entry × (1 + 1/L) / (1 + mmr)', () => {
    expect(liquidationPrice(100, 10, 0, 'long')).toBeCloseTo(90, 10);
    expect(liquidationPrice(100, 10, 0, 'short')).toBeCloseTo(110, 10);
    expect(liquidationPrice(100, 10, 0.005, 'long')).toBeCloseTo(90 / 0.995, 10);
    expect(liquidationPrice(100, 10, 0.005, 'short')).toBeCloseTo(110 / 1.005, 10);
  });

  it('rejects inputs where the maintenance margin is at least the initial margin', () => {
    expect(liquidationPrice(100, 200, 0.005, 'long')).toBeNull();
    expect(liquidationPrice(0, 10, 0, 'long')).toBeNull();
  });
});

describe('allowedLeverages', () => {
  it('drops tiers above the instrument maximum, falling back to the maximum itself', () => {
    expect(allowedLeverages([10, 25, 50, 100], 50)).toEqual([10, 25, 50]);
    expect(allowedLeverages([10, 25], 5)).toEqual([5]);
    expect(allowedLeverages([10, 25], null)).toEqual([10, 25]);
  });
});

describe('liquidationGrid', () => {
  it('spans the lowest-leverage levels of the whole price range with a margin', () => {
    const g = liquidationGrid([100, 120], [10, 50], 0, 200)!;
    expect(g.min).toBeCloseTo(90 * 0.99, 10);
    expect(g.min + g.step * g.size).toBeCloseTo(132 * 1.01, 10);
    expect(liquidationGrid([], [10], 0, 10)).toBeNull();
  });
});

describe('estimateLiquidationMap', () => {
  it('places new open interest on both sides at the leverage tiers and removes levels the price reaches', () => {
    const r = estimateLiquidationMap(
      [{ key: 'x', leverages: [10], points: [pt(0, 100, 1000), pt(1, 100, 1100), pt(6, 89, 1100)] }],
      opts,
    );
    const s = r.series[0]!;
    // 100 new contracts at entry 100: long level 90 (value 100 × 90), short level 110 (100 × 110).
    // At minute 6 the price fell to 89: the long level is liquidated, the short one remains.
    expect(s.long[bucket(90)]).toBe(0);
    expect(s.short[bucket(110)]).toBeCloseTo(11_000, 6);
    // Column 0 (minutes 0–4) still had both levels.
    expect(r.heat[0 * grid.size + bucket(90)]).toBeCloseTo(9_000, 6);
    expect(r.heat[0 * grid.size + bucket(110)]).toBeCloseTo(11_000, 6);
    expect(r.heat[1 * grid.size + bucket(90)]).toBe(0);
    expect(r.observed).toEqual([true, true]);
    expect(r.price).toEqual([100, 89]);
    expect(s.points).toBe(3);
  });

  it('closes positions proportionally when open interest falls', () => {
    const r = estimateLiquidationMap(
      [{ key: 'x', leverages: [10], points: [pt(0, 100, 1000), pt(1, 100, 1100), pt(2, 100, 550)] }],
      opts,
    );
    // 1100 → 550 closes half of all positions, including the 100 opened at minute 1.
    expect(r.series[0]!.short[bucket(110)]).toBeCloseTo(5_500, 6);
    expect(r.series[0]!.long[bucket(90)]).toBeCloseTo(4_500, 6);
  });

  it('does not attribute open interest that appeared during a gap, and splits evenly over tiers', () => {
    const r = estimateLiquidationMap(
      [
        {
          key: 'x',
          leverages: [10, 20],
          points: [pt(0, 100, 1000), pt(5, 100, 2000), pt(6, 100, 2200)],
        },
      ],
      opts,
    );
    const s = r.series[0]!;
    // Only the 200 opened from minute 5 to 6 counts, 100 per tier.
    expect(s.short[bucket(110)]).toBeCloseTo(100 * 110, 6);
    expect(s.short[bucket(105)]).toBeCloseTo(100 * 105, 6);
    const total = s.long.reduce((a, b) => a + b, 0) + s.short.reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(100 * (90 + 95 + 110 + 105), 6);
  });

  it('applies a fall in open interest across a gap, since at least that much was closed', () => {
    const r = estimateLiquidationMap(
      [{ key: 'x', leverages: [10], points: [pt(0, 100, 1000), pt(1, 100, 1100), pt(8, 100, 550)] }],
      opts,
    );
    expect(r.series[0]!.short[bucket(110)]).toBeCloseTo(5_500, 6);
  });

  it('marks columns without any snapshot as not observed but keeps the open levels', () => {
    const r = estimateLiquidationMap(
      [{ key: 'x', leverages: [10], points: [pt(0, 100, 1000), pt(1, 100, 1100)] }],
      opts,
    );
    expect(r.observed).toEqual([true, false]);
    expect(r.price).toEqual([100, null]);
    expect(r.heat[1 * grid.size + bucket(110)]).toBeCloseTo(11_000, 6);
  });

  it('sums series in the heatmap and keeps them apart in the levels', () => {
    const points = [pt(0, 100, 10), pt(1, 100, 20)];
    const r = estimateLiquidationMap(
      [
        { key: 'a', leverages: [10], points },
        { key: 'b', leverages: [10], points },
      ],
      opts,
    );
    for (const s of r.series) expect(s.short[bucket(110)]).toBeCloseTo(1_100, 6);
    expect(r.heat[bucket(110)]).toBeCloseTo(2_200, 6);
  });
});

describe('quantizeHeat', () => {
  it('scales to 0..255 of a high quantile, clipping above it and keeping non-zero cells visible', () => {
    const v = new Float64Array([0, 1, 2, 3, 1000]);
    const { bytes, max } = quantizeHeat(v, 0.75);
    expect(max).toBe(1000);
    expect(bytes[0]).toBe(0);
    expect(bytes[1]).toBe(1);
    expect(bytes[4]).toBe(255);
    const q = quantizeHeat(new Float64Array([0, 0]));
    expect(q.max).toBe(0);
  });
});
