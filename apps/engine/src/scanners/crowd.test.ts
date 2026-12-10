import { describe, expect, it } from 'vitest';
import { defaultSettings, type CrowdData, type CrowdSettings, type LongShortKind } from '@mip/core';
import type { LongShortPointRow } from '../long-short-book.js';
import { evaluateCrowd, formatCrowd, type CrowdDeps } from './crowd.js';
import { historyOf, makeView } from './test-view.js';

const s = defaultSettings('crowd') as CrowdSettings;
const H = 3_600_000;
const NOW = 1_800_000_000_000;

/** 120 hourly points around `base` (± 1 pp), the newest at `last`. */
function points(
  exchange: string,
  symbol: string,
  kind: LongShortKind,
  base: number,
  last: number,
  period = 5,
): LongShortPointRow[] {
  const out = Array.from({ length: 120 }, (_, i) => {
    const share = base + ((i % period) - Math.floor(period / 2)) * 0.005;
    return { exchange, symbol, kind, ts: NOW - (120 - i) * H, ratio: share / (1 - share), longShare: share };
  });
  out.push({ exchange, symbol, kind, ts: NOW - 60_000, ratio: last / (1 - last), longShare: last });
  return out;
}

function deps(series: LongShortPointRow[], oiBefore = 980): CrowdDeps {
  return {
    book: {
      loadedAt: NOW,
      series: (ex, sym, kind) =>
        series.filter((p) => p.exchange === ex && p.symbol === sym && p.kind === kind),
    },
    history: historyOf({
      'binance:BTCUSDT': [{ ts: NOW - H, openInterest: oiBefore }],
      'okx:BTC-USDT-SWAP': [{ ts: NOW - H, openInterest: oiBefore }],
    }),
  };
}

const view = (funding = 0.0002) =>
  makeView(
    [
      {
        exchange: 'binance',
        symbol: 'BTCUSDT',
        values: { fundingRate: funding, fundingIntervalHours: 8, openInterest: 1000, turnover24h: 9e9 },
      },
      {
        exchange: 'mexc',
        symbol: 'BTC_USDT',
        values: { fundingRate: funding, fundingIntervalHours: 8, openInterest: 1000, turnover24h: 9e9 },
      },
    ],
    NOW,
  );

describe('Crowd positioning (Bot 12)', () => {
  it('flags a crowded long side: accounts far more long than usual, funding positive, OI rising', () => {
    const r = evaluateCrowd(view(), s, deps(points('binance', 'BTCUSDT', 'accounts', 0.6, 0.72)), NOW);
    const c = r.candidates.find((x) => (x.data as CrowdData).kind === 'crowded')!;
    expect(c.direction).toBe('CROWDED_LONG');
    const d = c.data as CrowdData;
    expect(d.exchange).toBe('binance');
    const b = d.exchanges.find((e) => e.exchange === 'binance')!;
    expect(b.agrees).toBe(true);
    expect(b.accounts!.z!).toBeGreaterThan(s.zThreshold);
    expect(b.oiChangePct).toBeCloseTo(((1000 - 980) / 980) * 100, 9);
    // MEXC publishes no ratios: not listed.
    expect(d.exchanges.map((e) => e.exchange)).toEqual(['binance']);
    expect(formatCrowd(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 })).toContain(
      'Crowded longs',
    );
  });

  it('needs funding the same way and OI rising', () => {
    const pts = points('binance', 'BTCUSDT', 'accounts', 0.6, 0.72);
    expect(evaluateCrowd(view(-0.0002), s, deps(pts), NOW).candidates).toEqual([]);
    expect(evaluateCrowd(view(), s, deps(pts, 1000), NOW).candidates).toEqual([]);
  });

  it('flags top traders leaning against everyone', () => {
    const pts = [
      ...points('binance', 'BTCUSDT', 'accounts', 0.6, 0.6),
      ...points('binance', 'BTCUSDT', 'top_positions', 0.6, 0.75, 3),
    ];
    const r = evaluateCrowd(view(), s, deps(pts), NOW);
    const c = r.candidates.find((x) => (x.data as CrowdData).kind === 'divergence')!;
    expect(c.direction).toBe('TOP_LONG');
    expect((c.data as CrowdData).exchanges[0]!.divergence!.value).toBeCloseTo(0.15, 9);
  });

  it('ignores ratios older than the age limit and says nothing while history is short', () => {
    const old = points('binance', 'BTCUSDT', 'accounts', 0.6, 0.72).map((p) => ({ ...p, ts: p.ts - 2 * H }));
    expect(evaluateCrowd(view(), s, deps(old), NOW).candidates).toEqual([]);
    const short = points('binance', 'BTCUSDT', 'accounts', 0.6, 0.72).slice(-20);
    expect(evaluateCrowd(view(), s, deps(short), NOW).candidates).toEqual([]);
  });
});
