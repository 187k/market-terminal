import { describe, expect, it } from 'vitest';
import type { StoredInstruments } from '@mip/bus';
import { unavailable, type InstrumentInfo, type UniverseInfo } from '@mip/core';
import {
  contextNotes,
  contextRangeProblem,
  createTerminalContextSource,
  liquidationBuckets,
  mergeBuckets,
  type BucketQuery,
  type ContextLeg,
  type ContextStore,
} from './terminal-context.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 16, 12);

const inst = (exchange: InstrumentInfo['exchange'], symbol: string, multiplier = 1): InstrumentInfo => ({
  exchange,
  symbol,
  base: multiplier === 1 ? 'PEPE' : `${multiplier}PEPE`,
  asset: 'PEPE',
  multiplier,
  quote: 'USDT',
  contractSize: 1,
  tickSize: 0.0000001,
  maxLeverage: unavailable('not_provided'),
  indexKind: 'index',
  launchTime: null,
  url: '',
});

const instruments: StoredInstruments = {
  ts: T0,
  instruments: {
    bybit: [inst('bybit', '1000PEPEUSDT', 1000)],
    binance: [inst('binance', '1000PEPEUSDT', 1000)],
    bingx: [inst('bingx', 'PEPE-USDT')],
  },
  capabilities: {},
};
const universe = {
  assets: [
    {
      id: 'pepe',
      symbol: 'PEPE',
      name: 'Pepe',
      rank: 1,
      marketCapRank: 1,
      marketCapUsd: null,
      priceUsd: null,
      instruments: [
        { exchange: 'bybit', symbol: '1000PEPEUSDT' },
        { exchange: 'binance', symbol: '1000PEPEUSDT' },
        { exchange: 'bingx', symbol: 'PEPE-USDT' },
      ],
    },
  ],
} as unknown as UniverseInfo;

function fakeStore(): ContextStore & { queries: BucketQuery[] } {
  const queries: BucketQuery[] = [];
  return {
    queries,
    async states(q) {
      queries.push(q);
      return q.legs.map((l) => ({
        exchange: l.exchange,
        symbol: l.symbol,
        b: new Date(T0),
        oi: 5,
        fr: 0.0001,
        fi: 8,
        n: 60,
      }));
    },
    async flow() {
      return [
        { exchange: 'bybit', symbol: '1000PEPEUSDT', b: new Date(T0), volume: 10, buy: 6, minutes: 60 },
      ];
    },
    async bars() {
      return [];
    },
    async longShort() {
      return [{ exchange: 'bybit', symbol: '1000PEPEUSDT', kind: 'accounts', b: new Date(T0), share: 0.55 }];
    },
    async liquidations() {
      return [
        { b: new Date(T0), side: 'long', usd: 1000, n: 2 },
        { b: new Date(T0), side: 'short', usd: 50, n: 1 },
      ];
    },
    async signals() {
      return [];
    },
  };
}

describe('contextRangeProblem', () => {
  it('accepts a candle page and refuses bad or oversized ranges', () => {
    expect(contextRangeProblem('1h', T0 - 300 * H, T0, T0)).toBeNull();
    expect(contextRangeProblem('1h', T0, T0, T0)).toMatch(/after/);
    expect(contextRangeProblem('1m', T0 - 2_000 * 60_000, T0, T0)).toMatch(/at most/);
    expect(contextRangeProblem('1h', Number.NaN, T0, T0)).toMatch(/Unix ms/);
  });
});

describe('mergeBuckets', () => {
  const legs: ContextLeg[] = [{ exchange: 'bybit', symbol: 'X', multiplier: 1, oiOneSide: true }];
  const state = (n: number, oi: number) => ({
    exchange: 'bybit',
    symbol: 'X',
    b: new Date(T0),
    oi,
    fr: null,
    fi: null,
    n,
  });

  it('prefers the source with more recorded minutes and ignores foreign pairs', () => {
    const [leg] = mergeBuckets(
      legs,
      {
        states: [state(10, 1), { ...state(60, 9), symbol: 'OTHER' }],
        flow: [{ exchange: 'bybit', symbol: 'X', b: new Date(T0), volume: 1, buy: 1, minutes: 10 }],
        bars: [{ ...state(60, 2), volume: 5, buy: 4, minutes: 55 }],
        ratios: [],
      },
      0,
      H,
    );
    expect(leg!.buckets).toHaveLength(1);
    expect(leg!.buckets[0]).toMatchObject({ openInterest: 2, flowVolume: 5, flowMinutes: 55 });
  });
});

describe('createTerminalContextSource', () => {
  const make = () => {
    const store = fakeStore();
    const src = createTerminalContextSource({
      store,
      instruments: async () => instruments,
      universe: async () => universe,
      now: () => T0 + H,
    });
    return { store, src };
  };
  const req = {
    exchange: 'bybit',
    symbol: '1000PEPEUSDT',
    interval: '1h',
    from: T0 - H,
    to: T0 + H,
    origin: T0,
  } as const;

  it('keeps one exchange in its contract units', async () => {
    const { src } = make();
    const r = await src.context({ ...req, scope: 'exchange' });
    expect(r).toMatchObject({ asset: 'PEPE', sizeUnit: '1000PEPE', exchanges: ['bybit'] });
    expect(r!.panels.openInterest).toEqual([null, 5]);
    expect(r!.panels.cvdDelta).toEqual([null, 2]);
    expect(r!.panels.longShare[1]).toBeCloseTo(55);
    expect(r!.liquidations).toEqual([{ t: T0, longUsd: 1000, shortUsd: 50, longCount: 2, shortCount: 1 }]);
  });

  it('adds every exchange of the asset in asset units, leaving out unconfirmed OI', async () => {
    const { src } = make();
    const r = await src.context({ ...req, scope: 'all' });
    expect(r!.sizeUnit).toBe('PEPE');
    expect(r!.exchanges).toEqual(['bybit', 'binance', 'bingx']);
    expect(r!.panels.openInterest[1]).toBe(10_000);
    expect(r!.panels.oiExcludedKeys).toEqual(['bingx']);
    expect(r!.liquidationExchanges).toEqual(['bybit', 'binance']);
  });

  it('answers null for an instrument outside the universe', async () => {
    const { src } = make();
    expect(await src.context({ ...req, symbol: 'NOPE', scope: 'exchange' })).toBeNull();
  });

  it('shares one answer between identical requests', async () => {
    const { src, store } = make();
    await src.context({ ...req, scope: 'exchange' });
    await src.context({ ...req, scope: 'exchange' });
    expect(store.queries).toHaveLength(1);
  });
});

describe('liquidationBuckets and notes', () => {
  it('splits sides per bucket', () => {
    expect(
      liquidationBuckets([
        { b: new Date(0), side: 'short', usd: 3, n: 1 },
        { b: new Date(H), side: 'long', usd: 2, n: 1 },
      ]),
    ).toEqual([
      { t: 0, longUsd: 0, shortUsd: 3, longCount: 0, shortCount: 1 },
      { t: H, longUsd: 2, shortUsd: 0, longCount: 1, shortCount: 0 },
    ]);
  });

  it('names the exchanges without ratios or liquidation feeds', () => {
    const notes = contextNotes('all', ['bybit', 'mexc'], []).join(' ');
    expect(notes).toMatch(/MEXC publishes no long\/short ratio/);
    expect(notes).toMatch(/MEXC publishes no liquidations/);
  });
});
