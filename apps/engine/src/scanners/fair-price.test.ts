import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  available,
  defaultSettings,
  MARKET_FIELDS,
  unavailable,
  type ExchangeId,
  type ExchangeMarketSnapshot,
  type FairPriceSettings,
  type Field,
  type InstrumentInfo,
  type MarketField,
  type QuoteRate,
  type UniverseInfo,
} from '@mip/core';
import type { Baseline } from '@mip/analytics';
import { buildView } from '../view.js';
import {
  assessRisk,
  evaluateFairPrice,
  fairPriceScanner,
  type FairPriceBaselines,
  type FairPriceData,
  type FairPriceDeps,
} from './fair-price.js';

const defaults = defaultSettings('fair-price') as FairPriceSettings;
const NOW = 1_800_000_000_000;

function fields(values: Partial<Record<MarketField, number>>): Record<MarketField, Field<number>> {
  return Object.fromEntries(
    MARKET_FIELDS.map((f) => [
      f,
      values[f] === undefined ? unavailable('not_received') : available(values[f]!, NOW),
    ]),
  ) as Record<MarketField, Field<number>>;
}

const liquid = {
  index: 100,
  bidSize: 100,
  askSize: 100,
  turnover24h: 50e6,
  fundingRate: 0.0001,
  fundingIntervalHours: 8,
  nextFundingTime: NOW + 3_600_000,
};

function view(
  rows: { symbol: string; f: Partial<Record<MarketField, number>> }[],
  exchange: 'bybit' | 'gate' = 'bybit',
) {
  const snap: ExchangeMarketSnapshot = {
    exchange,
    ts: NOW,
    rows: rows.map((r) => ({ symbol: r.symbol, fields: fields(r.f) })),
  };
  return buildView([snap], null, null, NOW);
}

describe('Fair Price scanner', () => {
  it('flags LONG when the market is below fair and the book still offers it', () => {
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, last: 99.2, mark: 100, bid: 99.1, ask: 99.3 } }]);
    const r = evaluateFairPrice(v, defaults);
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(c).toMatchObject({ key: 'bybit:XUSDT:LONG', direction: 'LONG', exchange: 'bybit' });
    expect(c.value).toBeCloseTo(-0.8, 12);
    expect((c.data as FairPriceData).executableEdgePct).toBeCloseTo(0.7, 9);
  });

  it('flags SHORT when the market is above fair', () => {
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, last: 101, mark: 100, bid: 100.9, ask: 101.1 } }]);
    expect(evaluateFairPrice(v, defaults).candidates[0]).toMatchObject({
      direction: 'SHORT',
      key: 'bybit:XUSDT:SHORT',
    });
  });

  it('ignores deviations below the threshold', () => {
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, last: 99.6, mark: 100, bid: 99.5, ask: 99.6 } }]);
    expect(evaluateFairPrice(v, { ...defaults, resolveRatio: 1 }).candidates).toHaveLength(0);
    expect(evaluateFairPrice(v, { ...defaults, minDeviationPct: 0.3 }).candidates).toHaveLength(1);
  });

  it('reports a deviation between resolveRatio and the threshold as hold-only (strength < 1)', () => {
    // −0.4 % with a 0.5 % threshold: strength 0.8 keeps an open signal alive but cannot open one.
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, last: 99.6, mark: 100, bid: 99.5, ask: 99.6 } }]);
    const [c] = evaluateFairPrice(v, defaults).candidates;
    expect(c!.strength).toBeCloseTo(0.8, 9);
    expect(evaluateFairPrice(v, { ...defaults, resolveRatio: 0.9 }).candidates).toHaveLength(0);
  });

  it('ignores a stale last trade when the book is back at fair (requireExecutable)', () => {
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, last: 98, mark: 100, bid: 99.99, ask: 100.01 } }]);
    expect(evaluateFairPrice(v, defaults).candidates).toHaveLength(0);
    expect(evaluateFairPrice(v, { ...defaults, requireExecutable: false }).candidates).toHaveLength(1);
  });

  it('never signals on missing or stale prices', () => {
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, mark: 100, bid: 98, ask: 98.1 } }]); // no last
    const r = evaluateFairPrice(v, defaults);
    expect(r.candidates).toHaveLength(0);
    expect(r.evaluated).toBe(1);
  });

  it('applies volume, liquidity and spread filters', () => {
    const base = { ...liquid, last: 99, mark: 100, bid: 98.9, ask: 99.0 };
    expect(
      evaluateFairPrice(view([{ symbol: 'A', f: { ...base, turnover24h: 10_000 } }]), defaults).candidates,
    ).toHaveLength(0);
    expect(
      evaluateFairPrice(view([{ symbol: 'B', f: { ...base, askSize: 1 } }]), defaults).candidates,
    ).toHaveLength(0);
    expect(
      evaluateFairPrice(view([{ symbol: 'C', f: { ...base, bid: 95 } }]), defaults).candidates,
    ).toHaveLength(0);
  });

  it('applies exchange and asset filters', () => {
    const v = view([{ symbol: 'XUSDT', f: { ...liquid, last: 99, mark: 100, bid: 98.9, ask: 99 } }]);
    expect(evaluateFairPrice(v, { ...defaults, exchanges: ['gate'] }).candidates).toHaveLength(0);
    expect(evaluateFairPrice(v, { ...defaults, excludeAssets: ['xusdt'] }).candidates).toHaveLength(0);
  });

  it('warns when fair price is far from index', () => {
    const v = view([
      { symbol: 'XUSDT', f: { ...liquid, index: 98, last: 99, mark: 100, bid: 98.9, ask: 99 } },
    ]);
    const d = evaluateFairPrice(v, defaults).candidates[0]!.data as FairPriceData;
    expect(d.fairVsIndexPct).toBeCloseTo((2 / 98) * 100, 9);
    expect(d.fairIndexWarning).toBe(true);
    expect(d.risk.reasons).toContain('fair price far from index');
  });

  it('assesses risk from the number of adverse conditions', () => {
    const calm = {
      deviationPct: -0.8,
      spreadPct: 0.05,
      topOfBookUsd: 50_000,
      fairVsIndexPct: 0.01,
      fairIndexWarnPct: 0.5,
      fundingRate: 0.0001,
      turnover24h: 1e8,
    };
    expect(assessRisk(calm).level).toBe('low');
    expect(assessRisk({ ...calm, spreadPct: 0.5, topOfBookUsd: 100 }).level).toBe('medium');
    expect(assessRisk({ ...calm, spreadPct: 0.5, topOfBookUsd: 100, deviationPct: -5 }).level).toBe('high');
  });

  it('formats an HTML message with the specified fields and escapes text', () => {
    const v = view([{ symbol: 'X<b>USDT', f: { ...liquid, last: 99, mark: 100, bid: 98.9, ask: 99 } }]);
    const c = evaluateFairPrice(v, defaults).candidates[0]!;
    const html = fairPriceScanner.format(c, {
      state: 'active',
      firstSeenAt: NOW,
      updatedAt: NOW,
      updates: 0,
    });
    expect(html).toContain('🟢 <b>LONG</b>');
    expect(html).toContain('X&lt;b&gt;USDT');
    expect(html).toContain('−1.00 %');
    for (const label of [
      'Fair vs index',
      'Executable now',
      'liquidity',
      'Funding',
      'Max leverage',
      'Risk',
      'not a trading recommendation',
    ])
      expect(html).toContain(label);
    const resolved = fairPriceScanner.format(c, {
      state: 'resolved',
      firstSeenAt: NOW,
      updatedAt: NOW + 120_000,
      updates: 1,
    });
    expect(resolved).toContain('✅ <b>Resolved</b>');
  });
});

describe('Fair Price scanner on a recorded market view (real data, 2026-11-17)', () => {
  const fx = JSON.parse(readFileSync(new URL('../fixtures/market-view.json', import.meta.url), 'utf8'));
  const now = Math.max(...fx.snapshots.map((s: { ts: number }) => s.ts)) + 500;
  const v = buildView(fx.snapshots, fx.instruments, fx.universe, now);
  const permissive: FairPriceSettings = {
    ...defaults,
    minDeviationPct: 0,
    requireExecutable: false,
    minTopOfBookUsd: 0,
    minTurnover24hUsd: 0,
    maxSpreadPct: 100,
  };

  it('computes the specified deviation for every instrument with fresh prices', () => {
    const r = evaluateFairPrice(v, permissive);
    expect(r.evaluated).toBe(v.rows.length);
    expect(r.candidates.length).toBeGreaterThan(100);
    for (const c of r.candidates) {
      const row = v.rows.find((x) => x.exchange === c.exchange && x.symbol === c.symbol)!;
      const last = (row.fields.last as { value: number }).value;
      const mark = (row.fields.mark as { value: number }).value;
      expect(c.value).toBeCloseTo(((last - mark) / mark) * 100, 9);
      expect(c.direction).toBe(c.value < 0 ? 'LONG' : 'SHORT');
    }
  });

  it('skips exchanges whose data was stale when recorded (MEXC stream was down)', () => {
    const r = evaluateFairPrice(v, permissive);
    expect(r.candidates.some((c) => c.exchange === 'mexc')).toBe(false);
    expect(v.rows.some((x) => x.exchange === 'mexc')).toBe(true);
  });

  it('with default thresholds only reports deviations that pass every filter', () => {
    const r = evaluateFairPrice(v, defaults);
    for (const c of r.candidates) {
      const d = c.data as FairPriceData;
      expect(Math.abs(d.deviationPct)).toBeGreaterThanOrEqual(defaults.minDeviationPct);
      expect(d.executableEdgePct!).toBeGreaterThanOrEqual(defaults.minExecutableEdgePct);
      expect(d.turnover24h!).toBeGreaterThanOrEqual(defaults.minTurnover24hUsd);
    }
  });
});

// --- Stage 7, Phase 2B ------------------------------------------------------------------------

interface Venue {
  exchange: ExchangeId;
  symbol?: string;
  bid: number;
  ask: number;
  last?: number;
  mark?: number;
  multiplier?: number;
  quote?: string;
  fundingRate?: number;
  depth?: number;
}

function multiView(venues: Venue[]) {
  const snapshots: ExchangeMarketSnapshot[] = venues.map((v) => {
    const mid = (v.bid + v.ask) / 2;
    return {
      exchange: v.exchange,
      ts: NOW,
      rows: [
        {
          symbol: v.symbol ?? 'XUSDT',
          fields: fields({
            ...liquid,
            index: v.mark ?? mid,
            fundingRate: v.fundingRate ?? 0.0001,
            bid: v.bid,
            ask: v.ask,
            bidSize: v.depth ?? 1000,
            askSize: v.depth ?? 1000,
            last: v.last ?? mid,
            mark: v.mark ?? mid,
          }),
        },
      ],
    };
  });
  const universe: UniverseInfo = {
    source: 'coingecko',
    builtAt: NOW,
    size: 1,
    problems: [],
    warnings: [],
    assets: [
      {
        id: 'x',
        symbol: 'X',
        name: 'X',
        rank: 1,
        marketCapRank: 1,
        marketCapUsd: 1,
        priceUsd: 1,
        instruments: venues.map((v) => ({ exchange: v.exchange, symbol: v.symbol ?? 'XUSDT' })),
      },
    ],
  } as UniverseInfo;
  const instruments = {
    ts: NOW,
    capabilities: {},
    instruments: Object.fromEntries(
      venues.map((v) => [
        v.exchange,
        [
          {
            exchange: v.exchange,
            symbol: v.symbol ?? 'XUSDT',
            multiplier: v.multiplier ?? 1,
            contractSize: 1,
            quote: v.quote ?? 'USDT',
            indexKind: 'index',
            url: null,
          } as unknown as InstrumentInfo,
        ],
      ]),
    ),
  };
  return buildView(snapshots, instruments as never, universe, NOW);
}

const RATE: QuoteRate = {
  rate: 1.001,
  bid: 1.0009,
  ask: 1.0011,
  ts: NOW - 30_000,
  source: 'Bybit spot USDCUSDT',
};
const deps = (over: Partial<FairPriceDeps> = {}): FairPriceDeps => ({
  baselines: null,
  quoteRate: () => RATE,
  ...over,
});
const absolute = { ...defaults, thresholdMode: 'absolute' as const };

describe('Fair Price, Phase 2B consensus', () => {
  const base: Venue[] = [
    { exchange: 'bybit', bid: 100, ask: 100.02 },
    { exchange: 'gate', bid: 100.01, ask: 100.03 },
  ];

  it('flags a venue whose ask is below the other venues even when it matches its own mark', () => {
    const v = multiView([...base, { exchange: 'mexc', bid: 99.5, ask: 99.6 }]);
    const r = evaluateFairPrice(v, absolute, deps(), NOW);
    expect(r.candidates.map((c) => c.key)).toEqual(['mexc:XUSDT:LONG']);
    const d = r.candidates[0]!.data as FairPriceData;
    expect(d.basis).toBe('consensus');
    expect(d.consensus!.venues).toBe(2);
    // Depth-weighted median of the two other mids: Gate's book is marginally deeper in USDT
    // (same sizes at higher prices), so its mid wins.
    expect(d.consensus!.price).toBeCloseTo(100.02, 9);
    expect(d.consensus!.edgePct).toBeCloseTo(((100.02 - 99.6) / 100.02) * 100, 9);
    expect(r.candidates[0]!.title).toContain('2-venue consensus');
  });

  it('needs minConsensusVenues other venues', () => {
    const v = multiView([base[0]!, { exchange: 'mexc', bid: 99.5, ask: 99.6 }]);
    expect(evaluateFairPrice(v, absolute, deps(), NOW).candidates).toHaveLength(0);
    // With one other venue each is the other's consensus: both sides of the gap are flagged,
    // which is why the default asks for two.
    const one = evaluateFairPrice(v, { ...absolute, minConsensusVenues: 1 }, deps(), NOW);
    expect(one.candidates.map((c) => c.key).sort()).toEqual(['bybit:XUSDT:SHORT', 'mexc:XUSDT:LONG']);
  });

  it('weights the consensus by best-level depth', () => {
    const v = multiView([
      { exchange: 'bybit', bid: 100, ask: 100.02, depth: 10_000 },
      { exchange: 'gate', bid: 101, ask: 101.02, depth: 10 },
      { exchange: 'bitget', bid: 100.4, ask: 100.42, depth: 10 },
      { exchange: 'mexc', bid: 99.5, ask: 99.6 },
    ]);
    const d = evaluateFairPrice(v, absolute, deps(), NOW).candidates.find((c) => c.exchange === 'mexc')!
      .data as FairPriceData;
    expect(d.consensus!.price).toBeCloseTo(100.01, 9);
  });

  it('divides by the contract multiplier before comparing', () => {
    const v = multiView([
      ...base,
      { exchange: 'mexc', symbol: '1000XUSDT', bid: 100_005, ask: 100_025, multiplier: 1000 },
    ]);
    expect(evaluateFairPrice(v, absolute, deps(), NOW).candidates).toHaveLength(0);
  });

  it('converts Hyperliquid USDC prices with the USDC/USDT rate, and leaves it out without one', () => {
    // 99.92 USDC × 1.001 = 100.02 USDT: in line once converted, 0.1 % cheap if not.
    const hl: Venue = { exchange: 'hyperliquid', symbol: 'X', bid: 99.9, ask: 99.92, quote: 'USDC' };
    const v = multiView([...base, hl]);
    const tight = { ...absolute, hyperliquid: { ...absolute.hyperliquid, minConsensusEdgePct: 0.05 } };
    expect(evaluateFairPrice(v, tight, deps(), NOW).candidates).toHaveLength(0);
    const noRate = evaluateFairPrice(v, tight, deps({ quoteRate: () => null }), NOW);
    expect(noRate.candidates).toHaveLength(0);
    expect(noRate.warnings.join(' ')).toContain('USDC/USDT rate unavailable');
    const stale = evaluateFairPrice(
      v,
      tight,
      deps({ quoteRate: () => ({ ...RATE, ts: NOW - 3_600_000 }) }),
      NOW,
    );
    expect(stale.warnings.join(' ')).toContain('USDC/USDT rate unavailable');
    // A real discount on Hyperliquid, converted: flagged with the conversion stated.
    const cheap = multiView([...base, { ...hl, bid: 99.4, ask: 99.42 }]);
    const c = evaluateFairPrice(cheap, absolute, deps(), NOW).candidates[0]!;
    expect(c.key).toBe('hyperliquid:X:LONG');
    expect((c.data as FairPriceData).consensus!.conversion).toContain('1 USDC = 1.00100 USDT');
  });

  it('uses Hyperliquid thresholds for Hyperliquid only', () => {
    const v = multiView([
      { exchange: 'bybit', bid: 98.9, ask: 99.1, last: 99, mark: 100 },
      { exchange: 'hyperliquid', symbol: 'X', bid: 98.9, ask: 99.1, last: 99, mark: 100, quote: 'USDC' },
    ]);
    const s = {
      ...absolute,
      minConsensusEdgePct: 0,
      hyperliquid: { ...absolute.hyperliquid, minDeviationPct: 3 },
    };
    const r = evaluateFairPrice(v, s, deps(), NOW);
    expect(r.candidates.map((c) => c.key)).toEqual(['bybit:XUSDT:LONG']);
  });
});

describe('Fair Price, Phase 2B premium z-score and funding alignment', () => {
  const stub = (b: Baseline | null): FairPriceBaselines => ({ premium: () => b, consensus: () => null });
  const deviating = [{ exchange: 'bybit' as const, bid: 99.1, ask: 99.3, last: 99.2, mark: 100 }];

  it('in both mode an unusual premium signals and a normal one does not', () => {
    const v = multiView(deviating);
    // Normal ask premium −0.01 %, typical ±0.0074 %: −0.7 % is far outside.
    const unusual = evaluateFairPrice(
      v,
      defaults,
      deps({ baselines: stub({ median: -0.01, mad: 0.005, n: 5000 }) }),
      NOW,
    );
    expect(unusual.candidates).toHaveLength(1);
    const d = unusual.candidates[0]!.data as FairPriceData;
    expect(d.thresholdBasis).toBe('both');
    expect(d.premium!.z!).toBeLessThan(-50);
    // This coin always trades about 0.8 % under its mark: −0.7 % is ordinary.
    const usual = evaluateFairPrice(
      v,
      defaults,
      deps({ baselines: stub({ median: -0.8, mad: 0.1, n: 5000 }) }),
      NOW,
    );
    expect(usual.candidates).toHaveLength(0);
  });

  it('falls back to the fixed threshold while warming up and says so', () => {
    const v = multiView(deviating);
    const r = evaluateFairPrice(v, defaults, deps({ baselines: stub({ median: 0, mad: 0.01, n: 10 }) }), NOW);
    const d = r.candidates[0]!.data as FairPriceData;
    expect(d.thresholdBasis).toBe('absolute_warming_up');
    expect(d.premium!.zNote).toBe('warming_up');
    const none = evaluateFairPrice(v, defaults, deps(), NOW);
    expect(none.warnings.join(' ')).toContain('baselines are still loading');
    const strict = { ...defaults, absoluteWhileWarmingUp: false };
    expect(evaluateFairPrice(v, strict, deps(), NOW).candidates).toHaveLength(0);
  });

  it('keeps a deviation that funding already pays for at normal importance', () => {
    const v = multiView([{ ...deviating[0]!, fundingRate: -0.0005 }]);
    const c = evaluateFairPrice(v, absolute, deps(), NOW).candidates[0]!;
    expect((c.data as FairPriceData).fundingAligned).toBe(true);
    expect(c.normalOnly).toContain('in line with funding');
    expect(c.title).toContain('in line with funding');
    // Positive funding does not explain a discount.
    const against = multiView([{ ...deviating[0]!, fundingRate: 0.0005 }]);
    expect(evaluateFairPrice(against, absolute, deps(), NOW).candidates[0]!.normalOnly).toBeNull();
    const off = evaluateFairPrice(v, { ...absolute, fundingAlignment: false }, deps(), NOW);
    expect(off.candidates[0]!.normalOnly).toBeNull();
  });

  it('the message shows consensus, z-score and funding alignment', () => {
    const v = multiView([
      { exchange: 'bybit', bid: 100, ask: 100.02 },
      { exchange: 'gate', bid: 100.01, ask: 100.03 },
      { exchange: 'mexc', bid: 99.5, ask: 99.6, fundingRate: -0.0005 },
    ]);
    const c = evaluateFairPrice(v, absolute, deps(), NOW).candidates[0]!;
    const text = fairPriceScanner.format(c, {
      state: 'active',
      firstSeenAt: NOW,
      updatedAt: NOW,
      updates: 0,
    });
    expect(text).toContain('Consensus of 2 other exchanges');
    expect(text).toContain('In line with funding');
    expect(text).toContain('z-score: baseline warming up');
  });
});
