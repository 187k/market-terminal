import { describe, expect, it } from 'vitest';
import {
  carryCosts,
  carryFunding,
  carryHorizonEnd,
  carryNetPct,
  settlementsUntil,
  type CarryLeg,
} from './carry.js';
import {
  cascadeExhausted,
  liqScale,
  liquidationTotals,
  perMinute,
  pushesPrice,
  type LiqEvent,
} from './cascade.js';
import { firstAbove, logBaseline, logZ, timesNormal } from './activity.js';
import { crowdedSide, latestZ, shareDivergence } from './crowd.js';

const H = 3_600_000;
const NOW = 1_800_000_000_000;

describe('carry', () => {
  it('counts each leg’s settlements on its own schedule', () => {
    expect(settlementsUntil(NOW + H, 1, NOW, NOW + 8 * H)).toBe(8);
    expect(settlementsUntil(NOW + 2 * H, 8, NOW, NOW + 8 * H)).toBe(1);
    expect(settlementsUntil(NOW + 9 * H, 8, NOW, NOW + 8 * H)).toBe(0);
    // A stale next-funding time moves on by whole intervals.
    expect(settlementsUntil(NOW - H, 4, NOW, NOW + 4 * H)).toBe(1);
  });

  const long: CarryLeg = { rate: -0.0001, intervalHours: 1, nextFundingTime: NOW + 0.5 * H, persistence: 1 };
  const short: CarryLeg = { rate: 0.0008, intervalHours: 8, nextFundingTime: NOW + 2 * H, persistence: 0.5 };

  it('ends a horizon at the k-th settlement of the slower leg', () => {
    expect(carryHorizonEnd(long, short, 1, NOW)).toBe(NOW + 2 * H);
    expect(carryHorizonEnd(long, short, 3, NOW)).toBe(NOW + 18 * H);
  });

  it('adds funding received on the short leg and received / paid on the long leg', () => {
    const end = carryHorizonEnd(long, short, 3, NOW);
    const f = carryFunding(long, short, NOW, end);
    expect(f.settlementsShort).toBe(3);
    expect(f.settlementsLong).toBe(18);
    // Short receives 0.08 % × 3; the long leg's negative rate is received too: 0.01 % × 18.
    expect(f.ifHeldPct).toBeCloseTo(0.24 + 0.18, 9);
    // Short: next at the live rate, two more at half weight; long: persistence 1.
    expect(f.expectedPct).toBeCloseTo(0.08 * (1 + 2 * 0.5) + 0.18, 9);
    expect(f.persistenceKnown).toBe(true);
  });

  it('counts only the next favourable settlement of a leg without settlement history', () => {
    const f = carryFunding(long, { ...short, persistence: null }, NOW, carryHorizonEnd(long, short, 3, NOW));
    expect(f.expectedPct).toBeCloseTo(0.08 + 0.18, 9);
    expect(f.persistenceKnown).toBe(false);
  });

  it('never lets missing history hide payments that go against the position', () => {
    // Long Hyperliquid receives (negative rate, hourly); short OKX pays (negative rate, 4-hourly).
    const recv: CarryLeg = {
      rate: -0.0004,
      intervalHours: 1,
      nextFundingTime: NOW + 0.5 * H,
      persistence: 1,
    };
    const pay: CarryLeg = {
      rate: -0.0006,
      intervalHours: 4,
      nextFundingTime: NOW + 0.5 * H,
      persistence: null,
    };
    const end = carryHorizonEnd(recv, pay, 9, NOW);
    const f = carryFunding(recv, pay, NOW, end);
    expect(f.settlementsShort).toBe(9);
    // All nine OKX payments count; nothing is better than "if rates hold".
    expect(f.expectedPct).toBeCloseTo(f.ifHeldPct, 9);
    expect(f.expectedPct).toBeCloseTo((0.0004 * f.settlementsLong - 0.0006 * 9) * 100, 9);
    // With low persistence on the receiving leg the figure only gets smaller.
    expect(carryFunding({ ...recv, persistence: 0.5 }, pay, NOW, end).expectedPct).toBeLessThan(f.ifHeldPct);
  });

  it('charges the round trip through both books and four fees; a price gap is not profit', () => {
    const c = carryCosts({
      longAsk: 100.05,
      longBid: 99.95,
      shortAsk: 101.05,
      shortBid: 100.95,
      longFee: 0.0005,
      shortFee: 0.0005,
    })!;
    expect(c.entryPct).toBeCloseTo(((100.95 - 100.05) / 100.05) * 100, 9);
    expect(c.exitPct).toBeCloseTo(((99.95 - 101.05) / 100.05) * 100, 9);
    // Entry gain from the 1 % gap is given back on exit: what stays is the two spreads.
    expect(c.entryPct + c.exitPct).toBeCloseTo((-0.2 / 100.05) * 100, 9);
    expect(c.feesPct).toBeCloseTo(0.2, 12);
    expect(carryNetPct(0.5, c)).toBeCloseTo(0.5 - 0.2 + c.entryPct + c.exitPct, 12);
    expect(
      carryCosts({ longAsk: 0, longBid: 1, shortAsk: 1, shortBid: 1, longFee: 0, shortFee: 0 }),
    ).toBeNull();
  });
});

describe('cascade', () => {
  const ev = (ts: number, exchange: string, side: 'long' | 'short', notional: number): LiqEvent => ({
    ts,
    exchange,
    side,
    notional,
  });
  const events = [
    ev(0, 'bybit', 'long', 100),
    ev(30_000, 'binance', 'long', 50),
    ev(70_000, 'bybit', 'short', 20),
    ev(200_000, 'gate', 'long', 5),
  ];

  it('sums by side and exchange within the window', () => {
    const t = liquidationTotals(events, 0, 120_000);
    expect(t).toMatchObject({ long: 150, short: 20, count: 3 });
    expect(t.byExchange.get('bybit')).toEqual({ long: 100, short: 20, count: 2 });
    expect(perMinute(events, 'long', 0, 240_000)).toEqual([150, 0, 0, 5]);
  });

  it('scales on log10(1 + USD) and knows which way each side pushes the price', () => {
    expect(liqScale(999)).toBeCloseTo(3, 12);
    expect(liqScale(-5)).toBe(0);
    expect(pushesPrice('long')).toBe(-1);
    expect(pushesPrice('short')).toBe(1);
  });

  it('calls a cascade exhausted only when liquidations stopped and the price is stable', () => {
    const base = { peakPerMinute: 1_000_000, ratio: 0.2, stableMovePct: 0.3 };
    expect(cascadeExhausted({ ...base, recentPerMinute: [50_000, 0], recentMovePct: 0.1 })).toBe(true);
    expect(cascadeExhausted({ ...base, recentPerMinute: [300_000, 0], recentMovePct: 0.1 })).toBe(false);
    expect(cascadeExhausted({ ...base, recentPerMinute: [0, 0], recentMovePct: -0.8 })).toBe(false);
    expect(cascadeExhausted({ ...base, recentPerMinute: [0, 0], recentMovePct: null })).toBe(false);
  });
});

describe('activity', () => {
  it('compares on a log scale and reports times normal', () => {
    const sample = [100, 120, 80, 110, 90, 100, 105, 95];
    const b = logBaseline([...sample, 0, -1]);
    expect(b.n).toBe(8);
    expect(b.median).toBe(100);
    const z = logZ(1_000, b, 5)!;
    expect(z.available && z.z).toBeGreaterThan(10);
    expect(logZ(0, b, 5)).toBeNull();
    expect(logZ(1_000, b, 20)).toEqual({ available: false, reason: 'warming_up' });
    expect(timesNormal(300, b.median)).toBe(3);
    expect(timesNormal(300, null)).toBeNull();
  });

  it('finds the first minute above a multiple of normal', () => {
    const m = [10, 12, 45, 80].map((value, i) => ({ openTime: i * 60_000, value }));
    expect(firstAbove(m, 10, 3)).toBe(120_000);
    expect(firstAbove(m, 10, 10)).toBeNull();
    expect(firstAbove(m, null, 3)).toBeNull();
  });
});

describe('crowd', () => {
  it('z-scores the newest value against the earlier ones only', () => {
    const z = latestZ([0.5, 0.52, 0.48, 0.51, 0.49, 0.5, 0.7], 5);
    expect(z.available && z.z).toBeGreaterThan(10);
    expect(latestZ([0.5, 0.7], 5)).toEqual({ available: false, reason: 'warming_up' });
  });

  it('aligns top traders with all accounts by time', () => {
    const d = shareDivergence(
      [
        { ts: 1, longShare: 0.7 },
        { ts: 2, longShare: 0.6 },
      ],
      [
        { ts: 2, longShare: 0.4 },
        { ts: 3, longShare: 0.5 },
      ],
    );
    expect(d).toHaveLength(1);
    expect(d[0]!.ts).toBe(2);
    expect(d[0]!.value).toBeCloseTo(0.2, 12);
  });

  it('needs funding the same way and rising OI for a crowded side', () => {
    const base = { zThreshold: 3, minFunding24h: 0.0003, minOiRisePct: 1 };
    expect(crowdedSide({ ...base, z: 4, funding24h: 0.001, oiChangePct: 2 })).toBe('long');
    expect(crowdedSide({ ...base, z: -4, funding24h: -0.001, oiChangePct: 2 })).toBe('short');
    expect(crowdedSide({ ...base, z: 4, funding24h: -0.001, oiChangePct: 2 })).toBeNull();
    expect(crowdedSide({ ...base, z: 4, funding24h: 0.001, oiChangePct: 0.5 })).toBeNull();
    expect(crowdedSide({ ...base, z: 4, funding24h: null, oiChangePct: 2 })).toBeNull();
  });
});
