import { describe, expect, it } from 'vitest';
import { moneyNumber } from '@mip/analytics';
import { BTC, FEE, HOUR, kit, MIN, SEC, T0, type Kit, type Venue } from './test-kit.js';

const usd = (m: bigint) => moneyNumber(m);
const reasons = (k: Kit) => [...k.store.intents.values()].map((i) => [i.status, i.reason]);
/** The ledger's rule: balance = start + results − fees + funding, to the last digit. */
function checkLedger(k: Kit) {
  let sum = 10_000n * 100_000_000n;
  for (const { trade, closing } of k.store.trades.values()) {
    sum -= trade.legs.reduce((n, l) => n + l.open.fee, 0n);
    if (closing) sum += closing.gross - closing.closeFees;
    for (const f of k.store.funding)
      if (f.booking && trade.legs.some((l) => l.id === f.legId)) sum += f.booking.amount;
  }
  expect(k.store.balances.get(1)).toBe(sum);
  expect(k.broker.balance(1)).toBe(sum);
}
const candles = (from: number, n: number, low: number, high: number) =>
  Array.from({ length: n }, (_, i) => ({ openTime: Math.floor(from / MIN) * MIN + i * MIN, low, high }));

describe('entries', () => {
  it('buys at the book price at the moment of execution, not at the signal price', async () => {
    const k = await kit();
    await k.intent({}, { plannedAt: k.now + 30 * SEC });
    await k.run(29 * SEC);
    expect(k.store.trades.size).toBe(0);
    k.set({ price: 102 });
    await k.step();
    const { trade } = k.trade();
    expect(trade.openedAt).toBe(T0 + 30 * SEC);
    expect(trade.legs[0]!.open).toMatchObject({ price: 102, source: 'book' });
    expect(usd(trade.notional)).toBeCloseTo(1_000, 6);
    expect(usd(trade.fees)).toBeCloseTo(1_000 * FEE, 6);
    checkLedger(k);
  });

  it('leverage sets the margin, not the size', async () => {
    const k = await kit();
    await k.intent();
    await k.step();
    const leg = k.trade().trade.legs[0]!;
    expect(leg.leverage).toBe(3);
    expect(usd(leg.margin)).toBeCloseTo(1_000 / 3, 6);
  });

  it('a repeated opportunity never opens a second trade, also after a restart', async () => {
    const k = await kit();
    expect(await k.intent({}, { dedupeKey: 'same' })).toBe(1);
    expect(await k.intent({}, { dedupeKey: 'same' })).toBe(0);
    await k.step();
    await k.restart();
    expect(await k.intent({}, { dedupeKey: 'same' })).toBe(0);
    await k.step();
    expect(k.store.trades.size).toBe(1);
  });

  it('allows one trade per coin and five per account, the strongest first', async () => {
    const venues: Venue[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((asset) => ({
      ...BTC,
      symbol: asset,
      asset,
    }));
    const k = await kit(venues);
    for (const [i, v] of venues.entries())
      await k.intent(
        { legs: [{ exchange: 'bybit', symbol: v.symbol, side: 1, notionalUsd: 1_000 }] },
        { asset: v.asset, priority: i },
      );
    await k.step();
    const opened = [...k.store.trades.values()].map((t) => t.trade.asset).sort();
    expect(opened).toEqual(['C', 'D', 'E', 'F', 'G']);
    expect(reasons(k).filter(([, r]) => r === 'limit')).toHaveLength(2);
    await k.intent(
      { legs: [{ exchange: 'bybit', symbol: 'G', side: 1, notionalUsd: 1_000 }] },
      { asset: 'G' },
    );
    await k.step();
    expect(k.store.trades.size).toBe(5);
  });

  it('fills entries of one moment side by side and passes a free place on', async () => {
    const venues: Venue[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((asset) => ({
      ...BTC,
      symbol: asset,
      asset,
    }));
    let running = 0;
    let most = 0;
    const k = await kit(venues, {
      books: {
        async book(_e, symbol) {
          most = Math.max(most, ++running);
          await new Promise((r) => setTimeout(r, 5));
          running--;
          // The strongest one has no usable book: its place goes to the next in line.
          return symbol === 'G'
            ? { bids: [[99, 1]], asks: [[101, 1]], ts: 0 }
            : { bids: [[100, 1e9]], asks: [[100, 1e9]], ts: 0 };
        },
      },
    });
    for (const [i, v] of venues.entries())
      await k.intent(
        { legs: [{ exchange: 'bybit', symbol: v.symbol, side: 1, notionalUsd: 1_000 }] },
        { asset: v.asset, priority: i },
      );
    await k.step();
    expect(most).toBe(5);
    expect([...k.store.trades.values()].map((t) => t.trade.asset).sort()).toEqual(['B', 'C', 'D', 'E', 'F']);
    expect(reasons(k).map(([, r]) => r)).toEqual(['limit', null, null, null, null, null, 'too_thin']);
    checkLedger(k);
  });

  it('skips stale prices, a missing book and a thin book, each with its reason', async () => {
    const stale = await kit([{ ...BTC, stale: true }]);
    await stale.intent();
    await stale.step();
    expect(reasons(stale)).toEqual([['skipped', 'stale']]);

    const none = await kit([{ ...BTC, size: 1 }]);
    none.books.set('bybit:BTCUSDT', null);
    await none.intent();
    await none.step();
    expect(reasons(none)).toEqual([['skipped', 'no_book']]);

    const thin = await kit();
    thin.books.set('bybit:BTCUSDT', { bids: [[99.9, 1]], asks: [[100.1, 1]], ts: 0 });
    await thin.intent();
    await thin.step();
    expect(reasons(thin)).toEqual([['skipped', 'too_thin']]);

    const slip = await kit();
    slip.books.set('bybit:BTCUSDT', { bids: [[99.6, 1e6]], asks: [[100.4, 1e6]], ts: 0 });
    await slip.intent();
    await slip.step();
    expect(reasons(slip)).toEqual([['skipped', 'too_thin']]);
  });

  it('falls back to the best level when it covers the size, and marks the trade', async () => {
    const k = await kit();
    k.books.set('bybit:BTCUSDT', null);
    await k.intent();
    await k.step();
    expect(k.trade().trade.legs[0]!.open.source).toBe('top_of_book');
    expect([...k.trade().trade.flags]).toContain('top_of_book');
  });

  it('marks trades on assumed fees', async () => {
    const k = await kit([BTC], { fees: { taker: () => ({ rate: FEE, source: 'default' }) } });
    await k.intent();
    await k.step();
    expect([...k.trade().trade.flags]).toContain('feesAssumed');
  });

  it('cancels when the signal ended, or the price passed the stop or target meanwhile', async () => {
    const k = await kit();
    k.store.ended.push({ key: 'crowd:a', at: T0 + 10 * SEC });
    await k.intent({ cancelOnEnd: { scanner: 'crowd', findingKey: 'a' } }, { plannedAt: T0 + 30 * SEC });
    await k.intent(
      { refPrice: 100, stop: { kind: 'pct', pct: 2 } },
      { plannedAt: T0 + 30 * SEC, asset: 'B' },
    );
    await k.intent(
      {
        target: { kind: 'price', price: 97 },
        legs: [{ exchange: 'bybit', symbol: 'BTCUSDT', side: -1, notionalUsd: 1_000 }],
      },
      { plannedAt: T0 + 30 * SEC, asset: 'C' },
    );
    k.set({ price: 96 });
    await k.run(31 * SEC);
    expect(reasons(k)).toEqual([
      ['skipped', 'rule'],
      ['skipped', 'rule'],
      ['skipped', 'rule'],
    ]);
    expect([...k.store.intents.values()].map((i) => i.detail)).toEqual([
      'the signal ended before the entry',
      'the price passed the stop before the entry',
      'the price passed the target before the entry',
    ]);
  });

  it('an entry more than a minute late was missed', async () => {
    const k = await kit();
    await k.intent({}, { plannedAt: T0 + 30 * SEC });
    await k.restart();
    await k.step(30 * SEC + 61 * SEC);
    expect(reasons(k)).toEqual([['skipped', 'missed']]);
  });

  it('tries again after a database error', async () => {
    const k = await kit();
    k.store.failNext = 'open';
    await k.intent();
    await k.step();
    expect(k.store.trades.size).toBe(0);
    await k.step();
    expect(k.store.trades.size).toBe(1);
    checkLedger(k);
  });

  it('respects the exchange order step', async () => {
    const k = await kit([{ ...BTC, price: 300, instrument: { qtyStep: 1 } }]);
    await k.intent();
    await k.step();
    expect(k.trade().trade.legs[0]!.qty).toBe(3);
    expect([...k.trade().trade.flags]).not.toContain('lotUnknown');
  });
});

describe('exits', () => {
  it('long and short results after both fees', async () => {
    for (const side of [1, -1] as const) {
      const k = await kit();
      await k.intent({
        legs: [{ exchange: 'bybit', symbol: 'BTCUSDT', side, notionalUsd: 1_000 }],
        holdMs: 10 * SEC,
      });
      await k.step();
      k.set({ price: 110 });
      await k.run(11 * SEC);
      const { closing } = k.trade();
      expect(closing!.reason).toBe('time');
      expect(usd(closing!.gross)).toBeCloseTo(side * 100, 6);
      expect(usd(k.store.balances.get(1)!)).toBeCloseTo(10_000 + side * 100 - 0.5 - 0.55, 6);
      checkLedger(k);
    }
  });

  it('a stop fills at the book after a price jump, not at the stop price', async () => {
    const k = await kit();
    await k.intent({ stop: { kind: 'pct', pct: 2 }, target: { kind: 'pct', pct: 5 } });
    await k.step();
    k.set({ price: 90, half: 0.1 });
    await k.step();
    const { closing } = k.trade();
    expect(closing).toMatchObject({ reason: 'stop', at: k.now });
    expect(closing!.fills[0]!.price).toBeCloseTo(89.9, 10);
    expect(k.trade().trade.maePct).toBeCloseTo(-10, 6);
    checkLedger(k);
  });

  it('takes the target', async () => {
    const k = await kit();
    await k.intent({ target: { kind: 'price', price: 103 } });
    await k.step();
    k.set({ price: 104 });
    await k.step();
    expect(k.trade().closing!.reason).toBe('target');
  });

  it('liquidates on the mark price and loses exactly the margin', async () => {
    const k = await kit([{ ...BTC, maxLeverage: 50 }]);
    await k.intent();
    await k.step();
    // The last price has not moved: only the mark counts.
    k.set({ mark: 68 });
    await k.step();
    const { trade, closing } = k.trade();
    expect(closing!.reason).toBe('liquidation');
    expect(usd(closing!.gross - closing!.closeFees)).toBeCloseTo(-usd(trade.legs[0]!.margin), 5);
    checkLedger(k);
  });

  it('retries without a usable book and gives up as failed after 15 minutes', async () => {
    const k = await kit();
    await k.intent({ holdMs: 5 * SEC });
    await k.step();
    k.books.set('bybit:BTCUSDT', null);
    k.set({ size: 0.001 });
    await k.run(MIN);
    expect(k.trade().status).toBe('open');
    k.books.delete('bybit:BTCUSDT');
    await k.run(15 * SEC);
    expect(k.trade().status).toBe('closed');
    expect([...k.trade().trade.flags]).toContain('late_exit');

    await k.intent({ holdMs: 5 * SEC });
    await k.step();
    k.books.set('bybit:BTCUSDT', null);
    await k.run(16 * MIN);
    expect(k.trade().status).toBe('failed');
    expect(k.trade().detail).toMatch(/no usable order book/);
    // The coin is free again.
    k.books.delete('bybit:BTCUSDT');
    await k.intent();
    await k.step();
    expect(k.trade().status).toBe('open');
  });

  it('fails when prices never come back after the exit was due', async () => {
    const k = await kit();
    await k.intent({ holdMs: 5 * SEC });
    await k.step();
    k.books.set('bybit:BTCUSDT', null);
    k.set({ size: 0.001 });
    await k.run(10 * SEC);
    k.set({ stale: true });
    await k.run(16 * MIN);
    expect(k.trade().status).toBe('failed');
  });

  it('closing twice after a lost answer changes the balance once', async () => {
    const k = await kit();
    await k.intent({ holdMs: 5 * SEC });
    await k.step();
    k.store.failNext = 'close';
    await k.run(10 * SEC);
    expect(k.trade().status).toBe('closed');
    checkLedger(k);
  });

  it("uses the variant's own exit rule", async () => {
    const k = await kit([BTC], {
      exitRule: () => (_t, q) => (q.get('bybit:BTCUSDT')!.last > 101 ? { detail: 'gap closed' } : null),
    });
    await k.intent();
    await k.run(3 * SEC);
    expect(k.trade().status).toBe('open');
    k.set({ price: 102 });
    await k.step();
    expect(k.trade().closing).toMatchObject({ reason: 'strategy', detail: 'gap closed' });
  });
});

describe('two legs', () => {
  const pair: Venue[] = [
    { ...BTC, exchange: 'bybit', symbol: 'PEPE1000', asset: 'PEPE', price: 100, multiplier: 1000 },
    { ...BTC, exchange: 'hyperliquid', symbol: 'PEPE', asset: 'PEPE', price: 0.1, quote: 'USDC' },
  ];
  const legs = [
    { exchange: 'bybit' as const, symbol: 'PEPE1000', side: 1 as const, notionalUsd: 1_000 },
    { exchange: 'hyperliquid' as const, symbol: 'PEPE', side: -1 as const, notionalUsd: 1_000 },
  ];
  const usdc = (now: number, rate = 1) => ({ rate, bid: null, ask: null, ts: now, source: 'test' });

  it('holds the same number of coins across multipliers and converts USDC', async () => {
    const k = await kit(pair);
    k.rate = usdc(T0, 1.25);
    await k.intent({ legs, holdMs: 10 * SEC }, { asset: 'PEPE' });
    await k.step();
    const { trade } = k.trade();
    // The USDC leg is dearer in USDT, so its size limits both.
    expect(trade.legs.map((l) => l.qty)).toEqual([8_000, 8_000]);
    expect(trade.legs.map((l) => l.leverage)).toEqual([2, 2]);
    expect(usd(trade.notional)).toBeCloseTo(800 + 1_000, 6);
    k.set({ price: 110 }, 0); // +0.01 per coin, long, USDT
    k.set({ price: 0.12 }, 1); // +0.02 per coin, short, USDC
    k.rate = usdc(T0, 1.2);
    await k.run(11 * SEC);
    expect(usd(k.trade().closing!.gross)).toBeCloseTo(80 - 160 * 1.2, 6);
    checkLedger(k);
  });

  it('opens nothing unless both legs can be filled', async () => {
    const k = await kit(pair);
    k.rate = usdc(T0);
    k.books.set('hyperliquid:PEPE', null);
    k.set({ size: 1 }, 1);
    await k.intent({ legs }, { asset: 'PEPE' });
    await k.step();
    expect(k.store.trades.size).toBe(0);
    expect(reasons(k)).toEqual([['skipped', 'no_book']]);
  });

  it('needs a fresh USDC rate to enter; an exit without one uses the entry rate and says so', async () => {
    const k = await kit(pair);
    await k.intent({ legs }, { asset: 'PEPE' });
    await k.step();
    expect(reasons(k)).toEqual([['skipped', 'stale']]);
    k.rate = usdc(k.now);
    await k.intent({ legs, holdMs: 5 * SEC }, { asset: 'PEPE' });
    await k.step();
    k.rate = null;
    await k.run(6 * SEC);
    expect(k.trade().status).toBe('closed');
    expect([...k.trade().trade.flags]).toContain('fxAssumed');
  });

  it('when one leg is liquidated the other closes at its book', async () => {
    const k = await kit(pair);
    k.rate = usdc(T0);
    await k.intent({ legs }, { asset: 'PEPE' });
    await k.step();
    k.set({ price: 160 }, 0);
    k.set({ price: 0.16 }, 1);
    await k.step();
    const c = k.trade().closing!;
    expect(c.reason).toBe('liquidation');
    expect(c.fills.map((f) => f.source)).toEqual(['book', 'liquidation']);
    checkLedger(k);
  });
});

describe('choice of the exchange (C4)', () => {
  const four: Venue[] = [
    { ...BTC, exchange: 'bybit', half: 0.05 },
    { ...BTC, exchange: 'okx', half: 0.02 },
    { ...BTC, exchange: 'gate', half: 0.03 },
    { ...BTC, exchange: 'mexc', half: 0.2 },
  ];
  const options = (stop = 2) =>
    four.map((v) => ({
      legs: [{ exchange: v.exchange, symbol: v.symbol, side: 1 as const, notionalUsd: 1_000 }],
      stop: { kind: 'pct' as const, pct: stop },
      target: null,
      refPrice: null,
    }));

  it('compares the real books of the best three and takes the cheapest', async () => {
    const k = await kit(four);
    // OKX looks cheapest by its best level, but its book is thin.
    k.books.set('okx:BTCUSDT', {
      bids: [[99.98, 1]],
      asks: [
        [100.02, 1],
        [100.2, 1e6],
      ],
      ts: 0,
    });
    await k.intent({ options: options() });
    await k.step();
    const { trade } = k.trade();
    expect(trade.legs[0]!.exchange).toBe('gate');
    expect(trade.stop).toBeCloseTo(100.03 * 0.98, 8);
    expect(k.requests.some((r) => r.startsWith('mexc'))).toBe(false);
    const venues = (trade as unknown as { venues: { exchange: string; costPct: number }[] }).venues;
    expect(venues.map((v) => v.exchange).sort()).toEqual(['bybit', 'gate', 'mexc', 'okx']);
  });

  it('counts the fee, skips exchanges without fresh prices, and tries the next one', async () => {
    const k = await kit(four, {
      fees: { taker: (ex) => ({ rate: ex === 'gate' ? 0.0001 : 0.0005, source: 'account' }) },
    });
    k.set({ stale: true }, 1);
    await k.intent({ options: options() });
    await k.step();
    expect(k.trade().trade.legs[0]!.exchange).toBe('gate');
    const all = await kit(four.map((v) => ({ ...v, stale: true })));
    await all.intent({ options: options() });
    await all.step();
    expect(reasons(all)).toEqual([['skipped', 'stale']]);
  });

  it('cancels waiting entries of a stopped variant and keeps its open trades', async () => {
    let on = true;
    const k = await kit([BTC], { enabled: () => on });
    await k.intent({ holdMs: MIN });
    await k.step();
    on = false;
    await k.intent({}, { asset: 'X' });
    await k.step();
    expect(reasons(k)).toEqual([
      ['opened', null],
      ['skipped', 'rule'],
    ]);
    expect(k.trade().status).toBe('open');
    await k.run(MIN);
    expect(k.trade().status).toBe('closed');
  });
});

describe('time without checks', () => {
  const stopped = { stop: { kind: 'pct' as const, pct: 5 }, target: { kind: 'pct' as const, pct: 5 } };

  it('a restart continues an open position', async () => {
    const k = await kit();
    await k.intent({ ...stopped });
    await k.run(5 * SEC);
    await k.restart();
    expect(k.broker.openTrades).toHaveLength(1);
    await k.run(20 * SEC);
    k.set({ price: 94 });
    await k.step();
    expect(k.trade().closing!.reason).toBe('stop');
    expect([...k.trade().trade.flags]).not.toContain('gap');
    checkLedger(k);
  });

  it('finds a stop that was hit while the PC slept, from the candles', async () => {
    const k = await kit();
    await k.intent({ ...stopped });
    await k.run(5 * SEC);
    const from = k.now;
    k.store.candleRows.set('bybit:BTCUSDT', [
      ...candles(from, 5, 99, 101),
      ...candles(from + 5 * MIN, 1, 93, 101),
      ...candles(from + 6 * MIN, 30, 99, 120),
    ]);
    await k.step(30 * MIN);
    const { closing, trade } = k.trade();
    // The later rise to the target does not count: the stop came first.
    expect(closing).toMatchObject({ reason: 'stop', at: T0 + 6 * MIN });
    expect(closing!.fills[0]).toMatchObject({ price: 93, source: 'candle' });
    expect([...trade.flags]).toContain('gap');
    checkLedger(k);
  });

  it('waits for the candles, then carries on when nothing was hit', async () => {
    const k = await kit();
    await k.intent({ ...stopped });
    await k.run(5 * SEC);
    const from = k.now;
    await k.step(30 * MIN);
    await k.run(MIN);
    expect(k.trade().status).toBe('open');
    k.store.candleRows.set('bybit:BTCUSDT', candles(from, 40, 97, 103));
    await k.run(30 * SEC);
    expect(k.trade().status).toBe('open');
    expect([...k.trade().trade.flags]).toContain('gap');
    expect(k.trade().trade.maePct).toBeCloseTo(-3, 6);
    k.set({ price: 106 });
    await k.step();
    expect(k.trade().closing!.reason).toBe('target');
  });

  it('an exit during the wait counts only if the gap was clean', async () => {
    for (const hitInGap of [false, true]) {
      const k = await kit();
      await k.intent({ ...stopped });
      await k.run(5 * SEC);
      const from = k.now;
      await k.step(30 * MIN);
      k.set({ price: 106 });
      await k.step();
      expect(k.trade().status).toBe('open');
      const exitAt = k.now;
      k.store.candleRows.set('bybit:BTCUSDT', candles(from, 40, hitInGap ? 90 : 99, 104));
      await k.run(30 * SEC);
      const c = k.trade().closing!;
      if (hitInGap) expect(c).toMatchObject({ reason: 'stop', fills: [{ price: 90, source: 'candle' }] });
      else expect(c).toMatchObject({ reason: 'target', at: exitAt, fills: [{ price: 106, source: 'book' }] });
      checkLedger(k);
    }
  });

  it('fails without candles, instead of guessing', async () => {
    const k = await kit();
    await k.intent({ ...stopped });
    await k.run(5 * SEC);
    await k.step(30 * MIN);
    await k.run(61 * MIN);
    expect(k.trade().status).toBe('failed');
    expect(k.trade().detail).toMatch(/no candles/);
  });

  it('on Hyperliquid a minute without a candle is a minute without trades', async () => {
    for (const exchange of ['hyperliquid', 'bybit'] as const) {
      const k = await kit([{ ...BTC, exchange }]);
      await k.intent({ ...stopped, legs: [{ exchange, symbol: 'BTCUSDT', side: 1, notionalUsd: 1_000 }] });
      await k.run(5 * SEC);
      const from = k.now;
      const sparse = [...candles(from, 1, 99, 101), ...candles(from + 12 * MIN, 1, 94, 101)];
      k.store.candleRows.set(`${exchange}:BTCUSDT`, sparse);
      await k.step(30 * MIN);
      // Not yet: nothing is stored for the end of the gap.
      expect(k.trade().status).toBe('open');
      k.store.candleRows.set(`${exchange}:BTCUSDT`, [...sparse, ...candles(from + 33 * MIN, 1, 80, 101)]);
      await k.run(30 * SEC);
      if (exchange === 'hyperliquid')
        expect(k.trade().closing).toMatchObject({
          reason: 'stop',
          at: T0 + 13 * MIN,
          fills: [{ price: 94 }],
        });
      else expect(k.trade().status).toBe('open');
    }
  });

  it('an outage of the exchange feed alone is a gap too', async () => {
    const k = await kit();
    await k.intent({ ...stopped });
    await k.run(5 * SEC);
    const from = k.now;
    k.set({ stale: true });
    await k.run(5 * MIN);
    k.store.candleRows.set('bybit:BTCUSDT', candles(from, 8, 94, 101));
    k.set({ stale: false });
    await k.step();
    expect(k.trade().closing).toMatchObject({ reason: 'stop' });
  });

  it('a time limit that passed meanwhile closes at the worst price of its minute', async () => {
    const k = await kit();
    await k.intent({ holdMs: 10 * MIN });
    await k.run(5 * SEC);
    k.store.candleRows.set('bybit:BTCUSDT', candles(k.now, 40, 98, 103));
    await k.step(30 * MIN);
    await k.step(); // the exit at the current price is only held until the candles are read
    expect(k.trade().closing).toMatchObject({
      reason: 'time',
      at: T0 + SEC + 10 * MIN,
      fills: [{ price: 98 }],
    });
  });
});

describe('funding', () => {
  const next = T0 + HOUR;
  const venue = { ...BTC, nextFundingTime: next, fundingHours: 8 };
  const settle = (k: Kit, at: number, rate: number, mark: number | null = 100) =>
    k.store.settled.push({ exchange: 'bybit', symbol: 'BTCUSDT', at, rate, mark });

  it('books the settled rate of both signs on both sides, and only then is the result final', async () => {
    for (const side of [1, -1] as const)
      for (const rate of [0.001, -0.002]) {
        const k = await kit([venue]);
        await k.intent({
          legs: [{ exchange: 'bybit', symbol: 'BTCUSDT', side, notionalUsd: 1_000 }],
          exitAt: next + 10 * MIN,
        });
        await k.step();
        k.now = next - SEC;
        k.store.candleRows.set('bybit:BTCUSDT', candles(T0, 70, 99, 101));
        await k.run(5 * SEC);
        expect(k.store.funding).toMatchObject([{ status: 'pending', settleAt: next }]);
        await k.run(10 * MIN);
        expect(k.trade().status).toBe('closed');
        await k.booker.run(k.now + HOUR);
        expect(k.trade().provisional).toBe(true); // the rate is not published yet
        settle(k, next, rate);
        await k.booker.run(k.now + HOUR);
        expect(usd(k.store.funding[0]!.booking!.amount)).toBeCloseTo(-side * rate * 1_000, 6);
        expect(k.trade().provisional).toBe(false);
        checkLedger(k);
      }
  });

  it('does not charge a settlement before the entry or after the exit', async () => {
    const k = await kit([{ ...venue, nextFundingTime: T0 + 30 * SEC }]);
    await k.intent({ holdMs: 10 * SEC }, { plannedAt: T0 });
    await k.run(MIN);
    expect(k.trade().status).toBe('closed');
    expect(k.store.funding).toEqual([]);
  });

  it('uses the snapshot mark when the exchange publishes none', async () => {
    const k = await kit([{ ...venue, nextFundingTime: T0 + 30 * SEC }]);
    await k.intent();
    await k.run(MIN);
    settle(k, T0 + 30 * SEC, 0.001, null);
    await k.booker.run(k.now);
    expect(k.store.funding[0]!.status).toBe('pending'); // no mark known: not guessed
    k.store.marks = { mark: 120, source: 'snapshot' };
    await k.booker.run(k.now);
    expect(usd(k.store.funding[0]!.booking!.amount)).toBeCloseTo(-1.2, 6);
  });

  it('drops a settlement that never happened and adds one the live schedule missed', async () => {
    const k = await kit([{ ...venue, nextFundingTime: T0 + 30 * SEC }]);
    await k.intent({ holdMs: 5 * MIN });
    await k.run(6 * MIN);
    settle(k, T0 + 3 * MIN, 0.001);
    settle(k, T0 + 9 * MIN, 0.001);
    await k.booker.run(k.now); // T0 + 30 s is not in the history although later ones are
    await k.booker.run(k.now + HOUR); // finds T0 + 3 min
    await k.booker.run(k.now + HOUR); // books it
    expect(k.store.funding.map((f) => [f.settleAt - T0, f.status])).toEqual([[3 * MIN, 'done']]);
    checkLedger(k);
  });

  it('says so when a settlement never becomes known', async () => {
    const k = await kit([{ ...venue, nextFundingTime: T0 + 30 * SEC }]);
    await k.intent({ holdMs: MIN });
    await k.run(2 * MIN);
    await k.booker.run(k.now + 49 * HOUR);
    await k.booker.run(k.now + 49 * HOUR);
    expect(k.trade()).toMatchObject({ provisional: false, fundingMissing: true });
  });

  it('counts settlements of an outage up to the exit found in it', async () => {
    const k = await kit([{ ...venue, nextFundingTime: T0 + HOUR, fundingHours: 1 }]);
    await k.intent({ stop: { kind: 'pct', pct: 5 } });
    await k.run(5 * SEC);
    k.store.candleRows.set('bybit:BTCUSDT', [
      ...candles(T0, 150, 99, 101),
      ...candles(T0 + 150 * MIN, 100, 90, 101),
    ]);
    k.set({ nextFundingTime: T0 + 5 * HOUR });
    await k.step(4 * HOUR);
    expect(k.trade().closing!.reason).toBe('stop');
    expect(k.store.funding.map((f) => (f.settleAt - T0) / HOUR)).toEqual([1, 2]);
  });
});

describe('account value', () => {
  it('values open trades at the price they could be closed at, and says when it cannot', async () => {
    const k = await kit([{ ...BTC, half: 0.1 }]);
    await k.intent();
    await k.step();
    k.now = T0 + 5 * MIN - SEC;
    k.store.candleRows.set('bybit:BTCUSDT', candles(T0, 6, 99, 101));
    await k.step();
    const qty = k.trade().trade.legs[0]!.qty;
    expect(k.store.equity).toHaveLength(1);
    expect(usd(k.store.equity[0]!.openPnl!)).toBeCloseTo(qty * (99.9 - 100.1) - qty * 99.9 * FEE, 6);
    k.set({ stale: true });
    k.now = T0 + 10 * MIN - SEC;
    await k.step();
    expect(k.store.equity[1]).toMatchObject({ openPnl: null, openTrades: 1 });
  });
});
