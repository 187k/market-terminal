import { describe, expect, it } from 'vitest';
import { carryCosts, carryFunding, carryHorizonEnd, carryNetPct } from '@mip/analytics';
import { defaultSettings, type CarryData, type CarrySettings, type ExchangeId } from '@mip/core';
import { evaluateCarry, formatCarry } from './carry.js';
import { makeView } from './test-view.js';

const s = defaultSettings('carry') as CarrySettings;
const NOW = 1_800_000_000_000;
const H = 3_600_000;

/** Long Gate (funding −0.2 % / 8 h), short Bybit (+0.3 % / 8 h): 0.5 % per settlement. */
const view = (opts: { gap?: number; hlQuote?: boolean } = {}) =>
  makeView(
    [
      {
        exchange: 'gate',
        symbol: 'BTC_USDT',
        values: {
          fundingRate: -0.002,
          fundingIntervalHours: 8,
          nextFundingTime: NOW + 2 * H,
          bid: 99.99,
          ask: 100.01,
          turnover24h: 1e9,
        },
      },
      {
        exchange: 'bybit',
        symbol: 'BTCUSDT',
        values: {
          fundingRate: 0.003,
          fundingIntervalHours: 8,
          nextFundingTime: NOW + 2 * H,
          bid: 100 + (opts.gap ?? 0) - 0.01,
          ask: 100 + (opts.gap ?? 0) + 0.01,
          turnover24h: 1e9,
        },
      },
    ],
    NOW,
  );

const book = (mid: number) => ({
  bids: [[mid - 0.02, 1_000]] as [number, number][],
  asks: [[mid + 0.02, 1_000]] as [number, number][],
});
const depth = (fail: ExchangeId[] = []) => ({
  fetch: async (ex: ExchangeId) => {
    if (fail.includes(ex)) throw new Error('paused');
    return book(100);
  },
});

describe('Carry (Bot 7)', () => {
  it('collects the funding difference on each leg’s schedule, net of the round trip at VWAP and four fees', async () => {
    const r = await evaluateCarry(view(), s, { depth: depth() }, NOW);
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    const d = c.data as CarryData;
    expect(c.direction).toBe('LONG gate / SHORT bybit');
    expect(d.long.exchange).toBe('gate');
    expect(d.horizons.map((h) => h.k)).toEqual([1, 3, 9]);
    // Recompute the 3-settlement horizon with the analytics functions.
    const leg = (rate: number) => ({
      rate,
      intervalHours: 8,
      nextFundingTime: NOW + 2 * H,
      persistence: null,
    });
    const end = carryHorizonEnd(leg(-0.002), leg(0.003), 3, NOW);
    const f = carryFunding(leg(-0.002), leg(0.003), NOW, end);
    const costs = carryCosts({
      longAsk: 100.02,
      longBid: 99.98,
      shortAsk: 100.02,
      shortBid: 99.98,
      longFee: 0.00075,
      shortFee: 0.00055,
    })!;
    const h3 = d.horizons[1]!;
    expect(h3.settlementsLong).toBe(3);
    expect(h3.ifHeldPct).toBeCloseTo(1.5, 9);
    // No settlement history: only the next settlement of each leg counts.
    expect(h3.expectedPct).toBeCloseTo(0.5, 9);
    expect(h3.netPct).toBeCloseTo(carryNetPct(f.expectedPct, costs), 9);
    expect(d.preliminary.join(' ')).toContain('no settlement history');
    expect(d.preliminary.join(' ')).toContain('default taker');
    const html = formatCarry(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 });
    expect(html).toContain('estimates until settlement');
  });

  it('weights later settlements by persistence when the history is there', async () => {
    const settled = [1, 2, 3, 4].map((i) => ({ at: NOW - i * 8 * H, rate: 0.003 }));
    const book2 = {
      settled: (ex: string) => (ex === 'bybit' ? settled : settled.map((x) => ({ ...x, rate: -0.002 }))),
    };
    const r = await evaluateCarry(view(), s, { depth: depth(), settlements: () => book2 }, NOW);
    const d = r.candidates[0]!.data as CarryData;
    expect(d.persistenceKnown).toBe(true);
    expect(d.horizons[1]!.expectedPct).toBeCloseTo(1.5, 9);
  });

  it('stays quiet when four fees and the books eat the funding difference', async () => {
    const small = makeView(
      [
        {
          exchange: 'gate',
          symbol: 'BTC_USDT',
          values: {
            fundingRate: -0.0005,
            fundingIntervalHours: 8,
            nextFundingTime: NOW + 2 * H,
            bid: 99.99,
            ask: 100.01,
            turnover24h: 1e9,
          },
        },
        {
          exchange: 'bybit',
          symbol: 'BTCUSDT',
          values: {
            fundingRate: 0.001,
            fundingIntervalHours: 8,
            nextFundingTime: NOW + 2 * H,
            bid: 99.99,
            ask: 100.01,
            turnover24h: 1e9,
          },
        },
      ],
      NOW,
    );
    expect((await evaluateCarry(small, s, { depth: depth() }, NOW)).candidates).toEqual([]);
  });

  it('treats a large price gap as a mapping problem, never as carry', async () => {
    expect((await evaluateCarry(view({ gap: 10 }), s, { depth: depth() }, NOW)).candidates).toEqual([]);
  });

  it('falls back to the best bid / ask, labelled, when an order book is unavailable', async () => {
    const d = (await evaluateCarry(view(), s, { depth: depth(['bybit']) }, NOW)).candidates[0]!
      .data as CarryData;
    expect(d.preliminary.join(' ')).toContain('order book unavailable');
    expect(d.short.entryPrice).toBe(99.99);
  });

  it('pays maker fees when configured', async () => {
    const d = (await evaluateCarry(view(), { ...s, feeMode: 'maker' }, { depth: depth() }, NOW))
      .candidates[0]!.data as CarryData;
    expect(d.costs.feeMode).toBe('maker');
    expect(d.costs.feesPct).toBeCloseTo((2 * 0.0002 + 2 * 0.0002) * 100, 12);
  });
});
