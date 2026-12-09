import { describe, expect, it } from 'vitest';
import {
  adaptiveStrength,
  lagChangesPct,
  MAD_SCALE,
  medianMad,
  oneMinuteReturnMoments,
  robustZ,
  stdevFromMoments,
  typicalMove,
  volatilityScaledMove,
} from './baseline.js';
import { stdev } from './basic.js';

describe('medianMad', () => {
  it('computes median and MAD, ignoring non-finite values', () => {
    expect(medianMad([1, 2, 3, 4, 100, NaN, Infinity])).toEqual({ median: 3, mad: 1, n: 5 });
    expect(medianMad([2, 4])).toEqual({ median: 3, mad: 1, n: 2 });
  });
  it('is null for an empty sample', () => {
    expect(medianMad([])).toBeNull();
    expect(medianMad([NaN])).toBeNull();
  });
  it('is barely moved by outliers', () => {
    const calm = Array.from({ length: 101 }, (_, i) => (i % 2 ? 1 : -1) * (i % 5));
    const withSpikes = [...calm.slice(0, 96), 500, -400, 300, 900, -800];
    expect(medianMad(withSpikes)!.mad).toBeCloseTo(medianMad(calm)!.mad, 0);
  });
});

describe('robustZ', () => {
  const b = { median: 1, mad: 2, n: 1000 };
  it('scales by 1.4826 × MAD', () => {
    const z = robustZ(1 + 3 * MAD_SCALE * 2, b, 100);
    expect(z.available && z.z).toBeCloseTo(3, 10);
    expect(typicalMove(b)).toBeCloseTo(2.9652, 4);
  });
  it('is warming up without a baseline or with too few samples', () => {
    expect(robustZ(5, null, 10)).toEqual({ available: false, reason: 'warming_up' });
    expect(robustZ(5, { ...b, n: 9 }, 10)).toEqual({ available: false, reason: 'warming_up' });
  });
  it('reports no variation when MAD is 0, never an infinite z', () => {
    expect(robustZ(5, { median: 1, mad: 0, n: 1000 }, 10)).toEqual({
      available: false,
      reason: 'no_variation',
    });
  });
  it('is negative below the median', () => {
    const z = robustZ(-5, b, 1);
    expect(z.available && z.z).toBeLessThan(0);
  });
});

describe('adaptiveStrength', () => {
  const z = (v: number) => ({ available: true as const, z: v });
  const warming = { available: false as const, reason: 'warming_up' as const };
  const base = { absRatio: 1.5, zThreshold: 4, absoluteWhileWarmingUp: true };
  it('absolute ignores the z-score', () => {
    expect(adaptiveStrength({ ...base, mode: 'absolute', z: warming })).toEqual({
      strength: 1.5,
      basis: 'absolute',
      zRatio: null,
    });
  });
  it('zscore uses z ÷ threshold only and needs a z-score', () => {
    expect(adaptiveStrength({ ...base, mode: 'zscore', z: z(8) })).toMatchObject({
      strength: 2,
      basis: 'zscore',
    });
    expect(adaptiveStrength({ ...base, mode: 'zscore', z: warming })).toBeNull();
  });
  it('both takes the weaker of the two', () => {
    expect(adaptiveStrength({ ...base, mode: 'both', z: z(8) })).toMatchObject({ strength: 1.5, zRatio: 2 });
    expect(adaptiveStrength({ ...base, mode: 'both', z: z(2) })).toMatchObject({
      strength: 0.5,
      basis: 'both',
    });
  });
  it('a z-score against the direction counts as 0', () => {
    expect(adaptiveStrength({ ...base, mode: 'both', z: z(-6) })).toMatchObject({ strength: 0 });
  });
  it('both falls back to the absolute ratio while warming up, labelled, or stays silent', () => {
    expect(adaptiveStrength({ ...base, mode: 'both', z: warming })).toEqual({
      strength: 1.5,
      basis: 'absolute_warming_up',
      zRatio: null,
    });
    expect(adaptiveStrength({ ...base, mode: 'both', z: warming, absoluteWhileWarmingUp: false })).toBeNull();
  });
});

describe('lagChangesPct', () => {
  it('skips missing and non-positive values instead of filling them', () => {
    expect(lagChangesPct([100, 110, NaN, 121, 0, 50], 1)).toEqual([10, -100]);
    expect(lagChangesPct([100, 50, 200], 2)).toEqual([100]);
    expect(lagChangesPct([1, 2], 0)).toEqual([]);
  });
});

describe('volatility', () => {
  it('one-minute return moments skip gaps and match the plain standard deviation', () => {
    const closes = [100, 101, 99.5, 100.2, 100.9];
    const candles = closes.map((close, i) => ({ openTime: i * 60_000, close }));
    const m = oneMinuteReturnMoments(candles);
    const returns = closes.slice(1).map((c, i) => Math.log(c / closes[i]!) * 100);
    expect(m.n).toBe(4);
    expect(stdevFromMoments(m)).toBeCloseTo(stdev(returns)!, 10);
    const gap = [...candles.slice(0, 2), { openTime: 5 * 60_000, close: 120 }];
    expect(oneMinuteReturnMoments(gap).n).toBe(1);
    expect(stdevFromMoments({ n: 1, sum: 1, sumSq: 1 })).toBeNull();
  });
  it('scales a move by σ × √minutes', () => {
    expect(volatilityScaledMove(3, 0.1, 900)).toBeCloseTo(1, 10);
    expect(volatilityScaledMove(3, 0, 900)).toBeNull();
  });
  it('the same move is large for a calm coin and ordinary for a volatile one', () => {
    // BTC: σ 0.05 %/min; a small cap: σ 0.6 %/min. A 2 % move in 30 minutes:
    expect(volatilityScaledMove(2, 0.05, 30)!).toBeGreaterThan(5);
    expect(volatilityScaledMove(2, 0.6, 30)!).toBeLessThan(1);
  });
});
