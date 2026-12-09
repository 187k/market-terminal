import { describe, expect, it } from 'vitest';
import { buildPerformance, type PerformanceQuery, type PerformanceRow } from './performance.js';

const H = 3_600_000;
const out = (horizon: string, movePct: number | null, status = 'done', reason: string | null = null) => ({
  horizon,
  status,
  movePct,
  maxFavourablePct: movePct === null ? null : Math.max(movePct, 0) + 0.5,
  maxAdversePct: movePct === null ? null : Math.min(movePct, 0) - 0.2,
  metric: movePct === null ? null : movePct * 2,
  reason,
});

function row(over: Partial<PerformanceRow>): PerformanceRow {
  return {
    exchange: 'bybit',
    asset: 'BTC',
    firstSeenAt: 0,
    resolvedAt: null,
    strength: 1.2,
    venue: 'bybit',
    tracked: true,
    outcomes: [],
    paper: null,
    ...over,
  };
}

const q = (over: Partial<PerformanceQuery> = {}): PerformanceQuery => ({
  scanner: 'fair-price',
  from: 0,
  to: 10 * H,
  groupBy: 'none',
  ...over,
});

describe('buildPerformance', () => {
  const rows = [
    row({
      outcomes: [out('1h', 1), out('5m', null, 'missing', 'no fresh data from bybit')],
      resolvedAt: 2 * H,
    }),
    row({
      asset: 'ETH',
      exchange: 'gate',
      venue: 'gate',
      strength: 2.5,
      outcomes: [out('1h', -0.5)],
      resolvedAt: 4 * H,
    }),
    row({ outcomes: [out('1h', 0.3), out('5m', null, 'pending')] }),
    row({ tracked: false, venue: null, outcomes: [] }),
  ];

  it('aggregates hit rate, moves, excursions, missing data and lifetime per horizon', () => {
    const r = buildPerformance(q(), rows, 123);
    expect(r.total).toMatchObject({
      signals: 4,
      tracked: 3,
      resolved: 2,
      medianLifetimeMs: 3 * H,
      paper: null,
    });
    const h1 = r.total.horizons.find((h) => h.horizon === '1h')!;
    expect(h1.count).toBe(3);
    expect(h1.hitRate).toBeCloseTo(2 / 3, 12);
    expect(h1.medianMovePct).toBeCloseTo(0.3, 12);
    expect(h1.meanMovePct).toBeCloseTo(0.8 / 3, 12);
    expect(h1.medianMfePct).toBeCloseTo(0.8, 12);
    expect(h1.medianMaePct).toBeCloseTo(-0.2, 12);
    expect(h1.medianMetric).toBeCloseTo(0.6, 12);
    const m5 = r.total.horizons.find((h) => h.horizon === '5m')!;
    expect(m5).toMatchObject({
      count: 0,
      missing: 1,
      pending: 1,
      missingReason: 'no fresh data from bybit',
      hitRate: null,
    });
    expect(r.trackingSince).toBe(123);
    expect(r.directionNote).toMatch(/LONG up/);
    expect(r.groups).toEqual([]);
  });

  it('groups by exchange (pair venues too), asset and opening strength', () => {
    expect(
      buildPerformance(q({ groupBy: 'exchange' }), rows, null).groups.map((g) => [g.key, g.signals]),
    ).toEqual([
      ['bybit', 3],
      ['gate', 1],
    ]);
    expect(buildPerformance(q({ groupBy: 'threshold' }), rows, null).groups.map((g) => g.key)).toEqual([
      '1–1.5×',
      '2–3×',
    ]);
    const pair = [
      row({ exchange: null, venue: 'gate/bybit' }),
      row({ exchange: null, venue: 'mexc/bitget' }),
    ];
    expect(buildPerformance(q({ exchange: 'bybit' }), pair, null).total.signals).toBe(1);
    expect(buildPerformance(q({ asset: 'ETH' }), rows, null).total.signals).toBe(1);
  });

  it('summarises spread paper trades; anything beyond the standard note is preliminary', () => {
    const std = 'funding inferred from stored snapshots (live rate taken as the settled rate)';
    const paper = (netUsd: number | null, status = 'closed', notes = [std]) => ({
      status,
      netUsd,
      netPct: netUsd === null ? null : netUsd / 10,
      feesUsd: netUsd === null ? null : 1,
      fundingUsd: netUsd === null ? null : 0.1,
      notes,
    });
    const r = buildPerformance(
      q({ scanner: 'spread' }),
      [
        row({ paper: paper(3) }),
        row({ paper: paper(-1, 'closed', [std, 'exit at top of book: order book unavailable (x)']) }),
        row({ paper: paper(null, 'open', []) }),
        row({ paper: paper(null, 'failed', []) }),
        row({}),
      ],
      null,
    );
    expect(r.total.paper).toMatchObject({
      trades: 4,
      open: 1,
      closed: 2,
      failed: 1,
      winRate: 0.5,
      totalNetUsd: 2,
      totalFeesUsd: 2,
      preliminary: 1,
    });
    expect(r.total.paper!.totalFundingUsd).toBeCloseTo(0.2, 12);
    expect(r.total.paper!.meanNetPct).toBeCloseTo(0.1, 12);
    expect(r.total.paper!.medianNetPct).toBeCloseTo(0.1, 12);
  });
});
