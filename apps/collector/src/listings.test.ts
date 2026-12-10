import { describe, expect, it } from 'vitest';
import { createLogger, type ExchangeId, type InstrumentInfo, type UniverseInfo } from '@mip/core';
import { diffListings, ListingTracker, type ListingChanges, type ListingStore } from './listings.js';
import { addListings, quoteKey, type Quote } from './universe/select.js';

const logger = createLogger({ service: 'test', level: 'silent' });

function inst(exchange: ExchangeId, symbol: string, asset: string, multiplier = 1): InstrumentInfo {
  return {
    exchange,
    symbol,
    base: asset,
    asset,
    multiplier,
    quote: 'USDT',
    contractSize: 1,
    tickSize: null,
    maxLeverage: { available: false, reason: 'not_provided' },
    indexKind: 'index',
    launchTime: null,
    url: '',
  };
}

const list = (...codes: string[]) => codes.map((c) => inst('bybit', `${c}USDT`, c));

describe('diffListings', () => {
  it('seeds when nothing is known', () => {
    const d = diffListings([], list('BTC', 'ETH'));
    expect(d.seed).toBe(true);
    expect(d.added).toHaveLength(2);
  });

  it('finds new, relisted and removed symbols', () => {
    const d = diffListings(
      [
        { symbol: 'BTCUSDT', delistedAt: null },
        { symbol: 'ETHUSDT', delistedAt: null },
        { symbol: 'OLDUSDT', delistedAt: 5 },
      ],
      list('BTC', 'NEW', 'OLD'),
    );
    expect(d.seed).toBe(false);
    expect(d.added.map((i) => i.symbol)).toEqual(['NEWUSDT']);
    expect(d.relisted.map((i) => i.symbol)).toEqual(['OLDUSDT']);
    expect(d.removed).toEqual(['ETHUSDT']);
    expect(d.suspicious).toBe(false);
  });

  it('flags a list with many symbols missing at once (truncated response)', () => {
    const known = Array.from({ length: 100 }, (_, i) => ({ symbol: `C${i}USDT`, delistedAt: null }));
    const d = diffListings(known, list(...Array.from({ length: 80 }, (_, i) => `C${i}`)));
    expect(d.removed).toHaveLength(20);
    expect(d.suspicious).toBe(true);
  });
});

class MemoryStore implements ListingStore {
  rows = new Map<string, { symbol: string; delistedAt: number | null; seeded: boolean; tracked: boolean }>();
  applied: ListingChanges[] = [];
  async load(exchange: ExchangeId) {
    return [...this.rows.entries()]
      .filter(([k]) => k.startsWith(`${exchange}:`))
      .map(([, r]) => ({ symbol: r.symbol, delistedAt: r.delistedAt }));
  }
  async apply(c: ListingChanges) {
    this.applied.push(c);
    for (const { instrument, seeded } of c.insert)
      this.rows.set(`${c.exchange}:${instrument.symbol}`, {
        symbol: instrument.symbol,
        delistedAt: null,
        seeded,
        tracked: false,
      });
    for (const i of c.relist)
      this.rows.set(`${c.exchange}:${i.symbol}`, {
        symbol: i.symbol,
        delistedAt: null,
        seeded: false,
        tracked: false,
      });
    for (const x of c.delist)
      this.rows.set(`${c.exchange}:${x.symbol}`, {
        symbol: x.symbol,
        delistedAt: c.now,
        seeded: false,
        tracked: x.tracked,
      });
  }
  async recent() {
    return [];
  }
  async purge() {
    return 0;
  }
}

describe('ListingTracker', () => {
  it('stores the first list without announcing, then reports new listings and delistings', async () => {
    const store = new MemoryStore();
    const listed: string[][] = [];
    let now = 1_000;
    const t = new ListingTracker({
      store,
      logger,
      isTracked: (_ex, s) => s === 'ETHUSDT',
      onListed: (_ex, l) => listed.push(l.map((i) => i.symbol)),
      now: () => now,
    });
    await t.update('bybit', list('BTC', 'ETH'));
    expect([...store.rows.values()].every((r) => r.seeded)).toBe(true);
    expect(listed).toEqual([]);
    now = 2_000;
    await t.update('bybit', list('BTC', 'NEW'));
    expect(listed).toEqual([['NEWUSDT']]);
    expect(store.rows.get('bybit:NEWUSDT')).toMatchObject({ seeded: false, delistedAt: null });
    expect(store.rows.get('bybit:ETHUSDT')).toMatchObject({ delistedAt: 2_000, tracked: true });
    // The same list again changes nothing.
    await t.update('bybit', list('BTC', 'NEW'));
    expect(listed).toHaveLength(1);
    expect(store.applied.at(-1)!.delist).toEqual([]);
  });

  it('keeps going after a store failure', async () => {
    const store = new MemoryStore();
    let fail = true;
    const orig = store.load.bind(store);
    store.load = async (ex) => {
      if (fail) throw new Error('db down');
      return orig(ex);
    };
    const t = new ListingTracker({ store, logger, isTracked: () => false, onListed: () => undefined });
    await t.update('gate', list('BTC'));
    fail = false;
    await t.update('gate', list('BTC'));
    expect(store.rows.size).toBe(1);
  });
});

describe('addListings (new listings join the universe)', () => {
  const universe: UniverseInfo = {
    source: 'coingecko',
    builtAt: 0,
    size: 1,
    problems: [],
    warnings: [],
    assets: [
      {
        id: 'bitcoin',
        symbol: 'BTC',
        name: 'Bitcoin',
        rank: 1,
        marketCapRank: 1,
        marketCapUsd: 1,
        priceUsd: 65_000,
        instruments: [{ exchange: 'bybit', symbol: 'BTCUSDT' }],
        tier: '1',
      },
    ],
  };
  const quotes = new Map<string, Quote>([
    [quoteKey('okx', 'BTC-USDT-SWAP'), { price: 65_100, turnover: 0 }],
    [quoteKey('gate', 'BTC_USDT'), { price: 900, turnover: 0 }], // a different "BTC"
    [quoteKey('bybit', 'NEWUSDT'), { price: 0.5, turnover: 0 }],
    [quoteKey('mexc', 'NEW_USDT'), { price: 0.51, turnover: 1e6 }],
    [quoteKey('bingx', 'NEW-USDT'), { price: 5, turnover: 1e6 }], // a different "NEW"
  ]);
  const all = [
    inst('okx', 'BTC-USDT-SWAP', 'BTC'),
    inst('gate', 'BTC_USDT', 'BTC'),
    inst('bybit', 'NEWUSDT', 'NEW'),
    inst('mexc', 'NEW_USDT', 'NEW'),
    inst('bingx', 'NEW-USDT', 'NEW'),
  ];

  it('adds a listing of a known coin only when its price agrees', () => {
    const r = addListings(universe, [all[0]!, all[1]!], quotes, 0.15, undefined, all);
    expect(r.added).toEqual([{ exchange: 'okx', symbol: 'BTC-USDT-SWAP' }]);
    expect(r.universe.assets[0]!.instruments.map((i) => i.exchange)).toEqual(['bybit', 'okx']);
    expect(r.universe.problems[0]).toMatchObject({ exchange: 'gate', assetId: 'bitcoin' });
  });

  it('a coin new to the universe joins tier 2 with its agreeing venues', () => {
    const r = addListings(universe, [all[2]!], quotes, 0.15, undefined, all);
    const a = r.universe.assets.find((x) => x.symbol === 'NEW')!;
    expect(a.tier).toBe('2');
    expect(a.instruments).toEqual([
      { exchange: 'bybit', symbol: 'NEWUSDT' },
      { exchange: 'mexc', symbol: 'NEW_USDT' },
    ]);
    expect(r.universe.problems.some((p) => p.exchange === 'bingx')).toBe(true);
    expect(r.added).toHaveLength(2);
  });

  it('never adds a listing without a price', () => {
    const r = addListings(universe, [inst('bitget', 'XUSDT', 'X')], quotes, 0.15);
    expect(r.added).toEqual([]);
    expect(r.universe.problems[0]!.reason).toContain('without a price');
  });
});
