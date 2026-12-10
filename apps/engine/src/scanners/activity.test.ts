import { describe, expect, it } from 'vitest';
import type { FlowMinute } from '@mip/analytics';
import { defaultSettings, type ActivityData, type ActivitySettings } from '@mip/core';
import { BUCKET_MS } from '../baselines.js';
import { evaluateActivity, formatActivity, type ActivityDeps } from './activity.js';
import { historyOf, makeView } from './test-view.js';

const s = defaultSettings('activity') as ActivitySettings;
const MIN = 60_000;
const NOW = 1_800_000_000_000 - (1_800_000_000_000 % BUCKET_MS) + 7 * MIN + 20_000;
const END = Math.floor(NOW / MIN) * MIN;
const DAYS = s.baselineDays + 1;
const LEN = DAYS * 288;

/** 5-minute buckets: volume ~100, trades ~50, high/low 1 % apart; `days` of history (NaN before). */
function series(field: string, days = DAYS): Float64Array {
  const out = new Float64Array(LEN).fill(Number.NaN);
  for (let i = LEN - days * 288; i < LEN; i++) {
    const wiggle = 1 + 0.1 * ((i % 5) - 2);
    out[i] =
      field === 'flowVolume'
        ? 100 * wiggle
        : field === 'flowTrades'
          ? 50 * wiggle
          : field === 'flowHigh'
            ? 101
            : 100;
  }
  return out;
}

const book = (days = DAYS) => ({
  loadedTo: Math.floor(NOW / BUCKET_MS) * BUCKET_MS,
  series: (f: string) => series(f, days),
});

/** Minutes of the last window; `spikeFrom` = the first minute (0–4) with heavy volume. */
function minutes(spikeFrom: number | null): FlowMinute[] {
  return Array.from({ length: 5 }, (_, i) => {
    const hot = spikeFrom !== null && i >= spikeFrom;
    return {
      openTime: END - (5 - i) * MIN,
      volume: hot ? 600 : 20,
      buyVolume: hot ? 500 : 10,
      trades: hot ? 60 : 10,
      high: hot ? 103 : 100.5,
      low: 100,
    };
  });
}

const view = () =>
  makeView(
    [
      { exchange: 'bybit', symbol: 'BTCUSDT', values: { last: 101, turnover24h: 5e9, openInterest: 1000 } },
      { exchange: 'binance', symbol: 'BTCUSDT', values: { last: 101, turnover24h: 9e9, openInterest: 1000 } },
      { exchange: 'gate', symbol: 'BTC_USDT', values: { last: 101, turnover24h: 1e9, openInterest: 1000 } },
    ],
    NOW,
  );

function deps(flows: Record<string, FlowMinute[]>, days = DAYS): ActivityDeps {
  return {
    flow: { loaded: true, minutes: (ex) => flows[ex] ?? [] },
    flowBaselines: book(days),
    oiBaselines: null,
    history: historyOf(
      Object.fromEntries(
        ['bybit:BTCUSDT', 'binance:BTCUSDT', 'gate:BTC_USDT'].map((k) => [
          k,
          [{ ts: NOW - 5 * MIN, last: 100 }],
        ]),
      ),
    ),
  };
}

describe('Activity anomalies (Bot 8)', () => {
  it('signals when two exchanges are far above the same time of day, and names who moved first', () => {
    const r = evaluateActivity(
      view(),
      { ...s, windows: ['5m'] },
      deps({ bybit: minutes(1), binance: minutes(3), gate: minutes(null) }),
      NOW,
    );
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    const d = c.data as ActivityData;
    expect(d.anomalousCount).toBe(2);
    expect(d.firstMover).toEqual({ exchange: 'bybit', at: END - 4 * MIN });
    expect(d.exchange).toBe('bybit');
    const bybit = d.exchanges.find((e) => e.exchange === 'bybit')!;
    expect(bybit.metrics.volume.anomalous).toBe(true);
    expect(bybit.metrics.volume.timesNormal!).toBeGreaterThan(10);
    expect(bybit.metrics.openInterest.note).toBeTruthy(); // no OI baseline in this test
    expect(c.direction).toBe('UP');
    expect(d.cvdUsd!).toBeGreaterThan(0);
    expect(formatActivity(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 })).toContain(
      'Moved first',
    );
  });

  it('needs the anomaly on two exchanges at once', () => {
    const r = evaluateActivity(
      view(),
      s,
      deps({ bybit: minutes(0), binance: minutes(null), gate: minutes(null) }),
      NOW,
    );
    expect(r.candidates).toEqual([]);
  });

  it('judges nothing while the same-time-of-day history is too short', () => {
    const r = evaluateActivity(view(), s, deps({ bybit: minutes(0), binance: minutes(0) }, 2), NOW);
    expect(r.candidates).toEqual([]);
    expect(r.warnings.join(' ')).toContain('warming up');
  });

  it('an OI change alone does not count unless requireFlowMetric is off (Phase 4)', () => {
    const v = makeView(
      [
        { exchange: 'bybit', symbol: 'BTCUSDT', values: { last: 101, turnover24h: 5e9, openInterest: 1100 } },
        {
          exchange: 'binance',
          symbol: 'BTCUSDT',
          values: { last: 101, turnover24h: 9e9, openInterest: 1100 },
        },
      ],
      NOW,
    );
    const oi = new Float64Array(LEN).map((_, i) => 1000 * (1 + 0.001 * ((i % 5) - 2)));
    const d: ActivityDeps = {
      ...deps({ bybit: minutes(null), binance: minutes(null) }),
      oiBaselines: { loadedTo: book().loadedTo, series: () => oi },
      history: historyOf({
        'bybit:BTCUSDT': [{ ts: NOW - 5 * MIN, last: 101, openInterest: 1000 }],
        'binance:BTCUSDT': [{ ts: NOW - 5 * MIN, last: 101, openInterest: 1000 }],
      }),
    };
    const base = { ...s, windows: ['5m' as const], minWindowVolumeUsd: 0 };
    expect(evaluateActivity(v, base, d, NOW).candidates).toEqual([]);
    const off = evaluateActivity(v, { ...base, requireFlowMetric: false }, d, NOW);
    expect(off.candidates).toHaveLength(1);
    const ex = (off.candidates[0]!.data as ActivityData).exchanges[0]!;
    expect(ex.metrics.openInterest.anomalous).toBe(true);
    expect(ex.metrics.volume.anomalous).toBe(false);
  });

  it('a window with an unrecorded minute is not judged on flow metrics', () => {
    const gap = minutes(0).slice(1);
    const r = evaluateActivity(view(), { ...s, windows: ['5m'] }, deps({ bybit: gap, binance: gap }), NOW);
    expect(r.candidates).toEqual([]);
  });
});
