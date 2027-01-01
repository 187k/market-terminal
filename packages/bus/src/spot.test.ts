import { describe, expect, it } from 'vitest';
import { available, type SpotInstrument, type SpotRow } from '@mip/core';
import { buildSpotView } from './spot.js';

const fields = Object.fromEntries(
  ['last', 'bid', 'ask', 'bidSize', 'askSize', 'turnover24h'].map((f) => [f, available(1, 0)]),
) as SpotRow['fields'];
const stored = {
  ts: 0,
  instruments: { bybit: [{ symbol: 'BTCUSDT', perp: 'BTCUSDT' } as SpotInstrument] },
};

describe('buildSpotView', () => {
  it('marks every value stale once the collector stopped publishing', () => {
    const snap = [{ exchange: 'bybit' as const, ts: 1_000, rows: [{ symbol: 'BTCUSDT', fields }] }];
    const fresh = buildSpotView(snap, stored, 2_000);
    expect(fresh.rows[0]!.fields.last.available).toBe(true);
    expect(fresh.staleExchanges).toEqual(['binance', 'okx']);
    const old = buildSpotView(snap, stored, 7_000);
    expect(old.rows[0]!.fields.last).toMatchObject({ available: false, reason: 'stale' });
    expect(old.staleExchanges).toContain('bybit');
  });

  it('leaves out pairs it has no description of', () => {
    const snap = [{ exchange: 'bybit' as const, ts: 0, rows: [{ symbol: 'NEWUSDT', fields }] }];
    expect(buildSpotView(snap, stored, 0).rows).toEqual([]);
  });
});
