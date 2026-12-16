import { describe, expect, it } from 'vitest';
import { anchoredVwap, cumulativeSum, ema, rma, rsi, sma, utcPeriodStart } from './indicators.js';

const arr = (a: Float64Array) => Array.from(a);

describe('sma', () => {
  it('averages the last period values and is NaN before', () => {
    expect(arr(sma([1, 2, 3, 4, 5], 3))).toEqual([Number.NaN, Number.NaN, 2, 3, 4]);
  });

  it('restarts after a missing value instead of bridging it', () => {
    expect(arr(sma([1, 2, Number.NaN, 4, 5, 6], 2))).toEqual([
      Number.NaN,
      1.5,
      Number.NaN,
      Number.NaN,
      4.5,
      5.5,
    ]);
  });
});

describe('ema', () => {
  it('is seeded with the SMA and then smooths with 2 / (n + 1)', () => {
    const out = arr(ema([2, 4, 6, 8], 3));
    expect(out.slice(0, 2)).toEqual([Number.NaN, Number.NaN]);
    expect(out[2]).toBe(4);
    expect(out[3]).toBeCloseTo(0.5 * 8 + 0.5 * 4);
  });

  it('equals the input for a constant series', () => {
    expect(arr(ema([5, 5, 5, 5, 5], 2)).slice(1)).toEqual([5, 5, 5, 5]);
  });
});

describe('rma', () => {
  it('smooths with 1 / n after the SMA seed', () => {
    const out = arr(rma([1, 2, 3, 6], 3));
    expect(out[2]).toBe(2);
    expect(out[3]).toBeCloseTo((1 / 3) * 6 + (2 / 3) * 2);
  });
});

describe('rsi', () => {
  it('matches a hand-computed Wilder RSI', () => {
    // Changes: +1, −0.5, +1, +0.5 → period 2: seed up (1+0)/2 = 0.5, down (0+0.5)/2 = 0.25.
    const out = arr(rsi([10, 11, 10.5, 11.5, 12], 2));
    expect(out.slice(0, 2)).toEqual([Number.NaN, Number.NaN]);
    expect(out[2]).toBeCloseTo(100 - 100 / (1 + 0.5 / 0.25));
    const up = 0.5 * 1 + 0.5 * 0.5;
    const down = 0.5 * 0 + 0.5 * 0.25;
    expect(out[3]).toBeCloseTo(100 - 100 / (1 + up / down));
  });

  it('is 100 with only gains, 0 with only losses, and undefined without movement', () => {
    expect(rsi([1, 2, 3, 4], 2)[3]).toBe(100);
    expect(rsi([4, 3, 2, 1], 2)[3]).toBe(0);
    expect(rsi([1, 1, 1, 1], 2)[3]).toBeNaN();
  });
});

describe('utcPeriodStart', () => {
  const t = Date.UTC(2026, 11, 17, 15, 30); // Thursday 17 Dec 2026, 15:30 UTC
  it('finds the UTC day, the Monday and the first of the month', () => {
    expect(utcPeriodStart(t, 'day')).toBe(Date.UTC(2026, 11, 17));
    expect(utcPeriodStart(t, 'week')).toBe(Date.UTC(2026, 11, 14));
    expect(utcPeriodStart(t, 'month')).toBe(Date.UTC(2026, 11, 1));
  });

  it('keeps a Monday as its own week start', () => {
    expect(utcPeriodStart(Date.UTC(2026, 11, 14, 0, 0), 'week')).toBe(Date.UTC(2026, 11, 14));
    expect(utcPeriodStart(Date.UTC(1970, 0, 1), 'week')).toBe(Date.UTC(1969, 11, 29));
  });
});

describe('anchoredVwap', () => {
  const bar = (openTime: number, h: number, l: number, c: number, volume: number) => ({
    openTime,
    high: h,
    low: l,
    close: c,
    volume,
  });

  it('weights the typical price by volume and restarts each UTC day', () => {
    const d0 = Date.UTC(2026, 11, 17, 22);
    const out = arr(
      anchoredVwap(
        [
          bar(d0, 12, 9, 9, 1),
          bar(d0 + 3_600_000, 13, 10, 13, 3),
          bar(Date.UTC(2026, 11, 18), 21, 19, 20, 2),
        ],
        'day',
      ),
    );
    expect(out[0]).toBe(10);
    expect(out[1]).toBeCloseTo((10 * 1 + 12 * 3) / 4);
    expect(out[2]).toBe(20);
  });

  it('is undefined until the period has volume', () => {
    expect(arr(anchoredVwap([bar(0, 2, 1, 1.5, 0), bar(60_000, 3, 1, 2, 1)], 'day'))).toEqual([
      Number.NaN,
      2,
    ]);
  });
});

describe('cumulativeSum', () => {
  it('adds up and leaves unrecorded buckets out', () => {
    expect(arr(cumulativeSum([1, -2, Number.NaN, 4]))).toEqual([1, -1, Number.NaN, 3]);
  });
});
