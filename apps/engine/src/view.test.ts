import { describe, expect, it } from 'vitest';
import { makeView } from './scanners/test-view.js';
import { viewForTiers } from './view.js';

describe('viewForTiers (Stage 7, Phase 4.1)', () => {
  const NOW = 1_800_000_000_000;
  const view = makeView(
    [
      { exchange: 'bybit', symbol: 'BTCUSDT', asset: 'BTC', values: { last: 1 } },
      { exchange: 'bybit', symbol: 'AAAUSDT', asset: 'AAA', values: { last: 1 } },
      { exchange: 'gate', symbol: 'AAA_USDT', asset: 'AAA', values: { last: 1 } },
    ],
    NOW,
  );
  // AAA is a tier-2 coin; BTC has no tier (a universe stored before Phase 4 = tier 1).
  view.byAsset.get('aaa')!.forEach((r) => (r.asset!.tier = '2'));

  it('returns the view unchanged when every tier is wanted', () => {
    expect(viewForTiers(view, ['1', '2'])).toBe(view);
  });

  it('keeps only the wanted tier in rows and byAsset', () => {
    const t1 = viewForTiers(view, ['1']);
    expect(t1.rows.map((r) => r.symbol)).toEqual(['BTCUSDT']);
    expect([...t1.byAsset.keys()]).toEqual(['btc']);
    const t2 = viewForTiers(view, ['2']);
    expect(t2.rows.map((r) => r.symbol).sort()).toEqual(['AAAUSDT', 'AAA_USDT']);
    expect([...t2.byAsset.keys()]).toEqual(['aaa']);
  });
});
