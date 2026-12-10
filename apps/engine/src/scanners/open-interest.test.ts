import { describe, expect, it } from 'vitest';
import {
  available,
  defaultSettings,
  MARKET_FIELDS,
  unavailable,
  type ExchangeMarketSnapshot,
  type Field,
  type MarketField,
  type OpenInterestSettings,
} from '@mip/core';
import { SnapshotHistory, type HistoryRow } from '../history.js';
import { buildView } from '../view.js';
import {
  aggregateOf,
  cvdOf,
  enrichOpenInterest,
  evaluateOpenInterest,
  formatOpenInterest,
  volumeRatio,
  windowsFor,
  type OpenInterestData,
} from './open-interest.js';

const defaults = defaultSettings('open-interest') as OpenInterestSettings;
const MIN = 60_000;
const NOW = Math.floor(1_800_000_000_000 / MIN) * MIN + 10_000;

function fields(values: Partial<Record<MarketField, number>>): Record<MarketField, Field<number>> {
  return Object.fromEntries(
    MARKET_FIELDS.map((f) => [
      f,
      values[f] === undefined ? unavailable('not_received') : available(values[f]!, NOW),
    ]),
  ) as Record<MarketField, Field<number>>;
}

const live = {
  bid: 99.9,
  ask: 100,
  bidSize: 500,
  askSize: 500,
  turnover24h: 1e8,
  fundingRate: 0.0001,
  fundingIntervalHours: 8,
};

/** History with one point per minute for `minutes`, OI and mark given as functions of minutes ago. */
async function historyOf(
  minutes: number,
  oiAt: (ago: number) => number | null,
  markAt: (ago: number) => number = () => 100,
) {
  const rows: HistoryRow[] = [];
  for (let ago = minutes; ago >= 1; ago--) {
    rows.push({
      exchange: 'bybit',
      symbol: 'XUSDT',
      ts: Math.floor(NOW / MIN) * MIN - ago * MIN,
      mark: markAt(ago),
      last: null,
      openInterest: oiAt(ago),
      fundingRate: null,
      fundingInterval: null,
      nextFundingTime: null,
    });
  }
  const h = new SnapshotHistory(
    { since: async (after) => rows.filter((r) => r.ts > after) },
    4.5 * 3_600_000,
  );
  await h.refresh(NOW);
  return h;
}

function view(oi: number, mark = 100) {
  const snap: ExchangeMarketSnapshot = {
    exchange: 'bybit',
    ts: NOW,
    rows: [{ symbol: 'XUSDT', fields: fields({ ...live, openInterest: oi, mark }) }],
  };
  return buildView([snap], null, null, NOW);
}

describe('Open Interest windows', () => {
  it('computes change against the snapshot nearest t − window, with price change and scenario', async () => {
    const h = await historyOf(
      300,
      () => 100_000,
      (ago) => (ago >= 30 ? 98 : 100),
    );
    const w = windowsFor(h.series('bybit', 'XUSDT'), 110_000, 100, NOW, h.coverageMs(NOW));
    expect(w['30m']).toMatchObject({
      available: true,
      changeBase: 10_000,
      changeUsd: 1_000_000,
      previous: 100_000,
      scenario: 1,
    });
    expect((w['30m'] as { changePct: number }).changePct).toBeCloseTo(10, 9);
    expect((w['30m'] as { priceChangePct: number }).priceChangePct).toBeCloseTo((2 / 98) * 100, 9);
  });

  it('reports windows longer than the history as warming up, never guesses', async () => {
    const h = await historyOf(40, () => 100_000);
    const w = windowsFor(h.series('bybit', 'XUSDT'), 100_000, 100, NOW, h.coverageMs(NOW));
    expect(w['5m'].available).toBe(true);
    expect(w['30m'].available).toBe(true);
    expect(w['1h']).toEqual({ available: false, reason: 'warming_up' });
    expect(w['4h']).toEqual({ available: false, reason: 'warming_up' });
  });

  it('marks a gap in the history as missing rather than using a far-away point', async () => {
    const h = await historyOf(300, (ago) => (ago > 20 && ago < 40 ? null : 100_000));
    const w = windowsFor(h.series('bybit', 'XUSDT'), 100_000, 100, NOW, h.coverageMs(NOW));
    expect(w['30m']).toEqual({ available: false, reason: 'no_snapshot' });
  });
});

describe('Open Interest scanner', () => {
  it('signals OI growth above a window threshold, picking the strongest window', async () => {
    const h = await historyOf(300, (ago) => (ago <= 5 ? 109_000 : 100_000));
    // 5 m: +0.9 % (below 3 %); 30 m: +10 % (above 8 %); 1 h +10 % (below 12 %)
    const r = evaluateOpenInterest(view(110_000), defaults, { history: h }, NOW);
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(c).toMatchObject({ key: 'bybit:XUSDT:OI_UP', direction: 'OI_UP' });
    expect((c.data as OpenInterestData).primaryWindow).toBe('30m');
    expect(c.value).toBeCloseTo(10, 9);
  });

  it('signals OI decline, classifying price ↓ + OI ↓', async () => {
    const h = await historyOf(
      300,
      () => 100_000,
      () => 105,
    );
    const r = evaluateOpenInterest(view(90_000, 100), defaults, { history: h }, NOW);
    const c = r.candidates[0]!;
    expect(c.direction).toBe('OI_DOWN');
    const d = c.data as OpenInterestData;
    // −10 % in every window: strongest relative to its threshold is 5 m (3 %), ratio 3.3
    expect(d.primaryWindow).toBe('5m');
    expect((d.windows['5m'] as { scenario: number }).scenario).toBe(4);
  });

  it('respects growth/decline switches and the OI size filter', async () => {
    const h = await historyOf(300, () => 100_000);
    expect(
      evaluateOpenInterest(view(90_000), { ...defaults, signalOnDecline: false }, { history: h }, NOW)
        .candidates,
    ).toHaveLength(0);
    expect(evaluateOpenInterest(view(150_000, 1), defaults, { history: h }, NOW).candidates).toHaveLength(0); // OI worth $150k
  });

  it('warns while the history is shorter than 4 h', async () => {
    const h = await historyOf(40, () => 100_000);
    expect(evaluateOpenInterest(view(100_000), defaults, { history: h }, NOW).warnings[0]).toMatch(
      /shorter than 4h on Bybit \(40m\)/,
    );
  });

  it('formats every window, the scenario and the counterparty caveat', async () => {
    const h = await historyOf(
      300,
      (ago) => (ago <= 5 ? 109_000 : 100_000),
      () => 98,
    );
    const c = evaluateOpenInterest(view(110_000), defaults, { history: h }, NOW).candidates[0]!;
    const html = formatOpenInterest(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 });
    for (const s of [
      '📈 <b>OI rising</b>',
      '5m:',
      '30m:',
      '1h:',
      '4h:',
      'Scenario',
      'long and a short side',
      'Long/short ratio',
    ])
      expect(html).toContain(s);
  });
});

// --- Stage 7, Phase 2A: adaptive thresholds and context --------------------------------------

/** History for several symbols: OI 100k until `jumpAgo` minutes ago, then `after`. */
async function multiHistory(symbols: string[], after: number, jumpAgo = 5) {
  const rows: HistoryRow[] = [];
  for (const symbol of symbols)
    for (let ago = 300; ago >= 1; ago--)
      rows.push({
        exchange: 'bybit',
        symbol,
        ts: Math.floor(NOW / MIN) * MIN - ago * MIN,
        mark: 100,
        last: null,
        openInterest: ago <= jumpAgo ? after : 100_000,
        fundingRate: null,
        fundingInterval: null,
        nextFundingTime: null,
      });
  const h = new SnapshotHistory({ since: async (a) => rows.filter((r) => r.ts > a) }, 4.5 * 3_600_000);
  await h.refresh(NOW);
  return h;
}

function multiView(symbols: string[], oi: number) {
  const snap: ExchangeMarketSnapshot = {
    exchange: 'bybit',
    ts: NOW,
    rows: symbols.map((symbol) => ({ symbol, fields: fields({ ...live, openInterest: oi, mark: 100 }) })),
  };
  return buildView([snap], null, null, NOW);
}

/** Baselines: BTC's 30-minute OI changes are typically ±1 %, the small cap's ±8 %. */
const baselines = {
  oiChange: (_ex: string, symbol: string) =>
    symbol === 'BTCUSDT'
      ? { median: 0, mad: 1 / 1.4826, n: 2_000 }
      : { median: 0, mad: 8 / 1.4826, n: 2_000 },
};

describe('Open Interest adaptive thresholds (Phase 2.0)', () => {
  it('the same +10 % in 30 minutes signals on a calm coin but not on a volatile small cap', async () => {
    const symbols = ['BTCUSDT', 'SMALLUSDT'];
    const h = await multiHistory(symbols, 109_000);
    const r = evaluateOpenInterest(multiView(symbols, 110_000), defaults, { history: h, baselines }, NOW);
    expect(r.candidates.map((c) => c.symbol)).toEqual(['BTCUSDT']);
    const d = r.candidates[0]!.data as OpenInterestData;
    expect(d.thresholdBasis).toBe('both');
    const w = d.windows['30m'] as { z: number; typicalPct: number };
    expect(w.z).toBeCloseTo(10, 6);
    expect(w.typicalPct).toBeCloseTo(1, 6);
    // In absolute mode both signal: the fixed 8 % threshold cannot tell them apart.
    const abs = evaluateOpenInterest(
      multiView(symbols, 110_000),
      { ...defaults, thresholdMode: 'absolute' },
      { history: h, baselines },
      NOW,
    );
    expect(abs.candidates).toHaveLength(2);
  });

  it('both mode still needs the absolute floor', async () => {
    // A tiny MAD makes +1 % a huge z-score, but 1 % is far below every window's fixed floor.
    const tight = { oiChange: () => ({ median: 0, mad: 0.01, n: 2_000 }) };
    const h = await multiHistory(['BTCUSDT'], 100_000, 0);
    const r = evaluateOpenInterest(
      multiView(['BTCUSDT'], 101_000),
      defaults,
      { history: h, baselines: tight },
      NOW,
    );
    expect(r.candidates).toHaveLength(0);
    const z = evaluateOpenInterest(
      multiView(['BTCUSDT'], 101_000),
      { ...defaults, thresholdMode: 'zscore' },
      { history: h, baselines: tight },
      NOW,
    );
    expect(z.candidates).toHaveLength(1);
    expect((z.candidates[0]!.data as OpenInterestData).thresholdBasis).toBe('zscore');
  });

  it('warming up: both mode falls back to the absolute threshold (labelled), zscore mode stays silent', async () => {
    const h = await historyOf(300, (ago) => (ago <= 5 ? 109_000 : 100_000));
    const short = { oiChange: () => ({ median: 0, mad: 1, n: 100 }) }; // < 72 h × 12 samples
    const both = evaluateOpenInterest(view(110_000), defaults, { history: h, baselines: short }, NOW);
    const d = both.candidates[0]!.data as OpenInterestData;
    expect(d.thresholdBasis).toBe('absolute_warming_up');
    expect(d.windows['30m']).toMatchObject({ z: null, zNote: 'warming_up' });
    expect(
      evaluateOpenInterest(
        view(110_000),
        { ...defaults, absoluteWhileWarmingUp: false },
        { history: h, baselines: short },
        NOW,
      ).candidates,
    ).toHaveLength(0);
    expect(
      evaluateOpenInterest(
        view(110_000),
        { ...defaults, thresholdMode: 'zscore' },
        { history: h, baselines: short },
        NOW,
      ).candidates,
    ).toHaveLength(0);
    // No variation in history (MAD 0) is never an infinite z.
    const flat = { oiChange: () => ({ median: 0, mad: 0, n: 2_000 }) };
    const f = evaluateOpenInterest(view(110_000), defaults, { history: h, baselines: flat }, NOW);
    expect((f.candidates[0]!.data as OpenInterestData).windows['30m']).toMatchObject({
      z: null,
      zNote: 'no_variation',
    });
  });

  it('a decline is judged by a negative z-score', async () => {
    const h = await multiHistory(['BTCUSDT'], 100_000, 0);
    const r = evaluateOpenInterest(multiView(['BTCUSDT'], 90_000), defaults, { history: h, baselines }, NOW);
    expect(r.candidates[0]).toMatchObject({ direction: 'OI_DOWN' });
  });

  it('expresses the price move in units of the coin’s volatility', async () => {
    const h = await historyOf(
      300,
      (ago) => (ago <= 5 ? 109_000 : 100_000),
      (ago) => (ago >= 30 ? 98 : 100),
    );
    const vol = { sigma: () => ({ sigmaPct: 0.1 }) };
    const d = evaluateOpenInterest(view(110_000), defaults, { history: h, volatility: vol }, NOW)
      .candidates[0]!.data as OpenInterestData;
    // +2.04 % in 30 minutes with σ 0.1 %/min: 2.04 / (0.1 × √30) ≈ 3.7σ
    expect((d.windows['30m'] as { priceSigma: number }).priceSigma).toBeCloseTo(
      ((2 / 98) * 100) / (0.1 * Math.sqrt(30)),
      6,
    );
    expect(d.volatility1mPct).toBe(0.1);
  });

  it('adds the asset’s OI change on every exchange (percentages only)', () => {
    const w = (changePct: number) =>
      ({ '5m': { available: true, changePct }, '30m': { available: false, reason: 'warming_up' } }) as never;
    const a = aggregateOf(
      [
        { exchange: 'bybit', windows: w(4) },
        { exchange: 'gate', windows: w(-1) },
        { exchange: 'binance', windows: w(2) },
      ],
      '5m',
    );
    expect(a).toMatchObject({ exchanges: 3, medianPct: 2, rising: 2, falling: 1 });
    expect(a!.legs.map((l) => l.exchange)).toEqual(['bybit', 'binance', 'gate']);
    expect(aggregateOf([{ exchange: 'bybit', windows: w(4) }], '5m')).toBeNull();
  });
});

describe('Open Interest context (Phase 2A)', () => {
  const pts = (oiAt: (ago: number) => number) =>
    Array.from({ length: 120 }, (_, i) => {
      const ago = 120 - i;
      return {
        ts: Math.floor(NOW / MIN) * MIN - ago * MIN,
        mark: 100,
        last: null,
        openInterest: oiAt(ago),
        fundingRate: null,
        fundingInterval: null,
        nextFundingTime: null,
      };
    });

  it('ΔOI ÷ volume over the span the candles cover', async () => {
    const from = Math.floor((NOW - 30 * MIN) / MIN) * MIN;
    const source = {
      candleVolume: async () => ({ volume: 50_000, minutes: 25, lastOpenTime: from + 24 * MIN }),
    };
    // OI 100k at the start of the window, 110k at the end of the candle span (25 min later)
    const history = pts((ago) => (ago <= 6 ? 110_000 : 100_000));
    const r = await volumeRatio(source, history, 'bybit', 'XUSDT', '30m', NOW);
    expect(r).toMatchObject({ available: true, oiChangeBase: 10_000, volumeBase: 50_000, spanMinutes: 25 });
    expect((r as { ratio: number }).ratio).toBeCloseTo(0.2, 9);
  });

  it('volume ratio is unavailable rather than guessed', async () => {
    const history = pts(() => 100_000);
    const lagging = { candleVolume: async () => ({ volume: 1, minutes: 1, lastOpenTime: NOW - 10 * MIN }) };
    expect(await volumeRatio(lagging, history, 'bybit', 'XUSDT', '5m', NOW)).toMatchObject({
      available: false,
    });
    expect(await volumeRatio(lagging, history, 'bingx', 'XUSDT', '1h', NOW)).toMatchObject({
      available: false,
      reason: expect.stringMatching(/BingX/),
    });
    const none = { candleVolume: async () => ({ volume: null, minutes: 0, lastOpenTime: null }) };
    expect(await volumeRatio(none, history, 'bybit', 'XUSDT', '1h', NOW)).toMatchObject({ available: false });
    const gappy = {
      candleVolume: async () => ({ volume: 5, minutes: 20, lastOpenTime: NOW - 6 * MIN }),
    };
    expect(await volumeRatio(gappy, history, 'bybit', 'XUSDT', '1h', NOW)).toMatchObject({
      reason: 'candles missing in this window',
    });
  });

  it('CVD sums aggressive buys minus sells inside the window', () => {
    const t = (ago: number, side: 'buy' | 'sell', usdValue: number) => ({
      exchange: 'bybit' as const,
      symbol: 'XUSDT',
      ts: NOW - ago,
      price: 100,
      size: usdValue / 100,
      side,
    });
    const cvd = cvdOf(
      [t(40 * MIN, 'buy', 9_000), t(10 * MIN, 'buy', 3_000), t(MIN, 'sell', 1_000)],
      30 * MIN,
      '30m',
      NOW,
      500,
    );
    expect(cvd).toEqual({
      available: true,
      window: '30m',
      buyUsd: 3_000,
      sellUsd: 1_000,
      netUsd: 2_000,
      trades: 2,
      minTradeUsd: 500,
    });
    expect(cvdOf([], 30 * MIN, '30m', NOW, 500)).toMatchObject({ available: false });
  });

  it('enriches candidates and formats the context lines', async () => {
    const h = await historyOf(300, (ago) => (ago <= 5 ? 109_000 : 100_000));
    const r = evaluateOpenInterest(view(110_000), defaults, { history: h }, NOW);
    await enrichOpenInterest(
      r.candidates,
      {
        candleVolume: async () => ({ volume: null, minutes: 0, lastOpenTime: null }),
        liquidations: async () => ({
          feed: 'sampled',
          longUsd: 12_000,
          shortUsd: 3_000,
          count: 4,
          coveredMinutes: 15,
        }),
        trades: () => [],
        tradeWindowMs: () => 30 * MIN,
        minTradeUsd: () => 500,
      },
      h,
      NOW,
    );
    const d = r.candidates[0]!.data as OpenInterestData;
    expect(d.liquidations).toMatchObject({
      available: true,
      longUsd: 12_000,
      coveragePct: 50,
      feed: 'sampled',
    });
    const html = formatOpenInterest(r.candidates[0]!, {
      state: 'active',
      firstSeenAt: NOW,
      updatedAt: NOW,
      updates: 0,
    });
    for (const s of [
      'ΔOI ÷ volume: no stored candles',
      'CVD: no trades',
      'Liquidations 30m: longs $12K',
      'undercounts',
      'Signal on: fixed threshold (z-score still warming up)',
    ])
      expect(html).toContain(s);
  });

  it('a 4 h window uses the trade buffer’s reach for CVD, labelled', async () => {
    const c = {
      data: { exchange: 'bybit', symbol: 'XUSDT', primaryWindow: '4h' } as unknown as OpenInterestData,
    } as never;
    await enrichOpenInterest(
      [c],
      {
        candleVolume: async () => ({ volume: null, minutes: 0, lastOpenTime: null }),
        liquidations: async () => ({ feed: 'none' }),
        trades: () => [
          { exchange: 'bybit', symbol: 'XUSDT', ts: NOW - MIN, price: 1, size: 600, side: 'buy' },
        ],
        tradeWindowMs: () => 30 * MIN,
        minTradeUsd: () => 500,
      },
      { series: () => [] },
      NOW,
    );
    const d = (c as { data: OpenInterestData }).data;
    expect(d.cvd).toMatchObject({ available: true, window: 'last 30m' });
    expect(d.liquidations).toMatchObject({
      available: false,
      reason: 'no public liquidation feed on this exchange',
    });
  });
});
