import { describe, expect, it } from 'vitest';
import { simSpotTakerFee, simTakerFee } from './fees.js';
import { hashOf } from './hash.js';
import { DEFAULT_TAKER_FEES } from './scanner-settings.js';
import type { StoredFeeTiers } from './types/rates.js';

describe('simTakerFee', () => {
  const now = 1_800_000_000_000;
  const tiers = (fetchedAt: number): StoredFeeTiers => ({
    tiers: { bybit: { exchange: 'bybit', taker: 0.0003, maker: null, source: 'x', fetchedAt } },
    missing: {},
    ts: now,
  });
  it('prefers the fetched tier, then the owner’s rate, then the default', () => {
    const own = { bybit: 0.0004 };
    expect(simTakerFee('bybit', tiers(now), own, now)).toEqual({ rate: 0.0003, source: 'account' });
    expect(simTakerFee('bybit', tiers(now - 30 * 3_600_000), own, now)).toEqual({
      rate: 0.0004,
      source: 'owner',
    });
    expect(simTakerFee('gate', null, own, now)).toEqual({ rate: DEFAULT_TAKER_FEES.gate, source: 'default' });
  });
});

describe('hashOf', () => {
  it('does not depend on key order or undefined values', () => {
    expect(hashOf({ a: 1, b: [{ d: 1, c: 2 }] })).toBe(hashOf({ b: [{ c: 2, d: 1 }], a: 1, e: undefined }));
    expect(hashOf({ a: 1 })).not.toBe(hashOf({ a: 2 }));
  });
});

describe('simSpotTakerFee', () => {
  it("takes the owner's spot rate, else the published one, and never a perpetual's", () => {
    expect(simSpotTakerFee('okx', { okx: 0.0008 })).toEqual({ rate: 0.0008, source: 'owner' });
    expect(simSpotTakerFee('bybit', { okx: 0.0008 })).toEqual({ rate: 0.001, source: 'default' });
    expect(() => simSpotTakerFee('gate', {})).toThrow(/no spot market/);
  });
});
