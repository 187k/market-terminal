import { describe, expect, it } from 'vitest';
import { defaultSettings, type TradeEvent, type WhalesData, type WhalesSettings } from '@mip/core';
import { WhaleWatcher } from '../hl-whales.js';
import { evaluateWhales, formatWhales, whalesScopeGroup } from './whales.js';
import { makeView } from './test-view.js';

const s = defaultSettings('whales') as WhalesSettings;
const now = Date.UTC(2026, 11, 11, 12, 0, 0);
const silent = { warn: () => undefined } as never;
const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);

const trade = (o: Partial<TradeEvent>): TradeEvent => ({
  exchange: 'hyperliquid',
  symbol: 'BTC',
  ts: now - 1_000,
  price: 100_000,
  size: 3,
  side: 'buy',
  users: [A, B],
  hash: '0x12',
  ...o,
});
const bufferOf = (trades: TradeEvent[]) => ({
  instruments: () => ['hyperliquid:BTC', 'binance:BTCUSDT'],
  get: (ex: string) => (ex === 'hyperliquid' ? trades : []),
});
const pos = (szi: number, px = 100_000, liq: number | null = 80_000) => ({
  coin: 'BTC',
  szi,
  positionValue: Math.abs(szi) * px,
  entryPx: px,
  liquidationPx: liq,
  leverage: 10,
  leverageType: 'cross',
  unrealizedPnl: 0,
});
const view = makeView(
  [{ exchange: 'hyperliquid', symbol: 'BTC', quote: 'USDC', values: { mark: 100_000 } }],
  now,
);

describe('Hyperliquid whales (Stage 7, Phase 4.3)', () => {
  it('finds wallets in large trades and TWAP slices and evicts the least active', () => {
    const w = new WhaleWatcher({ request: async () => null }, silent);
    w.discover(
      bufferOf([
        trade({}),
        trade({ size: 0.01, hash: '0x' + '0'.repeat(64), side: 'sell', users: ['0xc', '0xd'] }),
      ]),
      { ...s },
      now,
    );
    // A and B from the $300k trade; the seller (taker) 0xd of the TWAP slice.
    expect(w.counts().watched).toBe(3);
    expect(w.discoveredBy('0xd')).toBe('twap');
    w.discover(bufferOf([trade({ ts: now, users: ['0xe', '0xf'] })]), { ...s, maxWallets: 2 }, now);
    expect(w.counts().watched).toBe(2);
  });

  it('reports no change on the first poll, then opens and increases with their USD value', async () => {
    const answers = [
      { assetPositions: [] },
      {
        assetPositions: [
          {
            position: {
              coin: 'BTC',
              szi: '12',
              positionValue: '1200000',
              entryPx: '100000',
              liquidationPx: '80000',
              leverage: { type: 'cross', value: 10 },
            },
          },
        ],
      },
    ];
    const w = new WhaleWatcher({ request: async () => answers.shift() }, silent);
    w.discover(bufferOf([trade({})]), s, now);
    await w.pollNext(now); // A: baseline
    await w.pollNext(now); // B: baseline
    expect(w.events()).toHaveLength(0);
    const ev = w.record(A, { time: now, accountValue: 2e6, positions: [pos(12)] }, now + 1);
    expect(ev).toMatchObject([{ kind: 'open', side: 'long', changeUsd: 1_200_000 }]);
    const r = evaluateWhales(view, s, { watcher: w }, now + 2);
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(c.direction).toBe('LONG');
    expect(c.strength).toBeCloseTo(1_200_000 / s.minChangeUsd, 9);
    expect(whalesScopeGroup(c)).toBe(`add:${A}`);
    expect(formatWhales(c, { state: 'active', firstSeenAt: now, updatedAt: now, updates: 0 })).toContain(
      'not linked to any person',
    );
  });

  it('ignores small changes and signals a large position near its liquidation price', () => {
    const w = new WhaleWatcher({ request: async () => null }, silent);
    w.discover(bufferOf([trade({})]), s, now);
    w.record(A, { time: now, accountValue: 1e6, positions: [pos(20, 100_000, 97_000)] }, now - 60_000);
    w.record(A, { time: now, accountValue: 1e6, positions: [pos(21, 100_000, 97_000)] }, now);
    const r = evaluateWhales(view, s, { watcher: w }, now);
    // +$100k is under minChangeUsd; 3 % from liquidation is inside the 5 % setting.
    expect(r.candidates.map((c) => (c.data as WhalesData).kind)).toEqual(['near_liquidation']);
    expect((r.candidates[0]!.data as WhalesData).liquidationDistancePct).toBeCloseTo(3, 9);
  });
});
