import { describe, expect, it } from 'vitest';
import { FlowBook } from './flow-book.js';
import { LiquidationBook, type LiquidationSource } from './liquidation-book.js';
import { LongShortBook } from './long-short-book.js';

const MIN = 60_000;
const NOW = 1_800_000_000_000 - (1_800_000_000_000 % MIN);

describe('FlowBook', () => {
  it('loads, tops up without duplicates and drops minutes past the window', async () => {
    const rows = [0, 1, 2].map((i) => ({
      exchange: 'bybit',
      symbol: 'X',
      openTime: NOW - (3 - i) * MIN,
      volume: i,
      buyVolume: 0,
      trades: 1,
      high: 1,
      low: 1,
    }));
    let calls = 0;
    const book = new FlowBook(
      { since: async (after) => (calls++, rows.filter((r) => r.openTime > after)) },
      10 * MIN,
    );
    await book.refresh(NOW);
    await book.refresh(NOW); // re-reads the last minute: no duplicate
    expect(book.minutes('bybit', 'X').map((m) => m.volume)).toEqual([0, 1, 2]);
    expect(calls).toBe(2);
    await book.refresh(NOW + 8 * MIN); // window start NOW − 2 min
    expect(book.minutes('bybit', 'X').map((m) => m.volume)).toEqual([1, 2]);
  });
});

describe('LiquidationBook', () => {
  const src = (): LiquidationSource => ({
    events: async (afterId) =>
      afterId === null
        ? [
            {
              id: 1n,
              event: {
                ts: NOW - 2 * MIN,
                exchange: 'bybit',
                symbol: 'BTCUSDT',
                asset: 'BTC',
                side: 'long',
                notional: 5,
              },
            },
          ]
        : [],
    feedMinutes: async () => [NOW - 3 * MIN, NOW - 2 * MIN].map((ts) => ({ exchange: 'bybit', ts })),
    buckets: async () => ({
      covered: [NOW - 20 * MIN, NOW - 15 * MIN, NOW - 10 * MIN],
      totals: [{ asset: 'BTC', side: 'long', ts: NOW - 15 * MIN, usd: 999 }],
    }),
  });

  it('keeps recent events, counts covered minutes, and treats covered buckets without events as zero', async () => {
    const book = new LiquidationBook(src());
    await book.refresh(NOW);
    expect(book.events('BTC', NOW - 5 * MIN, NOW)).toHaveLength(1);
    expect(book.coveredMinutes('bybit', NOW - 5 * MIN, NOW)).toBe(2);
    expect(book.coveredMinutes('gate', NOW - 5 * MIN, NOW)).toBe(0);
    expect(book.baseline('BTC', 'long')).toBeNull();
    await book.refreshBaselines(NOW, 7);
    // Buckets: 0, 999, 0 on log10(1 + USD): median 0.
    expect(book.baseline('BTC', 'long')).toMatchObject({ median: 0, n: 3 });
    // A coin never liquidated in a covered period: all zeros (no variation), not unknown.
    expect(book.baseline('ETH', 'short')).toEqual({ median: 0, mad: 0, n: 3 });
  });
});

describe('LongShortBook', () => {
  it('keeps one point per hour of history plus the newest point', async () => {
    const H = 3_600_000;
    const pts = [NOW - 3 * H, NOW - 3 * H + 5 * MIN, NOW - 2 * H, NOW - 10 * MIN, NOW - 5 * MIN].map(
      (ts, i) => ({
        exchange: 'binance',
        symbol: 'BTCUSDT',
        kind: 'accounts' as const,
        ts,
        ratio: 1 + i,
        longShare: 0.5,
      }),
    );
    const book = new LongShortBook({ load: async () => pts });
    await book.refresh(NOW, 7);
    const s = book.series('binance', 'BTCUSDT', 'accounts');
    expect(s.at(-1)!.ts).toBe(NOW - 5 * MIN);
    // The two points of the first hour collapse into the later one.
    expect(s.filter((p) => Math.floor(p.ts / H) === Math.floor((NOW - 3 * H) / H))).toHaveLength(1);
  });
});
