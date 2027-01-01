import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { ConnectorFactory, MarketSink } from '@mip/connectors';
import { createLogger, unavailable, type InstrumentInfo, type UniverseInfo } from '@mip/core';
import { matchSpot, SpotMarkets } from './spot.js';

const info = (symbol: string, asset: string, p: Partial<InstrumentInfo> = {}): InstrumentInfo => ({
  exchange: 'bybit',
  symbol,
  base: asset,
  asset,
  multiplier: 1,
  quote: 'USDT',
  contractSize: 1,
  tickSize: null,
  maxLeverage: unavailable('not_provided'),
  indexKind: 'index',
  launchTime: null,
  url: '',
  ...p,
});
const coin = (s: string) => ({ id: `id-${s}`, symbol: s });

describe('matchSpot', () => {
  it('pairs a multiplied contract with the plain coin and keeps both multipliers', () => {
    const [p] = matchSpot(
      [info('1000PEPEUSDT', 'PEPE', { multiplier: 1000 })],
      [info('PEPEUSDT', 'PEPE')],
      () => coin('PEPE'),
    );
    expect(p).toMatchObject({ symbol: 'PEPEUSDT', perp: '1000PEPEUSDT', multiplier: 1, assetId: 'id-PEPE' });
  });

  it('prefers the pair with the multiplier of the contract', () => {
    const pairs = [info('SATSUSDT', 'SATS'), info('1000SATSUSDT', 'SATS', { multiplier: 1000 })];
    const perp = info('1000SATSUSDT', 'SATS', { multiplier: 1000 });
    expect(matchSpot([perp], pairs, () => coin('SATS'))[0]!.symbol).toBe('1000SATSUSDT');
  });

  it('leaves out coins without a pair, another quote currency and unknown coins', () => {
    const perps = [info('AUSDT', 'A'), info('BUSDT', 'B'), info('CUSDT', 'C')];
    const pairs = [info('BUSDC', 'B', { quote: 'USDC' }), info('CUSDT', 'C')];
    expect(matchSpot(perps, pairs, (s) => (s === 'CUSDT' ? null : coin(s)))).toEqual([]);
  });
});

describe('SpotMarkets', () => {
  const universe = {
    assets: [
      { id: 'bitcoin', symbol: 'BTC', instruments: [{ exchange: 'bybit', symbol: 'BTCUSDT' }] },
      { id: 'ether', symbol: 'ETH', instruments: [{ exchange: 'bybit', symbol: 'ETHUSDT' }] },
    ],
  } as unknown as UniverseInfo;

  it('follows a pair only once its perpetual is known, and publishes spot fields alone', async () => {
    let sink!: MarketSink;
    const tracked: string[][] = [];
    const factory: ConnectorFactory = (ctx) => {
      sink = ctx.sink;
      return Object.assign(new EventEmitter(), {
        exchange: 'bybit',
        loadMarkets: async () => ({
          instruments: [info('BTCUSDT', 'BTC'), info('ETHUSDT', 'ETH'), info('XUSDT', 'X')],
          updates: [],
        }),
        setTracked: (s: string[]) => tracked.push([...s]),
        start: async () => undefined,
        stop: async () => undefined,
        health: () => ({ exchange: 'bybit', state: 'ok', connections: [], rest: null }),
      }) as never;
    };
    const followed: string[][] = [];
    const spot = new SpotMarkets({
      redis: {} as never,
      logger: createLogger({ service: 'test', level: 'silent' }),
      exchanges: ['bybit', 'gate'],
      onConnection: () => undefined,
      onPairs: (p) => followed.push(p.map((x) => x.symbol)),
      factories: { bybit: factory, binance: factory, okx: factory },
    });
    const started = spot.start();
    await new Promise((r) => setTimeout(r, 5));
    expect(tracked).toEqual([]);
    spot.setPerps({ bybit: [info('BTCUSDT', 'BTC')] }, universe);
    await started;
    expect(tracked.at(-1)).toEqual(['BTCUSDT']);
    expect(followed.at(-1)).toEqual(['BTCUSDT']);

    const now = Date.now();
    sink.market('bybit', {
      symbol: 'BTCUSDT',
      values: { last: 10, bid: 9, ask: 0, mark: 11 },
      exchangeTs: now,
      receivedAt: now,
      connection: 'bybit/spot#1',
    });
    const [s] = spot.snapshots(now);
    const row = s!.rows[0]!;
    expect(Object.keys(row.fields).sort()).toEqual([
      'ask',
      'askSize',
      'bid',
      'bidSize',
      'last',
      'turnover24h',
    ]);
    expect(row.fields.last).toMatchObject({ available: true, value: 10 });
    // An empty side of the book is reported as invalid, never as a price.
    expect(row.fields.ask).toMatchObject({ available: false, reason: 'invalid' });

    spot.setPerps({ bybit: [info('BTCUSDT', 'BTC'), info('ETHUSDT', 'ETH')] }, universe);
    expect(tracked.at(-1)).toEqual(['BTCUSDT', 'ETHUSDT']);
    await spot.stop();
  });
});
