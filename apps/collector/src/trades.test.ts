import { describe, expect, it } from 'vitest';
import { createLogger, type TradeEvent } from '@mip/core';
import { TradeForwarder } from './trades.js';

function fakeRedis() {
  const added: string[][] = [];
  const set: [string, string][] = [];
  return {
    added,
    set,
    redis: {
      xadd: async (...args: string[]) => (added.push(args), '1-0'),
      set: async (k: string, v: string) => (set.push([k, v]), 'OK'),
    } as never,
  };
}

const trade = (symbol: string, price: number, size: number, hash?: string): TradeEvent => ({
  exchange: 'bybit',
  symbol,
  ts: 1,
  price,
  size,
  side: 'buy',
  ...(hash ? { hash } : {}),
});

describe('TradeForwarder (Stage 7, 2D)', () => {
  const filter = { floorUsd: 100, turnoverShare: 0.000002, capUsd: 2000 };
  const turnover = (_e: string, s: string) =>
    s === 'BIG' ? 1e10 : s === 'MID' ? 2e8 : s === 'SMALL' ? 1e6 : null;

  it('applies each instrument its own threshold; TWAP slices always pass', async () => {
    const r = fakeRedis();
    const f = new TradeForwarder(
      r.redis,
      filter,
      turnover,
      createLogger({ service: 'test', level: 'silent' }),
    );
    f.push(trade('BIG', 100, 15)); // $1,500 < $2,000 cap → dropped
    f.push(trade('BIG', 100, 25)); // $2,500 → kept
    f.push(trade('MID', 100, 3)); // $300 < $400 → dropped
    f.push(trade('MID', 100, 5)); // $500 → kept
    f.push(trade('SMALL', 1, 150)); // $150 ≥ $100 floor → kept
    f.push(trade('UNKNOWN', 1, 50, '0x' + '0'.repeat(64))); // TWAP slice → kept
    expect(f.stats()).toEqual({ forwarded: 0, dropped: 2 });
    await f.flush();
    expect(f.stats().forwarded).toBe(4);
    const pub = await f.publishFilter([
      { exchange: 'bybit', symbol: 'BIG' },
      { exchange: 'bybit', symbol: 'UNKNOWN' },
    ]);
    expect(pub.thresholds).toEqual({ 'bybit:BIG': 2000, 'bybit:UNKNOWN': 100 });
    expect(r.set[0]![0]).toBe('mip:trades:filter');
  });
});
