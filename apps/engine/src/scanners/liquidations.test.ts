import { describe, expect, it } from 'vitest';
import { liqScale } from '@mip/analytics';
import { defaultSettings, type LiquidationsData, type LiquidationsSettings } from '@mip/core';
import { LIQUIDATION_FEEDS } from '@mip/connectors';
import type { AssetLiqEvent } from '../liquidation-book.js';
import { evaluateLiquidations, formatLiquidations, type LiquidationsDeps } from './liquidations.js';
import { historyOf, makeView } from './test-view.js';

const s = defaultSettings('liquidations') as LiquidationsSettings;
const MIN = 60_000;
const NOW = 1_800_000_000_000 - (1_800_000_000_000 % MIN) + 30_000;

const legs = (last: number, oi: number) =>
  makeView(
    [
      {
        exchange: 'bybit',
        symbol: 'BTCUSDT',
        values: { last, openInterest: oi, turnover24h: 5e9, fundingRate: 0.0001, fundingIntervalHours: 8 },
      },
      {
        exchange: 'binance',
        symbol: 'BTCUSDT',
        values: { last, openInterest: oi, turnover24h: 9e9, fundingRate: 0.0001, fundingIntervalHours: 8 },
      },
      { exchange: 'hyperliquid', symbol: 'BTC', values: { last, openInterest: oi, turnover24h: 1e9 } },
    ],
    NOW,
  );

/** 5 minutes ago the price was 1 % higher and OI 2 % higher. */
const history = (minutesAgo = 5, last = 101, oi = 1020) =>
  historyOf(
    Object.fromEntries(
      ['bybit:BTCUSDT', 'binance:BTCUSDT', 'hyperliquid:BTC'].map((k) => [
        k,
        [{ ts: NOW - minutesAgo * MIN, last, openInterest: oi }],
      ]),
    ),
  );

function book(events: AssetLiqEvent[], baselineUsd = 20_000): LiquidationsDeps['book'] {
  // A history in which 5-minute long totals vary around $20k (log scale ± ~0.3).
  const xs = Array.from({ length: 2000 }, (_, i) => liqScale(baselineUsd * (1 + ((i % 7) - 3) / 6)));
  const sorted = [...xs].sort((a, b) => a - b);
  const median = sorted[1000]!;
  const mad = [...xs].map((x) => Math.abs(x - median)).sort((a, b) => a - b)[1000]!;
  return {
    loaded: true,
    baselineAt: NOW,
    events: (asset, from, to) => events.filter((e) => e.asset === asset && e.ts >= from && e.ts < to),
    coveredMinutes: (_ex, from, to) => Math.floor(to / MIN) - Math.ceil(from / MIN),
    baseline: () => ({ median, mad, n: xs.length }),
  };
}

const ev = (ts: number, exchange: string, side: 'long' | 'short', notional: number): AssetLiqEvent => ({
  ts,
  exchange,
  side,
  notional,
  asset: 'BTC',
  symbol: exchange === 'hyperliquid' ? 'BTC' : 'BTCUSDT',
});

const cascadeEvents = [
  ev(NOW - 4 * MIN, 'bybit', 'long', 900_000),
  ev(NOW - 3 * MIN, 'binance', 'long', 700_000),
  ev(NOW - MIN, 'bybit', 'short', 10_000),
];

describe('Liquidation cascades (Bot 6)', () => {
  it('signals a cascade: one side far above its usual size, OI falling, price moving that way', () => {
    const deps: LiquidationsDeps = {
      book: book(cascadeEvents),
      history: history(),
      flow: null,
      feeds: LIQUIDATION_FEEDS,
    };
    const r = evaluateLiquidations(legs(100, 1000), s, deps, new Map(), NOW);
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    const d = c.data as LiquidationsData;
    expect(c.direction).toBe('DOWN');
    expect(d).toMatchObject({ kind: 'cascade', side: 'long', sideUsd: 1_600_000, thresholdBasis: 'both' });
    expect(d.priceChangePct).toBeCloseTo(((100 - 101) / 101) * 100, 9);
    expect(d.oiChangePct).toBeLessThan(0);
    expect(d.score.z!).toBeGreaterThan(s.zThreshold);
    // Reference instrument: the exchange with the most long liquidations.
    expect(d.exchange).toBe('bybit');
    expect(d.byExchange.find((e) => e.exchange === 'binance')!.coverage).toBe('sampled');
    expect(d.missing).toContainEqual({ exchange: 'hyperliquid', reason: 'publishes no liquidations' });
    const html = formatLiquidations(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 });
    expect(html).toContain('lower bound');
    expect(html).toContain('not a trading recommendation');
  });

  it('stays quiet when OI rose, the price did not move, or the total is below the floor', () => {
    const deps = (h = history()): LiquidationsDeps => ({
      book: book(cascadeEvents),
      history: h,
      flow: null,
      feeds: LIQUIDATION_FEEDS,
    });
    expect(evaluateLiquidations(legs(100, 1050), s, deps(), new Map(), NOW).candidates).toEqual([]);
    expect(evaluateLiquidations(legs(101, 1000), s, deps(), new Map(), NOW).candidates).toEqual([]);
    const small = { ...s, minLiquidationUsd: 5_000_000 };
    expect(evaluateLiquidations(legs(100, 1000), small, deps(), new Map(), NOW).candidates).toEqual([]);
  });

  it('a total that is normal for the coin does not signal in both mode, but does on the fixed threshold alone', () => {
    const deps: LiquidationsDeps = {
      book: book(cascadeEvents, 1_500_000),
      history: history(),
      flow: null,
      feeds: LIQUIDATION_FEEDS,
    };
    expect(evaluateLiquidations(legs(100, 1000), s, deps, new Map(), NOW).candidates).toEqual([]);
    const abs = evaluateLiquidations(
      legs(100, 1000),
      { ...s, thresholdMode: 'absolute' },
      deps,
      new Map(),
      NOW,
    );
    expect(abs.candidates).toHaveLength(1);
  });

  it('says so when the z-score is warming up and uses the fixed threshold', () => {
    const b = { ...book(cascadeEvents), baseline: () => null };
    const r = evaluateLiquidations(
      legs(100, 1000),
      s,
      { book: b, history: history(), flow: null, feeds: LIQUIDATION_FEEDS },
      new Map(),
      NOW,
    );
    expect((r.candidates[0]!.data as LiquidationsData).thresholdBasis).toBe('absolute_warming_up');
  });

  it('signals exhaustion once liquidations fade and the price steadies after a cascade', () => {
    const memory = new Map();
    const deps: LiquidationsDeps = {
      book: book(cascadeEvents),
      history: history(),
      flow: null,
      feeds: LIQUIDATION_FEEDS,
    };
    evaluateLiquidations(legs(100, 1000), s, deps, memory, NOW);
    expect(memory.size).toBe(1);
    // Eight minutes later: no new liquidations; the price barely moved over the last 2 minutes.
    const later = NOW + 8 * MIN;
    const h = historyOf(
      Object.fromEntries(
        ['bybit:BTCUSDT', 'binance:BTCUSDT', 'hyperliquid:BTC'].map((k) => [
          k,
          [
            { ts: later - 5 * MIN, last: 99.8, openInterest: 990 },
            { ts: later - 2 * MIN, last: 99.9, openInterest: 990 },
          ],
        ]),
      ),
    );
    const v = makeView(
      [
        {
          exchange: 'bybit',
          symbol: 'BTCUSDT',
          values: { last: 99.95, openInterest: 990, turnover24h: 5e9 },
        },
        {
          exchange: 'binance',
          symbol: 'BTCUSDT',
          values: { last: 99.95, openInterest: 990, turnover24h: 9e9 },
        },
      ],
      later,
    );
    const r = evaluateLiquidations(v, s, { ...deps, history: h }, memory, later);
    const c = r.candidates.find((x) => (x.data as LiquidationsData).kind === 'exhausting')!;
    expect(c.direction).toBe('UP');
    expect((c.data as LiquidationsData).peakPerMinuteUsd).toBe(900_000);
  });
});
