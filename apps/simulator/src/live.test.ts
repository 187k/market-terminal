import { describe, expect, it } from 'vitest';
import { expensiveFunding, LiveValues, valueNow } from './live.js';
import { quotesOf, type Quotes } from './quotes.js';
import { BTC, FEE, HOUR, kit, T0, viewOf, type Venue } from './test-kit.js';

const fee = () => FEE;
const quotes = (...v: Venue[]): Quotes => quotesOf(viewOf(v, T0));

async function opened(venue: Venue = { ...BTC, half: 0.1 }) {
  const k = await kit([venue]);
  await k.intent();
  await k.step();
  return k.trade().trade;
}

describe('valueNow', () => {
  it('values a long at the bid, with both fees and the booked funding', async () => {
    const t = await opened();
    t.funding = 150_000_000n; // $1.50
    const qty = t.legs[0]!.qty;
    const v = valueNow(t, quotes({ ...BTC, price: 103, half: 0.1 }), null, fee, T0)!;
    const gross = qty * (102.9 - 100.1);
    const fees = qty * 100.1 * FEE + qty * 102.9 * FEE;
    expect(v.price).toEqual({ last: 103, bid: 102.9, ask: 103.1, at: T0 });
    expect(v.pnl!.gross).toBeCloseTo(gross, 6);
    expect(v.pnl!.fees).toBeCloseTo(fees, 6);
    expect(v.pnl!.net).toBeCloseTo(gross - fees + 1.5, 6);
    expect(v.exits).toEqual([{ price: 102.9, fx: 1, feeRate: FEE }]);
  });

  it('values a short at the ask', async () => {
    const t = await opened();
    t.legs[0]!.side = -1;
    const v = valueNow(t, quotes({ ...BTC, price: 103, half: 0.1 }), null, fee, T0)!;
    expect(v.exits[0]!.price).toBe(103.1);
    expect(v.pnl!.gross).toBeLessThan(0);
  });

  it('converts a USDC leg at the live rate and gives no value without one', async () => {
    const t = await opened();
    t.legs[0]!.quote = 'USDC';
    const q = quotes({ ...BTC, price: 103, half: 0.1 });
    expect(valueNow(t, q, null, fee, T0)).toBeNull();
    expect(valueNow(t, q, { rate: 0.99, ts: T0 } as never, fee, T0)!.exits[0]!.fx).toBe(0.99);
  });
});

describe('LiveValues', () => {
  it('keeps the last value with its old time when a price is missing, and forgets closed trades', async () => {
    const t = await opened();
    const live = new LiveValues();
    const first = live.update([t], quotes(BTC), null, fee, T0);
    const later = live.update([t], quotes({ ...BTC, stale: true }), null, fee, T0 + 9_000);
    expect(later.ts).toBe(T0 + 9_000);
    expect(later.values[t.id]).toEqual(first.values[t.id]);
    expect(later.values[t.id]!.pnl!.at).toBe(T0);
    expect(live.update([], quotes(BTC), null, fee, T0).values).toEqual({});
  });

  it('has no value for a position that never had a fresh price', async () => {
    const t = await opened();
    expect(new LiveValues().update([t], new Map(), null, fee, T0)).toEqual({
      ts: T0,
      values: {},
      expensive: null,
    });
  });
});

describe('expensiveFunding', () => {
  it('counts coins, not contracts, and names the next settlement', () => {
    const q = new Map(quotes(BTC, { ...BTC, exchange: 'okx', symbol: 'BTC-OKX' }));
    const rows = [...q].map(([key, x], i): [string, typeof x] => [
      key,
      { ...x, fundingRate: -0.002, nextFundingTime: T0 + (i + 1) * HOUR },
    ]);
    expect(expensiveFunding(new Map(rows))).toEqual({ coins: 1, nextSettlementAt: T0 + HOUR });
    expect(expensiveFunding(q)).toEqual({ coins: 0, nextSettlementAt: null });
  });
});
