import { describe, expect, it } from 'vitest';
import { available, unavailable, type ConnectorHealth, type UniverseInfo } from '@mip/core';
import type { StoredInstruments } from '@mip/bus';
import {
  buildLiquidationHistory,
  buildLiquidationLevels,
  buildLiquidationOverview,
  expectedMinutes,
  FEED_EXCHANGES,
  historyStart,
  type LiquidationAggregate,
  type SnapshotRow,
} from './liquidations.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000 - (1_800_000_000_000 % HOUR) + 30 * MIN; // mid-hour

const agg = (asset: string, exchange: string, side: string, n24: number, n1 = 0): LiquidationAggregate => ({
  asset,
  exchange,
  side,
  notional: { '1h': n1, '4h': n1, '12h': n24, '24h': n24 },
  count: { '1h': n1 ? 1 : 0, '4h': n1 ? 1 : 0, '12h': 1, '24h': 1 },
});

const health = (exchange: ConnectorHealth['exchange'], state: ConnectorHealth['state']): ConnectorHealth => ({
  exchange,
  state,
  detail: null,
  connections: [],
  rest: null,
  updatedAt: 0,
});

describe('buildLiquidationOverview', () => {
  it('rolls aggregates up into totals, exchanges and coins, largest coin first', () => {
    const res = buildLiquidationOverview({
      aggregates: [
        agg('BTC', 'bybit', 'long', 100, 40),
        agg('BTC', 'binance', 'short', 50),
        agg('ETH', 'gate', 'long', 500),
      ],
      coveredMinutes: new Map([['bybit', { '1h': 59, '4h': 239, '12h': 719, '24h': 700 }]]),
      health: [health('bybit', 'ok'), health('gate', 'degraded')],
      largest: null,
      recent: [],
      dataSince: NOW - 48 * HOUR,
      now: NOW,
    });
    expect(res.totals['24h']).toEqual({ long: 600, short: 50, count: 3 });
    expect(res.totals['1h']).toEqual({ long: 40, short: 0, count: 1 });
    expect(res.coins.map((c) => c.asset)).toEqual(['ETH', 'BTC']);
    expect(res.coins[1]!.exchanges).toEqual(['bybit', 'binance']);
    const bybit = res.exchanges.find((e) => e.exchange === 'bybit')!;
    expect(bybit.windows['24h'].long).toBe(100);
    expect(bybit.connected).toBe(true);
    expect(bybit.coverage!['1h']).toBeCloseTo(59 / expectedMinutes(NOW - HOUR, NOW), 6);
    expect(res.exchanges.find((e) => e.exchange === 'gate')!.connected).toBe(false);
    // No feed: no coverage and no connection state; named in the notes.
    const mexc = res.exchanges.find((e) => e.exchange === 'mexc')!;
    expect(mexc.coverage).toBeNull();
    expect(mexc.connected).toBeNull();
    expect(res.notes.join(' ')).toMatch(/MEXC, Hyperliquid, BingX publish no liquidations/);
    expect(res.notes.join(' ')).toMatch(/Gate/);
  });

  it('says when nothing is stored yet or the collector is silent', () => {
    const res = buildLiquidationOverview({
      aggregates: [],
      coveredMinutes: new Map(),
      health: null,
      largest: null,
      recent: [],
      dataSince: null,
      now: NOW,
    });
    expect(res.notes[0]).toMatch(/No liquidations are stored yet/);
    expect(res.notes[1]).toMatch(/collector/);
    expect(res.exchanges.every((e) => e.connected === null)).toBe(true);
  });
});

describe('buildLiquidationHistory', () => {
  it('returns every aligned bucket, with coverage telling unknown from zero', () => {
    const start = historyStart('12h', NOW);
    expect(start % (15 * MIN)).toBe(0);
    const full = 15 * FEED_EXCHANGES.length;
    const res = buildLiquidationHistory(
      '12h',
      'BTC',
      [
        { bucket: start, side: 'long', notional: 10, count: 2 },
        { bucket: start, side: 'short', notional: 5, count: 1 },
      ],
      new Map([[start, full]]),
      NOW,
    );
    expect(res.buckets[0]).toEqual({ ts: start, long: 10, short: 5, count: 3, coverage: 1 });
    expect(res.buckets[1]!.coverage).toBe(0);
    expect(res.buckets.at(-1)!.ts).toBeLessThanOrEqual(NOW);
    expect(res.buckets.length).toBe(48);
    expect(res.notes[0]).toMatch(/no recording/);
  });
});

describe('buildLiquidationLevels', () => {
  const universe: UniverseInfo = {
    source: 'coingecko',
    builtAt: 0,
    size: 1,
    assets: [
      {
        id: 'pepe',
        symbol: 'PEPE',
        name: 'Pepe',
        rank: 1,
        marketCapRank: 1,
        marketCapUsd: 1,
        priceUsd: 1,
        instruments: [
          { exchange: 'bybit', symbol: '1000PEPEUSDT' },
          { exchange: 'binance', symbol: '1000PEPEUSDT' },
        ],
      },
    ],
    problems: [],
    warnings: [],
  };
  const inst = (exchange: 'bybit' | 'binance', maxLev: number | null) =>
    ({
      exchange,
      symbol: '1000PEPEUSDT',
      multiplier: 1000,
      quote: 'USDT',
      maxLeverage: maxLev === null ? unavailable('requires_api_key') : available(maxLev, 0),
    }) as never;
  const instruments: StoredInstruments = {
    ts: 0,
    instruments: { bybit: [inst('bybit', 25)], binance: [inst('binance', null)] },
    capabilities: {},
  };
  const rows = (exchange: string): SnapshotRow[] =>
    Array.from({ length: 60 }, (_, i) => ({
      ts: NOW - (60 - i) * MIN,
      exchange,
      symbol: '1000PEPEUSDT',
      mark: 0.01, // per 1000 PEPE
      openInterest: 1_000 + i * 10,
    }));

  it('runs the model per asset unit, caps tiers at the maximum leverage and encodes the heatmap', () => {
    const res = buildLiquidationLevels(
      { asset: 'PEPE', range: '12h', preset: 'mixed', exchanges: null },
      universe,
      instruments,
      [...rows('bybit'), ...rows('binance')],
      NOW,
    )!;
    expect(res.currentPrice).toBeCloseTo(0.00001, 12);
    const bybit = res.exchanges.find((e) => e.exchange === 'bybit')!;
    expect(bybit.leverages).toEqual([10, 25]);
    expect(res.exchanges.find((e) => e.exchange === 'binance')!.leverages).toEqual([10, 25, 50, 100]);
    expect(Buffer.from(res.heatmap.cells, 'base64').length).toBe(res.heatmap.columns.length * res.buckets);
    expect(res.heatmap.cellMax).toBeGreaterThan(0);
    // 590 contracts × 1000 PEPE opened at 0.00001: long and short value each ≈ 5.9 USDT before rounding.
    const total = bybit.long.reduce((a, b) => a + b, 0) + bybit.short.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(5);
    expect(res.notes.join(' ')).toMatch(/Estimate, not exchange data/);
    expect(res.notes.join(' ')).toMatch(/Bybit 25×/);
    expect(res.notes.join(' ')).toMatch(/Maximum leverage unknown for Binance/);
  });

  it('honours the exchange filter and returns null for coins outside the universe', () => {
    const res = buildLiquidationLevels(
      { asset: 'PEPE', range: '12h', preset: 'low', exchanges: ['bybit'] },
      universe,
      instruments,
      rows('bybit'),
      NOW,
    )!;
    expect(res.exchanges.map((e) => e.exchange)).toEqual(['bybit']);
    expect(res.excluded).toEqual([{ exchange: 'binance', reason: 'left out by the exchange filter' }]);
    expect(
      buildLiquidationLevels(
        { asset: 'DOGE', range: '12h', preset: 'low', exchanges: null },
        universe,
        instruments,
        [],
        NOW,
      ),
    ).toBeNull();
  });

  it('reports a coin without stored snapshots instead of drawing an empty estimate as real', () => {
    const res = buildLiquidationLevels(
      { asset: 'PEPE', range: '12h', preset: 'mixed', exchanges: null },
      universe,
      instruments,
      [],
      NOW,
    )!;
    expect(res.buckets).toBe(0);
    expect(res.currentPrice).toBeNull();
    expect(res.notes.at(-1)).toMatch(/No stored snapshots/);
  });
});
