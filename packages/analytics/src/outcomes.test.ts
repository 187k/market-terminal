import { describe, expect, it } from 'vitest';
import {
  directionalMovePct,
  inferSettlements,
  largestGapMs,
  legFundingUsd,
  moveStats,
  pairMovePct,
  paperTradeResult,
  strengthBucket,
  updateExcursion,
} from './outcomes.js';

describe('outcome moves', () => {
  it('measures the move in the signal direction', () => {
    expect(directionalMovePct(100, 101, 1)).toBeCloseTo(1, 12);
    expect(directionalMovePct(100, 101, -1)).toBeCloseTo(-1, 12);
    expect(directionalMovePct(0, 101, 1)).toBeNull();
    expect(directionalMovePct(100, Number.NaN, 1)).toBeNull();
  });

  it('measures a pair as long return minus short return', () => {
    // long +1 %, short −0.5 % → the pair gained 1.5 %
    expect(pairMovePct(100, 101, 200, 199)).toBeCloseTo(1.5, 12);
    // both legs move together: no change
    expect(pairMovePct(100, 102, 50, 51)).toBeCloseTo(0, 12);
  });

  it('keeps the best and worst move', () => {
    let x = { mfe: 0, mae: 0 };
    for (const m of [0.4, -0.2, 1.1, -0.6, 0.3]) x = updateExcursion(x, m);
    expect(x).toEqual({ mfe: 1.1, mae: -0.6 });
  });
});

describe('funding from history', () => {
  const H = 3_600_000;
  const pts = [
    { ts: 0, fundingRate: 0.0001, nextFundingTime: 8 * H, mark: 100 },
    { ts: 7.9 * H, fundingRate: 0.0002, nextFundingTime: 8 * H, mark: 110 },
    { ts: 8.1 * H, fundingRate: -0.0001, nextFundingTime: 16 * H, mark: 111 },
    { ts: 16.1 * H, fundingRate: 0, nextFundingTime: 24 * H, mark: 90 },
  ];

  it('infers settlements where the next funding time moves forward', () => {
    expect(inferSettlements(pts)).toEqual([
      { at: 8 * H, rate: 0.0002, mark: 110 },
      { at: 16 * H, rate: -0.0001, mark: 111 },
    ]);
  });

  it('charges the long and credits the short, per asset unit', () => {
    const s = inferSettlements(pts);
    // 1000PEPE-style multiplier: 10 asset units, mark 110 per 1000 units → 1.1 USD notional
    expect(legFundingUsd(s, 0, 9 * H, 10, 1000, 1)).toBeCloseTo(0.0002 * 10 * 0.11, 15);
    // short over both settlements: −(0.0002·110) − (−0.0001·111) per unit
    expect(legFundingUsd(s, 0, 17 * H, 1, 1, -1)).toBeCloseTo(-0.022 + 0.0111, 12);
    // settlement at exactly `from` is excluded, at `to` included
    expect(legFundingUsd(s, 8 * H, 16 * H, 1, 1, 1)).toBeCloseTo(-0.0111, 12);
    expect(legFundingUsd([{ at: 8 * H, rate: 0.001, mark: null }], 0, 9 * H, 1, 1, 1)).toBeNull();
  });

  it('finds the largest gap including the range edges', () => {
    expect(largestGapMs(pts, 0, 17 * H)).toBeCloseTo(8 * H, 6);
    expect(largestGapMs([], 0, 10)).toBe(10);
  });
});

describe('paper trade', () => {
  it('nets the round trip after four taker fills and funding', () => {
    // 10 units: long bought 100, sold 100.5; short sold 101, bought back 100.6
    const r = paperTradeResult({
      qty: 10,
      entryLong: 100,
      entryShort: 101,
      exitLong: 100.5,
      exitShort: 100.6,
      longFeeRate: 0.0005,
      shortFeeRate: 0.0004,
      fundingUsd: 0.2,
    });
    expect(r.grossUsd).toBeCloseTo(5 + 4, 9);
    expect(r.feesUsd).toBeCloseTo(10 * 200.5 * 0.0005 + 10 * 201.6 * 0.0004, 9);
    expect(r.netUsd).toBeCloseTo(9 - r.feesUsd - 0.2, 9);
    expect(r.netPct).toBeCloseTo((r.netUsd / 1000) * 100, 9);
  });

  it('counts unknown funding as zero but reports it as unknown', () => {
    const r = paperTradeResult({
      qty: 1,
      entryLong: 100,
      entryShort: 100,
      exitLong: 100,
      exitShort: 100,
      longFeeRate: 0,
      shortFeeRate: 0,
      fundingUsd: null,
    });
    expect(r).toMatchObject({ netUsd: 0, fundingUsd: null });
  });
});

describe('performance statistics', () => {
  it('computes hit rate, mean, median and excursions over values only', () => {
    const s = moveStats([
      { movePct: 1, maxFavourablePct: 2, maxAdversePct: -0.5 },
      { movePct: -0.5, maxFavourablePct: 0.2, maxAdversePct: -1 },
      { movePct: 0.3, maxFavourablePct: 0.4, maxAdversePct: 0 },
      { movePct: null, maxFavourablePct: null, maxAdversePct: null },
    ]);
    expect(s.count).toBe(3);
    expect(s.hitRate).toBeCloseTo(2 / 3, 12);
    expect(s.meanMovePct).toBeCloseTo(0.8 / 3, 12);
    expect(s.medianMovePct).toBeCloseTo(0.3, 12);
    expect(s.medianMfePct).toBeCloseTo(0.4, 12);
    expect(s.medianMaePct).toBeCloseTo(-0.5, 12);
    expect(moveStats([]).hitRate).toBeNull();
  });

  it('buckets opening strength', () => {
    expect([null, 1, 1.6, 2, 5].map(strengthBucket)).toEqual(['unknown', '1–1.5×', '1.5–2×', '2–3×', '≥3×']);
  });
});
