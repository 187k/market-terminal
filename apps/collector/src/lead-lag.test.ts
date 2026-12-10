import { describe, expect, it } from 'vitest';
import type { LeadLagMove, MarketUpdate, UniverseInfo } from '@mip/core';
import { LeadLagDetector } from './lead-lag.js';

const universe = {
  assets: [
    {
      id: 'btc',
      symbol: 'BTC',
      instruments: [
        { exchange: 'binance', symbol: 'BTCUSDT' },
        { exchange: 'bybit', symbol: 'BTCUSDT' },
        { exchange: 'gate', symbol: 'BTC_USDT' },
      ],
    },
  ],
} as unknown as UniverseInfo;

// Times are offsets from T0; a reference sample must exist before each window starts.
const T0 = 1_000_000;
const upd = (symbol: string, mid: number, t: number, exchangeTs: number | null = t): MarketUpdate => ({
  symbol,
  values: { bid: mid - 0.5, ask: mid + 0.5 },
  exchangeTs: exchangeTs === null ? null : T0 + exchangeTs,
  receivedAt: T0 + t + 100,
  connection: 'c',
});

function setup(latency: number | null = null) {
  const stored: LeadLagMove[] = [];
  const d = new LeadLagDetector({
    minMovePct: 0.4,
    windowMs: 5_000,
    store: { insert: async (m) => void stored.push(...m), purge: async () => 0 },
    logger: { warn: () => undefined } as never,
    latencyOf: () => latency,
  });
  d.setUniverse(universe);
  return { d, stored };
}

describe('LeadLagDetector (Stage 7, Phase 4.4)', () => {
  it('records who crossed first, follows late venues, then stores the move', async () => {
    const { d, stored } = setup(250);
    for (const t of [-5_000, 1_000, 2_000]) {
      d.observe('binance', upd('BTCUSDT', 1000, t));
      d.observe('bybit', upd('BTCUSDT', 1000, t));
      d.observe('gate', upd('BTC_USDT', 1000, t, null));
    }
    // Binance moves +0.6 % at 3.0 s, Bybit +0.3 % at 3.4 s; Gate (no event time) still flat.
    d.observe('binance', upd('BTCUSDT', 1006, 3_000));
    d.observe('bybit', upd('BTCUSDT', 1003, 3_400));
    d.observe('gate', upd('BTC_USDT', 1000, 3_500, null));
    const [m] = await d.tick(T0 + 4_000);
    expect(m).toMatchObject({ leader: 'binance', leaderAt: T0 + 3_000, direction: 'up', final: false });
    const v = Object.fromEntries(m!.venues.map((x) => [x.exchange, x]));
    expect(v.bybit!.delayMs).toBe(400);
    expect(v.gate!.crossAt).toBeNull();
    // Gate's time is its receive time minus the measured 250 ms delay.
    expect(v.gate!.timing).toBe('corrected');
    // Gate catches up later (receive 6_100 − 250 = 5_850).
    d.observe('gate', upd('BTC_USDT', 1005, 6_000, null));
    await d.tick(T0 + 6_500);
    expect(m!.venues.find((x) => x.exchange === 'gate')!.delayMs).toBe(2_850);
    const out = await d.tick(T0 + 9_100);
    expect(stored).toHaveLength(1);
    expect(out[0]!.final).toBe(true);
    // Cooling down: no new move from the same samples.
    expect((await d.tick(T0 + 9_200)).filter((x) => !x.final)).toHaveLength(0);
  });

  it('ignores small moves and instruments outside the universe', async () => {
    const { d } = setup();
    d.observe('binance', upd('BTCUSDT', 1000, -5_000));
    d.observe('bybit', upd('BTCUSDT', 1000, -5_000));
    d.observe('binance', upd('BTCUSDT', 1002, 1_000));
    d.observe('bybit', upd('BTCUSDT', 1001, 1_000));
    d.observe('okx', upd('BTC-USDT-SWAP', 900, 1_000));
    expect(await d.tick(T0 + 2_000)).toEqual([]);
    expect(d.counts().instruments).toBe(3);
  });
});
