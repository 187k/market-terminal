import { describe, expect, it } from 'vitest';
import { createLogger } from '@mip/core';
import { LongShortPoller, type LongShortRow } from './long-short.js';
import { RequestPacer } from './pacer.js';

const logger = createLogger({ service: 'test', level: 'silent' });

function setup(fail: Set<string> = new Set(), known: string[] = []) {
  const rows: LongShortRow[] = [];
  const asked: { ex: string; path: string; limit: unknown }[] = [];
  const poller = new LongShortPoller({
    fetcher: {
      request: async (ex, spec) => {
        asked.push({ ex, path: spec.req.path, limit: spec.req.query.limit });
        if (fail.has(ex)) throw new Error('HTTP 429');
        return spec.kinds.map((kind) => ({ kind, ts: 1_000, ratio: 2, longShare: 2 / 3 }));
      },
    },
    store: {
      insert: async (r) => (rows.push(...r), r.length),
      purge: async () => 0,
      known: async () => new Set(known),
    },
    pacer: new RequestPacer({}, 0, async () => undefined),
    retentionDays: 30,
    logger,
  });
  return { poller, rows, asked };
}

describe('LongShortPoller', () => {
  it('asks only exchanges that publish ratios, a full page first and a few rows afterwards', async () => {
    const { poller, rows, asked } = setup();
    poller.setInstruments([
      { exchange: 'binance', symbol: 'ETHUSDT' },
      { exchange: 'gate', symbol: 'ETH_USDT' },
      { exchange: 'mexc', symbol: 'ETH_USDT' },
      { exchange: 'bitget', symbol: 'ETHUSDT' },
    ]);
    await poller.sweep();
    expect(new Set(asked.map((a) => a.ex))).toEqual(new Set(['binance', 'gate']));
    expect(asked.filter((a) => a.ex === 'binance')).toHaveLength(3);
    expect(asked.find((a) => a.ex === 'binance')!.limit).toBe(500);
    expect(asked.find((a) => a.ex === 'gate')!.limit).toBe(100);
    // Gate's one request carries all three kinds.
    expect(
      rows
        .filter((r) => r.exchange === 'gate')
        .map((r) => r.kind)
        .sort(),
    ).toEqual(['accounts', 'top_accounts', 'top_positions']);
    asked.length = 0;
    await poller.sweep();
    expect(asked.every((a) => a.limit === 6)).toBe(true);
  });

  it('asks only the newest rows after a restart for instruments that already have history', async () => {
    const { poller, asked } = setup(new Set(), ['binance:ETHUSDT']);
    poller.setInstruments([
      { exchange: 'binance', symbol: 'ETHUSDT' },
      { exchange: 'gate', symbol: 'ETH_USDT' },
    ]);
    await poller.sweep();
    expect(asked.filter((a) => a.ex === 'binance').every((a) => a.limit === 6)).toBe(true);
    expect(asked.find((a) => a.ex === 'gate')!.limit).toBe(100);
  });

  it('keeps sweeping the other exchanges when one fails', async () => {
    const { poller, rows } = setup(new Set(['okx']));
    poller.setInstruments([
      { exchange: 'okx', symbol: 'ETH-USDT-SWAP' },
      { exchange: 'bybit', symbol: 'ETHUSDT' },
    ]);
    await poller.sweep();
    expect(rows.map((r) => r.exchange)).toEqual(['bybit']);
  });
});
