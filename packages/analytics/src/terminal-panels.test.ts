import { describe, expect, it } from 'vitest';
import { bucketOf, buildPanels, type PanelBucket, type PanelLeg } from './terminal-panels.js';

const M = 60_000;
const B = 5 * M;
const range = { from: 0, to: 3 * B, bucketMs: B, origin: 0 };
const NOW = 10 * B;

const bucket = (t: number, p: Partial<PanelBucket> = {}): PanelBucket => ({
  t,
  openInterest: null,
  fundingRate: null,
  fundingIntervalHours: null,
  flowVolume: null,
  flowBuyVolume: null,
  flowMinutes: 0,
  longShare: null,
  topLongShare: null,
  ...p,
});
const leg = (key: string, buckets: PanelBucket[], multiplier = 1, oiOneSide = true): PanelLeg => ({
  key,
  multiplier,
  oiOneSide,
  buckets,
});

describe('buildPanels, one exchange', () => {
  const p = buildPanels(
    [
      leg(
        'bybit',
        [
          bucket(0, { openInterest: 100, fundingRate: 0.0001, fundingIntervalHours: 8, longShare: 0.6 }),
          bucket(B, { openInterest: 110, flowVolume: 10, flowBuyVolume: 7, flowMinutes: 5 }),
          bucket(2 * B, { flowVolume: 4, flowBuyVolume: 1, flowMinutes: 3 }),
        ],
        1000,
      ),
    ],
    range,
    NOW,
  );

  it('keeps the exchange units and leaves gaps empty', () => {
    expect(p.times).toEqual([0, B, 2 * B]);
    expect(p.openInterest).toEqual([100, 110, null]);
    expect(p.oiChange).toEqual([null, 10, null]);
    expect(p.funding[0]).toBeCloseTo(0.01);
    expect(p.fundingIntervalHours[0]).toBe(8);
    expect(p.longShare[0]).toBeCloseTo(60);
  });

  it('derives CVD per bucket with the bots’ formula and reports coverage', () => {
    expect(p.cvdDelta).toEqual([null, 4, -2]);
    expect(p.flowCoverage).toEqual([0, 1, 0.6]);
  });
});

describe('buildPanels, all exchanges', () => {
  const legs = [
    leg('bybit', [bucket(0, { openInterest: 10 }), bucket(B, { openInterest: 12 })], 1),
    leg(
      'binance',
      [bucket(0, { openInterest: 2 }), bucket(B, { openInterest: 3 }), bucket(2 * B, { openInterest: 4 })],
      1000,
    ),
    leg('bingx', [bucket(0, { openInterest: 999 })], 1, false),
  ];

  it('adds open interest in asset units and counts the exchanges behind each sum', () => {
    const p = buildPanels(legs, range, NOW);
    expect(p.openInterest).toEqual([2010, 3012, 4000]);
    expect(p.oiCount).toEqual([2, 2, 1]);
    expect(p.oiKeys).toEqual(['bybit', 'binance']);
    expect(p.oiExcludedKeys).toEqual(['bingx']);
  });

  it('sums the change over exchanges that have both values', () => {
    expect(buildPanels(legs, range, NOW).oiChange).toEqual([null, 1002, 1000]);
  });

  it('takes the median of 24 h funding and of long shares', () => {
    const p = buildPanels(
      [
        leg('a', [bucket(0, { fundingRate: 0.0001, fundingIntervalHours: 8, longShare: 0.5 })]),
        leg('b', [bucket(0, { fundingRate: 0.0001, fundingIntervalHours: 1, longShare: 0.7 })]),
        leg('c', [bucket(0, { fundingRate: 0.0002, fundingIntervalHours: 4, longShare: 0.4 })]),
      ],
      { ...range, to: B },
      NOW,
    );
    expect(p.funding[0]).toBeCloseTo(0.12);
    expect(p.longShare[0]).toBeCloseTo(50);
    expect(p.fundingIntervalHours[0]).toBeNull();
  });

  it('counts the forming bucket’s coverage only up to now', () => {
    const p = buildPanels(
      [leg('a', [bucket(2 * B, { flowVolume: 1, flowBuyVolume: 1, flowMinutes: 2 })])],
      range,
      2 * B + 2 * M + 30_000,
    );
    expect(p.flowCoverage[2]).toBe(1);
  });
});

describe('bucketOf', () => {
  it('aligns to the origin', () => {
    expect(bucketOf(7 * M, 2 * M, B)).toBe(2 * M + B);
    expect(bucketOf(M, 2 * M, B)).toBe(2 * M - B);
  });
});
