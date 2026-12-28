import { describe, expect, it } from 'vitest';
import {
  clusterIds,
  clusterMean,
  controlTrade,
  holm,
  judge,
  maxDrawdownPct,
  randomMoments,
  seededRandom,
  summarizeTrades,
  thirdsOf,
  weekStart,
  type ControlCandle,
  type VerdictInput,
} from './sim-stats.js';

const M = 60_000;
const H = 60 * M;

describe('clusters', () => {
  it('groups trades within the horizon of the first one, whatever their order', () => {
    expect(clusterIds([0, 2 * H, 5 * H, 4 * H, 9.5 * H], 4 * H)).toEqual([0, 0, 1, 0, 2]);
  });
  it('limits the horizon to one hour below and a day above', () => {
    expect(clusterIds([0, 50 * M, 70 * M], 5 * M)).toEqual([0, 0, 1]);
    expect(clusterIds([0, 23 * H, 25 * H], 72 * H)).toEqual([0, 0, 1]);
  });
});

describe('clusterMean', () => {
  it('is reproducible and wider for clustered trades than for independent ones', () => {
    const random = seededRandom(7);
    const shocks = Array.from({ length: 20 }, () => random() * 10 - 4);
    const values = shocks.flatMap((s) => [s, s, s, s, s]);
    const clustered = clusterMean(
      values,
      values.map((_, i) => Math.floor(i / 5)),
    )!;
    const naive = clusterMean(
      values,
      values.map((_, i) => i),
    )!;
    expect(
      clusterMean(
        values,
        values.map((_, i) => Math.floor(i / 5)),
      ),
    ).toEqual(clustered);
    expect(clustered.high! - clustered.low!).toBeGreaterThan((naive.high! - naive.low!) * 1.7);
    expect(clustered.low!).toBeLessThan(clustered.mean);
  });
  it('says nothing about the spread of a single cluster', () => {
    expect(clusterMean([1, 2, 3], [0, 0, 0])).toEqual({ mean: 2, low: null, high: null, pValue: null });
    expect(clusterMean([], [])).toBeNull();
  });
  it('gives a small p-value only for a clear gain', () => {
    const ids = Array.from({ length: 30 }, (_, i) => i);
    expect(
      clusterMean(
        ids.map((i) => 1 + (i % 3)),
        ids,
      )!.pValue,
    ).toBeLessThan(0.001);
    expect(
      clusterMean(
        ids.map((i) => (i % 2 ? 1 : -1)),
        ids,
      )!.pValue,
    ).toBeGreaterThan(0.3);
  });
});

describe('holm', () => {
  it('adjusts step by step and keeps the order', () => {
    const r = holm([0.01, null, 0.04, 0.03]);
    expect(r[0]).toBeCloseTo(0.03, 12);
    expect(r[1]).toBeNull();
    expect(r[3]).toBeCloseTo(0.06, 12);
    expect(r[2]).toBeCloseTo(0.06, 12);
    expect(holm([0.9, 0.8])).toEqual([1, 1]);
  });
});

describe('summary', () => {
  const t = (i: number, net: number) => ({
    openedAt: i * 10 * H,
    closedAt: i * 10 * H + H,
    net,
    gross: net + 1,
    slippage: 0.2,
    fees: 1.1,
    funding: 0.1,
    mfePct: 1,
    maePct: -1,
  });
  it('adds up the parts of the result', () => {
    const s = summarizeTrades([t(0, 10), t(1, -4), t(2, -2), t(3, 6)], H, 10_000);
    expect(s).toMatchObject({ trades: 4, clusters: 4, net: 10, winRate: 0.5, median: 2 });
    expect(s.profitFactor).toBeCloseTo(16 / 6, 10);
    expect(s.price - s.slippage - s.fees + s.funding).toBeCloseTo(s.net, 10);
    expect(s.drawdownPct).toBeCloseTo(0.06, 10);
  });
  it('measures the drawdown in the order of closing', () => {
    expect(
      maxDrawdownPct(
        [
          { closedAt: 2, net: -300 },
          { closedAt: 1, net: 100 },
          { closedAt: 3, net: -100 },
        ],
        10_000,
      ),
    ).toBeCloseTo(4, 10);
    expect(maxDrawdownPct([], 10_000)).toBe(0);
  });
  it('splits the period into thirds', () => {
    expect(
      thirdsOf(
        [
          { openedAt: 0, net: 1 },
          { openedAt: 50, net: 2 },
          { openedAt: 90, net: -3 },
        ],
        0,
        90,
      ),
    ).toEqual([1, 2, -3]);
  });
});

describe('controlTrade', () => {
  const candles = (prices: number[], from = 0): ControlCandle[] =>
    prices.map((p, i) => ({ openTime: from + i * M, open: p, high: p + 0.5, low: p - 0.5, close: p }));
  const leg = (c: ControlCandle[], p: object = {}) => ({
    side: 1 as const,
    weight: 1,
    candles: c,
    feeRate: 0,
    slippagePct: 0,
    funding: [],
    ...p,
  });
  const x = { entryAt: 30_000, holdMs: 3 * M, stopPct: null, targetPct: null };

  it('enters at the next open and leaves at the open after the holding time', () => {
    const r = controlTrade([leg(candles([100, 101, 102, 103, 104.03]))], x);
    expect(r).toMatchObject({ reason: 'time', exitAt: 4 * M });
    expect(r!.netPct).toBeCloseTo((104.03 / 101 - 1) * 100, 10);
  });
  it('takes the stop at the worst price of its minute, before the target', () => {
    const c = candles([100, 100, 100]);
    c[2] = { openTime: 2 * M, open: 100, high: 110, low: 90, close: 100 };
    const r = controlTrade([leg(c)], { ...x, stopPct: 2, targetPct: 2 });
    expect(r!.reason).toBe('stop');
    expect(r!.netPct).toBeCloseTo(-10, 10);
    expect(controlTrade([leg(c, { side: -1 })], { ...x, stopPct: 2, targetPct: null })!.netPct).toBeCloseTo(
      -10,
      10,
    );
    c[2]!.low = 99;
    expect(controlTrade([leg(c)], { ...x, stopPct: 2, targetPct: 2 })).toMatchObject({ reason: 'target' });
  });
  it('charges fees on both fills, slippage and funding by side', () => {
    const c = candles([100, 100, 100, 100, 100]);
    const cost = {
      feeRate: 0.0005,
      slippagePct: 0.02,
      funding: [
        { at: 2 * M, rate: 0.001 },
        { at: 9 * M, rate: 1 },
      ],
    };
    expect(controlTrade([leg(c, cost)], x)!.netPct).toBeCloseTo(-0.1 - 0.02 - 0.1, 10);
    expect(controlTrade([leg(c, { ...cost, side: -1 })], x)!.netPct).toBeCloseTo(-0.1 - 0.02 + 0.1, 10);
  });
  it('closes a hedge leg at the same moment with its own weight', () => {
    const r = controlTrade(
      [
        leg(candles([100, 100, 100, 100, 102])),
        leg(candles([10, 10, 10, 10, 10.1]), { side: -1, weight: 1.5 }),
      ],
      x,
    );
    expect(r!.netPct).toBeCloseTo(2 - 1.5, 10);
  });
  it('gives nothing without candles at the entry or exit', () => {
    expect(controlTrade([leg(candles([100, 100], 60 * M))], x)).toBeNull();
    expect(controlTrade([leg(candles([100, 100]))], x)).toBeNull();
  });
});

describe('random moments', () => {
  it('starts weeks on Monday, UTC', () => {
    expect(new Date(weekStart(Date.UTC(2026, 11, 28, 5))).toISOString()).toBe('2026-12-28T00:00:00.000Z');
    expect(new Date(weekStart(Date.UTC(2027, 0, 3, 23))).toISOString()).toBe('2026-12-28T00:00:00.000Z');
  });
  it('stays away from signals and is reproducible', () => {
    const q = { from: 0, to: 48 * H, signals: [10 * H, 30 * H], minGapMs: 4 * H, count: 20, seed: 3 };
    const r = randomMoments(q);
    expect(r).toHaveLength(20);
    expect(randomMoments(q)).toEqual(r);
    for (const t of r)
      expect(Math.min(Math.abs(t - 10 * H), Math.abs(t - 30 * H))).toBeGreaterThanOrEqual(4 * H);
  });
  it('returns what there is when signals leave no room', () => {
    const signals = Array.from({ length: 48 }, (_, i) => i * H);
    expect(randomMoments({ from: 0, to: 48 * H, signals, minGapMs: 4 * H, count: 20, seed: 1 })).toEqual([]);
  });
});

describe('judge', () => {
  const good: VerdictInput = {
    stage: 'confirmation',
    trades: 60,
    clusters: 25,
    adjustedP: 0.01,
    controlLow: 0.1,
    lateDiff: 0.2,
    needsLate: true,
    thirds: [5, -1, 4],
    slowMean: 0.3,
    drawdownPct: 3,
    failedShare: 0.02,
    assumedFees: 0,
  };
  const v = (p: Partial<VerdictInput>) => judge({ ...good, ...p }).verdict;
  it('passes only with everything at once, in confirmation', () => {
    expect(v({})).toBe('passed');
    expect(v({ stage: 'exploration' })).toBe('insufficient_data');
  });
  it('fails on any broken condition with a full sample', () => {
    for (const p of [
      { adjustedP: 0.06 },
      { controlLow: -0.1 },
      { lateDiff: -0.1 },
      { thirds: [9, -1, -1] },
      { slowMean: 0 },
      { drawdownPct: 10.1 },
      { failedShare: 0.051 },
    ])
      expect(v(p), JSON.stringify(p)).toBe('failed');
  });
  it('waits while the sample, the controls or real fees are missing', () => {
    for (const p of [
      { trades: 49 },
      { clusters: 19 },
      { controlLow: null },
      { lateDiff: null },
      { assumedFees: 1 },
    ])
      expect(v(p), JSON.stringify(p)).toBe('insufficient_data');
    expect(v({ trades: 10, adjustedP: 0.9 })).toBe('insufficient_data');
    expect(v({ needsLate: false, lateDiff: null })).toBe('passed');
    // Nothing is "met" before the first trade.
    const empty = judge({
      ...good,
      trades: 0,
      clusters: 0,
      adjustedP: null,
      controlLow: null,
      lateDiff: null,
      slowMean: null,
      drawdownPct: 0,
      failedShare: 0,
    });
    expect(empty.checks.filter((c) => c.ok).map((c) => c.id)).toEqual(['stage']);
  });
});
