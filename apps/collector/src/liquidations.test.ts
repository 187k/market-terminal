import { describe, expect, it } from 'vitest';
import { createLogger, type ConnectorHealth, type ExchangeId, type LiquidationEvent } from '@mip/core';
import {
  instrumentRefs,
  LiquidationRecorder,
  MIN_SAMPLES_PER_MINUTE,
  type LiquidationRow,
  type LiquidationStore,
} from './liquidations.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const MIN = 60_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN);

function fakeStore(failFirst = 0) {
  const rows: LiquidationRow[] = [];
  const minutes: { exchange: string; ts: Date }[] = [];
  let fails = failFirst;
  const store: LiquidationStore = {
    liquidation: {
      createMany: async ({ data }) => {
        if (fails-- > 0) throw new Error('db down');
        rows.push(...data);
      },
      deleteMany: async () => ({ count: 0 }),
    },
    liquidationFeedMinute: {
      createMany: async ({ data }) => {
        minutes.push(...data);
      },
      deleteMany: async () => ({ count: 0 }),
    },
  };
  return { store, rows, minutes };
}

const health = (exchange: ExchangeId, state: ConnectorHealth['state']): ConnectorHealth => ({
  exchange,
  state,
  detail: null,
  connections: [],
  rest: null,
  updatedAt: 0,
});

const event = (over: Partial<LiquidationEvent> = {}): LiquidationEvent => ({
  exchange: 'bybit',
  symbol: '1000PEPEUSDT',
  ts: T0,
  side: 'long',
  price: 0.004,
  size: 1_000_000,
  notional: 4_000,
  ...over,
});

describe('instrumentRefs', () => {
  it('maps tracked instruments to the universe asset with their multiplier and quote', () => {
    const refs = instrumentRefs(
      {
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
              { exchange: 'gate', symbol: 'PEPE_USDT' },
            ],
          },
        ],
        problems: [],
        warnings: [],
      },
      new Map([['bybit', [{ symbol: '1000PEPEUSDT', multiplier: 1000, quote: 'USDT' } as never]]]),
    );
    expect(refs.get('bybit:1000PEPEUSDT')).toEqual({ asset: 'PEPE', multiplier: 1000, quote: 'USDT' });
    // Listed in the universe but no instrument details: not mapped.
    expect(refs.has('gate:PEPE_USDT')).toBe(false);
  });
});

describe('LiquidationRecorder', () => {
  it('stores mapped liquidations per asset unit and ignores unmapped instruments', async () => {
    const { store, rows } = fakeStore();
    const rec = new LiquidationRecorder(store, logger, {
      feeds: ['bybit'],
      retentionDays: 30,
      now: () => T0,
    });
    rec.setInstruments(new Map([['bybit:1000PEPEUSDT', { asset: 'PEPE', multiplier: 1000, quote: 'USDT' }]]));
    rec.push(event());
    rec.push(event({ symbol: 'NOTTRACKED' }));
    await rec.flush();
    expect(rows).toEqual([
      {
        ts: new Date(T0),
        exchange: 'bybit',
        symbol: '1000PEPEUSDT',
        asset: 'PEPE',
        side: 'long',
        price: 0.000004,
        size: 1_000_000_000,
        notional: 4_000,
        quote: 'USDT',
      },
    ]);
    expect(rec.stats()).toMatchObject({ recorded: 1, unmapped: 1 });
  });

  it('keeps the batch when the database fails and writes it on the next flush', async () => {
    const { store, rows } = fakeStore(1);
    const rec = new LiquidationRecorder(store, logger, {
      feeds: ['bybit'],
      retentionDays: 30,
      now: () => T0,
    });
    rec.setInstruments(new Map([['bybit:1000PEPEUSDT', { asset: 'PEPE', multiplier: 1000, quote: 'USDT' }]]));
    rec.push(event());
    await rec.flush();
    expect(rows).toHaveLength(0);
    expect(rec.stats().pending).toBe(1);
    await rec.flush();
    expect(rows).toHaveLength(1);
  });

  it('counts a minute as covered only when the feed was connected at every sample of it', async () => {
    const { store, minutes } = fakeStore();
    const rec = new LiquidationRecorder(store, logger, {
      feeds: ['bybit', 'gate'],
      retentionDays: 30,
      now: () => T0,
    });
    // Minute 0: bybit always ok; gate drops once.
    for (let s = 0; s < 60; s++)
      rec.sample([health('bybit', 'ok'), health('gate', s === 30 ? 'degraded' : 'ok')], T0 + s * 1000);
    // Minute 1: too few samples (collector stopped after 10 s).
    for (let s = 0; s < 10; s++)
      rec.sample([health('bybit', 'ok'), health('gate', 'ok')], T0 + MIN + s * 1000);
    // Minute 2 starts: finalises minute 1.
    rec.sample([health('bybit', 'ok')], T0 + 2 * MIN);
    await rec.flush();
    expect(minutes).toEqual([{ exchange: 'bybit', ts: new Date(T0) }]);
    expect(MIN_SAMPLES_PER_MINUTE).toBeGreaterThan(10);
  });
});
