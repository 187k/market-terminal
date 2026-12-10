import { describe, expect, it } from 'vitest';
import {
  absLagChangesPct,
  flowWindow,
  rollingRangePct,
  rollingSums,
  sameTimeOfDay,
  sameTimeOfDayDays,
  type FlowMinute,
} from './flow.js';

const MIN = 60_000;
const m = (i: number, volume: number, buy: number, high: number | null = 10, low: number | null = 9) =>
  ({ openTime: i * MIN, volume, buyVolume: buy, trades: volume > 0 ? 2 : 0, high, low }) satisfies FlowMinute;

describe('flowWindow', () => {
  it('sums the minutes in [from, to) and derives CVD and range', () => {
    const w = flowWindow([m(0, 5, 4, 11, 9), m(1, 3, 1, 12, 10), m(2, 9, 9)], 0, 2 * MIN);
    expect(w).toMatchObject({ minutes: 2, expected: 2, complete: true, volume: 8, buyVolume: 5 });
    expect(w.sellVolume).toBe(3);
    expect(w.cvd).toBe(2);
    expect(w.high).toBe(12);
    expect(w.low).toBe(9);
    expect(w.rangePct).toBeCloseTo(((12 - 9) / 9) * 100);
  });

  it('marks a window with an unrecorded minute as incomplete instead of filling it', () => {
    const w = flowWindow([m(0, 5, 4), m(2, 1, 1)], 0, 3 * MIN);
    expect(w).toMatchObject({ minutes: 2, expected: 3, complete: false, volume: 6 });
  });

  it('has no range without trades', () => {
    expect(flowWindow([m(0, 0, 0, null, null)], 0, MIN).rangePct).toBeNull();
  });
});

describe('rollingSums', () => {
  it('sums consecutive values and leaves a sum with a gap missing', () => {
    const out = Array.from(rollingSums([1, 2, 3, Number.NaN, 5, 6, 7], 3));
    expect(out.slice(2)).toEqual([6, Number.NaN, Number.NaN, Number.NaN, 18]);
    expect(Number.isNaN(out[0]!)).toBe(true);
  });
});

describe('sameTimeOfDay', () => {
  it('takes the buckets around the same time on earlier days, skipping gaps', () => {
    // 4 buckets per day, 3 days + today; value = day * 10 + bucket.
    const xs = [0, 1, 2, 3, 10, 11, 12, 13, 20, Number.NaN, 22, 23, 30, 31, 32, 33];
    const now = 13; // day 3, bucket 1
    expect(sameTimeOfDay(xs, now, 4, 1, 3).sort((a, b) => a - b)).toEqual([0, 1, 2, 10, 11, 12, 20, 22]);
    expect(sameTimeOfDayDays(xs, now, 4, 0, 3)).toBe(2); // day 2 bucket 1 is missing
  });
});

describe('rollingRangePct and absLagChangesPct', () => {
  it('spans consecutive buckets and leaves gaps missing', () => {
    const r = Array.from(rollingRangePct([10, 12, 11, Number.NaN], [9, 10, 8, 9], 2));
    expect(r[1]).toBeCloseTo(((12 - 9) / 9) * 100);
    expect(r[2]).toBeCloseTo(((12 - 8) / 8) * 100);
    expect(Number.isNaN(r[3]!)).toBe(true);
    const c = Array.from(absLagChangesPct([100, 110, 99], 1));
    expect(c[1]).toBeCloseTo(10);
    expect(c[2]).toBeCloseTo(10);
  });
});
