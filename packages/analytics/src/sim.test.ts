import { describe, expect, it } from 'vitest';
import {
  assumedMaintenanceRate,
  isolatedBankruptcyPrice,
  fillFeeUsd,
  fillSlippageUsd,
  fundingUsd,
  isLiquidated,
  legGrossUsd,
  levelFromPct,
  levelHit,
  isolatedLiquidationPrice,
  missingMinutes,
  moneyText,
  openLegPnlUsd,
  parseMoney,
  replayGap,
  settlementTimes,
  sizeFor,
  takerFill,
  toMoney,
  tradeNet,
} from './sim.js';

const M = 60_000;

describe('money', () => {
  it('round-trips through the stored text and sums exactly', () => {
    expect(moneyText(toMoney(0.1) + toMoney(0.2))).toBe('0.30000000');
    expect(moneyText(toMoney(-0.55))).toBe('-0.55000000');
    expect(parseMoney('-12.34')).toBe(-1_234_000_000n);
    for (const v of [0, 1e-8, -1e-8, 9_999.12345678, -10_000])
      expect(parseMoney(moneyText(toMoney(v)))).toBe(toMoney(v));
    expect(() => toMoney(Number.NaN)).toThrow();
    expect(() => parseMoney('1e5')).toThrow();
  });
  it('nets price result, fees and funding', () => {
    expect(tradeNet(toMoney(10), toMoney(1.1), toMoney(-0.4))).toBe(toMoney(8.5));
  });
});

describe('sizeFor', () => {
  it('rounds down to the order step in base units and applies the multiplier', () => {
    // 1000PEPE at 0.0101 per contract = 0.0000101 per PEPE; step 100 contracts.
    const r = sizeFor({
      notionalUsd: 1000,
      price: 0.0000101,
      fx: 1,
      multiplier: 1000,
      lot: { qtyStep: 100 },
    });
    // 99,009.9 contracts → 99,000 contracts = 99,000,000 PEPE.
    expect(r).toEqual({ ok: true, qty: 99_000_000, stepKnown: true });
  });
  it('does not lose a step to floating point', () => {
    const r = sizeFor({ notionalUsd: 30, price: 100, fx: 1, multiplier: 1, lot: { qtyStep: 0.1 } });
    expect(r).toMatchObject({ ok: true, qty: 0.3 });
  });
  it('converts USDC notionals and caps at the other leg', () => {
    const r = sizeFor({ notionalUsd: 1000, price: 10, fx: 1.25, multiplier: 1, lot: {} });
    expect(r).toEqual({ ok: true, qty: 80, stepKnown: false });
    expect(
      sizeFor({ notionalUsd: 1000, price: 10, fx: 1, multiplier: 1, lot: { qtyStep: 1 }, maxQty: 42.7 }),
    ).toMatchObject({ qty: 42 });
  });
  it('refuses orders below the exchange minimum', () => {
    const lot = { qtyStep: 1, minQty: 5, minNotional: 50 };
    expect(sizeFor({ notionalUsd: 40, price: 10, fx: 1, multiplier: 1, lot })).toEqual({
      ok: false,
      reason: 'below_minimum',
    });
    expect(sizeFor({ notionalUsd: 0.5, price: 10, fx: 1, multiplier: 1, lot: { qtyStep: 1 } }).ok).toBe(
      false,
    );
    expect(sizeFor({ notionalUsd: 100, price: 0, fx: 1, multiplier: 1, lot: {} })).toEqual({
      ok: false,
      reason: 'no_price',
    });
  });
});

describe('takerFill', () => {
  const book = {
    bids: [
      [99, 5],
      [98, 100],
    ] as [number, number][],
    asks: [
      [101, 5],
      [103, 100],
    ] as [number, number][],
  };
  it('walks the book and measures slippage against the mid', () => {
    const buy = takerFill({ side: 1, qty: 10, multiplier: 1, book, top: null });
    expect(buy).toMatchObject({ ok: true, price: 102, mid: 100, source: 'book' });
    if (buy.ok) {
      expect(buy.slippagePct).toBeCloseTo(2, 10);
      expect(buy.levels).toEqual([
        [101, 5],
        [103, 5],
      ]);
    }
    const sell = takerFill({ side: -1, qty: 5, multiplier: 1, book, top: null });
    if (!sell.ok) throw new Error('expected a fill');
    expect(sell.price).toBe(99);
    expect(sell.slippagePct).toBeCloseTo(1, 10);
  });
  it('works per asset unit on multiplied contracts', () => {
    // 5,000 coins = 5 contracts of 1000.
    expect(takerFill({ side: 1, qty: 5_000, multiplier: 1000, book, top: null })).toMatchObject({
      price: 0.101,
      mid: 0.1,
    });
  });
  it('cancels when the visible book does not hold the size', () => {
    expect(takerFill({ side: 1, qty: 200, multiplier: 1, book, top: null })).toEqual({
      ok: false,
      reason: 'too_thin',
    });
  });
  it('uses the best level only when it covers the whole size', () => {
    const top = { bid: 99, ask: 101, bidSize: 4, askSize: 10 };
    expect(takerFill({ side: 1, qty: 10, multiplier: 1, book: null, top })).toMatchObject({
      ok: true,
      price: 101,
      source: 'top_of_book',
    });
    expect(takerFill({ side: -1, qty: 10, multiplier: 1, book: null, top })).toEqual({
      ok: false,
      reason: 'no_book',
    });
    expect(takerFill({ side: 1, qty: 1, multiplier: 1, book: null, top: { ...top, askSize: null } })).toEqual(
      { ok: false, reason: 'no_book' },
    );
    expect(takerFill({ side: 1, qty: 1, multiplier: 1, book: null, top: null })).toEqual({
      ok: false,
      reason: 'no_book',
    });
  });
  it('treats an empty or crossed book as no book', () => {
    expect(
      takerFill({ side: 1, qty: 1, multiplier: 1, book: { bids: [], asks: [[101, 5]] }, top: null }),
    ).toEqual({ ok: false, reason: 'no_book' });
    expect(
      takerFill({ side: 1, qty: 1, multiplier: 1, book: { bids: [[102, 5]], asks: [[101, 5]] }, top: null }),
    ).toEqual({ ok: false, reason: 'no_book' });
  });
});

describe('results', () => {
  it('long, short and a pair', () => {
    expect(legGrossUsd(1, 10, 100, 103, 1)).toBe(30);
    expect(legGrossUsd(-1, 10, 100, 103, 1)).toBe(-30);
    // Pair: long 100 → 104, short 101 → 104: the 1 gap closed.
    expect(legGrossUsd(1, 10, 100, 104, 1) + legGrossUsd(-1, 10, 101, 104, 1)).toBe(10);
  });
  it('converts a USDC leg at the rate of the exit', () => {
    expect(legGrossUsd(1, 10, 100, 110, 0.99)).toBeCloseTo(99, 10);
    expect(fillFeeUsd(10, 100, 0.99, 0.0005)).toBeCloseTo(0.495, 10);
  });
  it('slippage is a cost on both sides', () => {
    expect(fillSlippageUsd(1, 10, 101, 100, 1)).toBe(10);
    expect(fillSlippageUsd(-1, 10, 99, 100, 1)).toBe(10);
  });
  it('funding of both signs and both sides, with the multiplier', () => {
    expect(fundingUsd(1, 10, 1, 0.001, 100, 1)).toBeCloseTo(-1, 10); // a long pays a positive rate
    expect(fundingUsd(-1, 10, 1, 0.001, 100, 1)).toBeCloseTo(1, 10);
    expect(fundingUsd(1, 10, 1, -0.001, 100, 1)).toBeCloseTo(1, 10);
    expect(fundingUsd(-1, 10_000, 1000, 0.001, 100, 1)).toBeCloseTo(1, 10);
    expect(Object.is(fundingUsd(1, 10, 1, 0, 100, 1), 0)).toBe(true);
  });
  it('open P&L closes a long at the bid and a short at the ask, exit fee included', () => {
    const q = { qty: 10, entry: 100, bid: 101, ask: 102, fx: 1, feeRate: 0.001 };
    expect(openLegPnlUsd({ ...q, side: 1 })).toBeCloseTo(10 - 1.01, 10);
    expect(openLegPnlUsd({ ...q, side: -1 })).toBeCloseTo(-20 - 1.02, 10);
  });
});

describe('liquidation', () => {
  const long = { side: 1 as const, qty: 10, entry: 100, margin: 1000 / 3, feeRate: 0.0005 };
  it('leaves exactly maintenance margin and fee at the liquidation price', () => {
    for (const leg of [long, { ...long, side: -1 as const }]) {
      const p = isolatedLiquidationPrice({ ...leg, maintenanceRate: 0.02 });
      const equity = leg.margin + legGrossUsd(leg.side, leg.qty, leg.entry, p, 1);
      expect(equity).toBeCloseTo(leg.qty * p * (0.02 + 0.0005), 8);
      expect(isLiquidated(leg.side, p, p)).toBe(true);
      expect(isLiquidated(leg.side, 100, p)).toBe(false);
    }
  });
  it('the most a leg loses is its margin', () => {
    for (const leg of [long, { ...long, side: -1 as const }]) {
      const p = isolatedBankruptcyPrice(leg);
      expect(
        legGrossUsd(leg.side, leg.qty, leg.entry, p, 1) - fillFeeUsd(leg.qty, p, 1, leg.feeRate),
      ).toBeCloseTo(-leg.margin, 8);
    }
  });
  it('funding paid brings liquidation closer', () => {
    const a = isolatedLiquidationPrice({ ...long, maintenanceRate: 0.02 });
    expect(
      isolatedLiquidationPrice({ ...long, margin: long.margin - 50, maintenanceRate: 0.02 }),
    ).toBeGreaterThan(a);
  });
  it('assumes more maintenance margin than exchanges ask for', () => {
    expect(assumedMaintenanceRate(125)).toBe(0.01);
    expect(assumedMaintenanceRate(20)).toBe(0.05);
    expect(assumedMaintenanceRate(null)).toBe(0.1);
  });
});

describe('stops and targets', () => {
  it('places levels on the right side of the entry', () => {
    expect(levelFromPct('stop', 1, 100, 2)).toBeCloseTo(98, 10);
    expect(levelFromPct('stop', -1, 100, 2)).toBeCloseTo(102, 10);
    expect(levelFromPct('target', 1, 100, 2)).toBeCloseTo(102, 10);
    expect(levelFromPct('target', -1, 100, 2)).toBeCloseTo(98, 10);
  });
  it('the stop wins when both are reached', () => {
    expect(levelHit(1, 97, 103, 98, 102)).toBe('stop');
    expect(levelHit(-1, 97, 103, 102, 98)).toBe('stop');
    expect(levelHit(1, 99, 103, 98, 102)).toBe('target');
    expect(levelHit(1, 99, 101, 98, 102)).toBeNull();
    expect(levelHit(1, 1, 1000, null, null)).toBeNull();
  });
});

describe('replayGap', () => {
  const base = {
    side: 1 as const,
    stop: 95,
    target: 110,
    expiresAt: null,
    liqPrice: 70,
    bankruptcy: 67,
    entrySlippagePct: 0.1,
  };
  const c = (i: number, low: number, high: number) => ({ openTime: i * M, low, high });
  it('fills a stop at the worst price of its minute', () => {
    expect(replayGap([c(1, 92, 101), c(0, 99, 101)], base)).toEqual({ reason: 'stop', at: 2 * M, price: 92 });
  });
  it('a minute with stop and target is a stop', () => {
    expect(replayGap([c(0, 94, 120)], base)).toMatchObject({ reason: 'stop', price: 94 });
  });
  it('a target fills at its price less the entry slippage', () => {
    expect(replayGap([c(0, 99, 120)], base)!.price).toBeCloseTo(110 * 0.999, 10);
    expect(
      replayGap([c(0, 85, 101)], {
        ...base,
        side: -1,
        stop: 105,
        target: 90,
        liqPrice: 130,
        bankruptcy: 133,
      })!.price,
    ).toBeCloseTo(90 * 1.001, 10);
  });
  it('caps the loss at the margin', () => {
    expect(replayGap([c(0, 10, 101)], base)).toMatchObject({ reason: 'stop', price: 67 });
    expect(replayGap([c(0, 60, 101)], { ...base, stop: null })).toMatchObject({
      reason: 'liquidation',
      price: 67,
    });
  });
  it('closes at the worst price of the minute the time limit falls in', () => {
    const r = replayGap([c(0, 99, 101), c(1, 97, 111)], { ...base, expiresAt: M + 30_000 });
    expect(r).toEqual({ reason: 'time', at: M + 30_000, price: 97 });
  });
  it('returns null when nothing was reached', () => {
    expect(replayGap([c(0, 99, 101)], base)).toBeNull();
  });
  it('counts minutes without a candle', () => {
    expect(missingMinutes([{ openTime: 0 }, { openTime: 2 * M }], 30_000, 3 * M + 5)).toBe(2);
  });
});

describe('settlementTimes', () => {
  const H = 3_600_000;
  it('lists the settlements inside the holding period only', () => {
    expect(settlementTimes(8 * H, 8, 1 * H, 24 * H)).toEqual([8 * H, 16 * H, 24 * H]);
    // At the moment of entry the settlement has already happened.
    expect(settlementTimes(8 * H, 8, 8 * H, 10 * H)).toEqual([]);
    expect(settlementTimes(8 * H, 0, 0, 10 * H)).toEqual([]);
  });
});
