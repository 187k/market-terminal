import { describe, expect, it } from 'vitest';
import { createLogger, type SimPlan } from '@mip/core';
import type { Book } from '../books.js';
import type { StrategyContext } from '../context.js';
import { Director } from '../director.js';
import type { NewIntent } from '../model.js';
import { quotesOf, spotPairsOf, spotQuotesOf, type Quotes } from '../quotes.js';
import type { Decision } from '../registry.js';
import {
  FEE,
  HOUR,
  kit,
  MIN,
  SEC,
  SPOT_FEE,
  spotViewOf,
  T0,
  viewOf,
  type Kit,
  type Venue,
} from '../test-kit.js';
import { A1, SpotCarryWatch, spotCarryExit } from './spot-carry.js';

/** Spot and perpetual of one coin under the same symbol, as on Bybit and Binance. */
const pair = (p: Partial<Venue> = {}, s: Partial<Venue> = {}): Venue[] => [
  {
    exchange: 'bybit',
    symbol: 'ETHUSDT',
    asset: 'ETH',
    price: 100,
    nextFundingTime: T0 + 4 * HOUR,
    fundingHours: 8,
    ...p,
  },
  { exchange: 'bybit', symbol: 'ETHUSDT', market: 'spot', asset: 'ETH', price: 100, ...s },
];

interface World {
  now: number;
  venues: Venue[];
  /** Live funding by "exchange:symbol" of the perpetual. */
  rates: Record<string, number>;
  settled: { at: number; rate: number }[] | null;
  books: Map<string, Book | null>;
  asked: string[];
}

function world(p: Partial<World> = {}) {
  const w: World = {
    now: T0,
    venues: pair(),
    rates: { 'bybit:ETHUSDT': 0.001 },
    settled: Array.from({ length: 9 }, (_, i) => ({ at: T0 - (9 - i) * 8 * HOUR, rate: 0.001 })),
    books: new Map(),
    asked: [],
    ...p,
  };
  const perps = (): Quotes =>
    new Map(
      [...quotesOf(viewOf(w.venues, w.now))].map(([k, q]) => [k, { ...q, fundingRate: w.rates[k] ?? null }]),
    );
  const ctx = {
    now: () => w.now,
    quotes: perps,
    settled: () => w.settled,
    rate: () => null,
    btc24hPct: () => 1,
    spot: {
      pairs: () => {
        const view = spotViewOf(w.venues, w.now);
        return spotPairsOf(view, spotQuotesOf(view), perps());
      },
      feeRate: (q) => (q.market === 'spot' ? SPOT_FEE : FEE),
      book: async (q) => {
        const key = `${q.market}:${q.exchange}:${q.symbol}`;
        w.asked.push(key);
        if (w.books.has(key)) return w.books.get(key)!;
        return { bids: [[q.top.bid, 1e9]], asks: [[q.top.ask, 1e9]], ts: w.now };
      },
    },
  } as Partial<StrategyContext> as StrategyContext;
  const all = (): Quotes => new Map([...perps(), ...spotQuotesOf(spotViewOf(w.venues, w.now))]);
  return { w, ctx, all, watch: new SpotCarryWatch() };
}

const planOf = (d: Decision | undefined): SimPlan => {
  if (!d || !('plan' in d)) throw new Error(`expected a plan, got ${JSON.stringify(d)}`);
  return d.plan;
};

describe('A1 entry', () => {
  it('buys spot and sells the perpetual when funding pays more than four fees and both books', async () => {
    const { ctx, watch } = world();
    const [d] = await watch.run(ctx);
    const p = planOf(d);
    expect(p.legs).toEqual([
      { exchange: 'bybit', symbol: 'ETHUSDT', market: 'spot', side: 1, notionalUsd: 1_000 },
      { exchange: 'bybit', symbol: 'ETHUSDT', side: -1, notionalUsd: 1_000 },
    ]);
    // Nine settlements of 0.1 %, less 2 × 0.1 % on spot and 2 × 0.05 % on the perpetual.
    expect(p.state!.expectedNetPct).toBeCloseTo(0.9 - 0.3, 9);
    expect(p.holdMs).toBe(14 * 24 * HOUR);
    expect(watch.coins).toBe(1);
  });

  it('does nothing when funding is negative, too small, or often changed its sign', async () => {
    for (const rate of [-0.001, 0, 0.0004]) {
      const x = world({ rates: { 'bybit:ETHUSDT': rate } });
      expect(await x.watch.run(x.ctx), String(rate)).toEqual([]);
      expect(x.w.asked).toEqual([]);
    }
    const flips = world();
    flips.w.settled = flips.w.settled!.map((s, i) => ({ ...s, rate: i % 3 ? -0.001 : 0.001 }));
    // One settlement in full and eight at a third: 0.37 % less 0.3 %.
    expect(await flips.watch.run(flips.ctx)).toEqual([]);
    const unknown = world({ settled: null });
    expect(await unknown.watch.run(unknown.ctx)).toEqual([]);
  });

  it('judges the real books, says why it declined, and looks again later', async () => {
    const x = world();
    const thin: Book = {
      bids: [[99.9, 1e9]],
      asks: [
        [100, 1],
        [103, 1e9],
      ],
      ts: T0,
    };
    x.w.books.set('spot:bybit:ETHUSDT', thin);
    const [d] = await x.watch.run(x.ctx);
    expect(d).toMatchObject({ declined: expect.stringMatching(/real order books/) });
    x.w.books.clear();
    x.w.now += MIN;
    expect(await x.watch.run(x.ctx)).toEqual([]);
    x.w.now += 10 * MIN;
    const [again] = await x.watch.run(x.ctx);
    planOf(again);
    // The refusal does not use up the opportunity.
    expect(again!.dedupeKey).not.toBe(d!.dedupeKey);
    x.w.books.set('perp:bybit:ETHUSDT', null);
    const y = world({ books: x.w.books });
    expect((await y.watch.run(y.ctx))[0]).toMatchObject({ declined: expect.stringMatching(/no order book/) });
  });

  it('decides once per coin and settlement, not while the new rate is forming', async () => {
    const x = world();
    expect(await x.watch.run(x.ctx)).toHaveLength(1);
    x.w.now += HOUR;
    expect(await x.watch.run(x.ctx)).toEqual([]);
    x.w.venues = pair({ nextFundingTime: T0 + 12 * HOUR });
    x.w.now = T0 + 4 * HOUR + MIN;
    expect(await x.watch.run(x.ctx)).toEqual([]);
    x.w.now = T0 + 4 * HOUR + 3 * MIN;
    expect(await x.watch.run(x.ctx)).toHaveLength(1);
  });

  it('takes the better exchange of a coin', async () => {
    const x = world({
      venues: [
        ...pair(),
        ...pair({ exchange: 'okx', symbol: 'ETH-USDT-SWAP' }, { exchange: 'okx', symbol: 'ETH-USDT' }),
      ],
      rates: { 'bybit:ETHUSDT': 0.001, 'okx:ETH-USDT-SWAP': 0.002 },
    });
    const out = await x.watch.run(x.ctx);
    expect(out).toHaveLength(1);
    expect(planOf(out[0]).legs.map((l) => l.symbol)).toEqual(['ETH-USDT', 'ETH-USDT-SWAP']);
  });

  it('distrusts a large premium, and stale spot prices mean "unknown", not "none"', async () => {
    const far = world({ venues: pair({ price: 106 }) });
    expect(await far.watch.run(far.ctx)).toEqual([]);
    expect(far.watch.coins).toBe(0);
    const stale = world({ venues: pair({}, { stale: true }) });
    expect(await stale.watch.run(stale.ctx)).toEqual([]);
    expect(stale.watch.coins).toBeNull();
  });

  it('compares a multiplied contract with the plain coin', async () => {
    const x = world({
      venues: pair(
        { symbol: '1000PEPEUSDT', asset: 'PEPE', price: 10, multiplier: 1000 },
        { symbol: 'PEPEUSDT', asset: 'PEPE', price: 0.01 },
      ),
      rates: { 'bybit:1000PEPEUSDT': 0.001 },
    });
    const p = planOf((await x.watch.run(x.ctx))[0]);
    expect(p.state!.basisPct).toBeCloseTo(0, 9);
    expect(p.state!.expectedNetPct).toBeCloseTo(0.6, 9);
  });
});

/** A1 traded by the real broker of the tests. */
async function traded(p: Partial<Venue> = {}, s: Partial<Venue> = {}) {
  const x = world({ venues: pair(p, s) });
  const plan = planOf((await x.watch.run(x.ctx))[0]);
  const k: Kit = await kit(x.w.venues, {
    exitRule: () => (trade, quotes, now) => {
      x.w.now = now;
      x.w.venues = k.venues;
      return spotCarryExit(trade, quotes, now, x.ctx);
    },
  });
  await k.intent(plan, { asset: 'ETH' });
  await k.step();
  return { ...x, k };
}

describe('A1 position', () => {
  it('keeps both markets apart although they share a symbol', async () => {
    const { k } = await traded({ price: 101 }, { price: 100 });
    const [spot, perp] = k.trade().trade.legs;
    expect(k.requests.sort()).toEqual(['bybit:ETHUSDT', 'spot:bybit:ETHUSDT']);
    expect([spot!.open.price, perp!.open.price]).toEqual([100, 101]);
    expect([spot!.open.feeRate, perp!.open.feeRate]).toEqual([SPOT_FEE, FEE]);
    expect(spot!.qty).toBe(perp!.qty);
    // Spot is paid in full and nobody can liquidate it; the perpetual has 2x.
    expect([spot!.leverage, spot!.liqPrice, perp!.leverage]).toEqual([1, 0, 2]);
    expect(Number(spot!.margin)).toBe(Number(spot!.open.notional));
    expect(perp!.liqPrice).toBeGreaterThan(101);
  });

  it('refuses to sell spot short', async () => {
    const k = await kit(pair());
    await k.intent({
      legs: [{ exchange: 'bybit', symbol: 'ETHUSDT', market: 'spot', side: -1, notionalUsd: 1_000 }],
    });
    await k.step();
    expect([...k.store.intents.values()][0]).toMatchObject({ status: 'skipped', reason: 'rule' });
  });

  it('gets funding on the perpetual alone', async () => {
    const { k, w } = await traded();
    w.settled = [];
    const at = T0 + 4 * HOUR;
    k.store.settled.push({ exchange: 'bybit', symbol: 'ETHUSDT', at, rate: 0.001, mark: 100 });
    k.now = at - 2 * SEC;
    k.store.candleRows.set('bybit:ETHUSDT', minutes(T0, at, 100));
    k.store.candleRows.set('spot:bybit:ETHUSDT', minutes(T0, at, 100));
    k.set({ nextFundingTime: at + 8 * HOUR });
    for (let i = 0; i < 40; i++) await k.step();
    await k.booker.run(k.now);
    const { trade } = k.trade();
    expect(k.store.funding).toHaveLength(1);
    expect(trade.legs.map((l) => Number(l.funding) / 1e8)).toEqual([
      0,
      expect.closeTo(trade.legs[1]!.qty * 0.1, 6),
    ]);

    // After the exit the settlement must not be found a second time for the spot leg.
    k.set({ price: 99 });
    await k.step();
    expect(k.trade().status).toBe('closed');
    k.now += 20 * MIN;
    await k.booker.run(k.now);
    await k.booker.run(k.now);
    expect(k.store.funding).toHaveLength(1);
    expect(k.trade().provisional).toBe(false);
  });

  it('replays a gap from the candles of each market', async () => {
    const { k } = await traded({ price: 101 }, { price: 100 });
    const liq = k.trade().trade.legs[1]!.liqPrice;
    const from = k.now;
    k.now += 10 * MIN;
    // Only the perpetual shot up; the spot candles of the same symbol did not.
    const perp = minutes(from, k.now, 101).map((c, i) => (i === 4 ? { ...c, high: liq + 1 } : c));
    k.store.candleRows.set('bybit:ETHUSDT', perp);
    k.store.candleRows.set('spot:bybit:ETHUSDT', minutes(from, k.now, 100));
    await k.step();
    await k.step();
    const t = k.trade();
    expect(t.closing).toMatchObject({ reason: 'liquidation' });
    expect(t.closing!.fills[0]!.price).toBe(100);
  });
});

const minutes = (from: number, to: number, price: number) => {
  const out = [];
  for (let t = Math.floor(from / MIN) * MIN; t <= to + MIN; t += MIN)
    out.push({ openTime: t, high: price, low: price });
  return out;
};

describe('A1 exit', () => {
  const exit = (x: Awaited<ReturnType<typeof traded>>, now = x.k.now) => {
    x.w.now = now;
    x.w.venues = x.k.venues;
    return spotCarryExit(x.k.trade().trade, x.all(), now, x.ctx);
  };

  it('leaves once closing keeps 80 % of the expected profit, not before', async () => {
    const x = await traded();
    expect(exit(x)).toBeNull();
    // Expected 0.6 % of $1,000; closing costs $1.50 more than the $1.50 already paid: $7.80 are needed.
    x.k.set({ price: 99.25 });
    expect(exit(x)).toBeNull();
    x.k.set({ price: 99.2 });
    expect(exit(x)!.detail).toMatch(/expected profit/);
  });

  it('leaves after two settlements in a row against it', async () => {
    const x = await traded();
    const rates = (...r: number[]) =>
      (x.w.settled = r.map((rate, i) => ({ at: x.k.now + (i + 1) * HOUR, rate })));
    rates(0.001, -0.001);
    expect(exit(x)).toBeNull();
    rates(-0.001, 0.001);
    expect(exit(x)).toBeNull();
    rates(0.001, -0.001, -0.0001);
    expect(exit(x)!.detail).toMatch(/2 settlements in a row/);
    // Settlements from before the entry do not count.
    x.w.settled = [-2, -1].map((h) => ({ at: x.k.trade().trade.openedAt + h * HOUR, rate: -0.001 }));
    expect(exit(x)).toBeNull();
  });

  it('leaves when the outlook is negative after a settlement', async () => {
    const x = await traded();
    const at = T0 + 4 * HOUR;
    x.k.set({ nextFundingTime: at + 8 * HOUR });
    x.w.rates['bybit:ETHUSDT'] = -0.0005;
    expect(exit(x, at + MIN)).toBeNull();
    expect(exit(x, at + 3 * MIN)!.detail).toMatch(/turned negative/);
  });

  it('ends after 14 days', async () => {
    const { k } = await traded();
    expect(k.trade().trade.expiresAt).toBe(k.trade().trade.openedAt + 14 * 24 * HOUR);
  });
});

describe('Director with a watching strategy', () => {
  it('looks in the background at its own pace and never twice at once', async () => {
    const x = world();
    const submitted: NewIntent[] = [];
    let looks = 0;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const director = new Director({
      ctx: x.ctx,
      submit: async (rows) => (submitted.push(...rows), rows.length),
      decline: async () => undefined,
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    const def = {
      ...A1,
      watch: { everyMs: 30 * SEC, run: async () => (looks++, await slow, x.watch.run(x.ctx)) },
    };
    const accounts = [0, 30].map((delaySec, i) => ({
      id: i + 1,
      variantId: 'A1',
      version: 1,
      paramsHash: 'h',
      delaySec,
      balance: 0n,
    }));
    director.setVariants([{ def, version: 1, enabled: true, accounts }]);
    await director.onClock(T0);
    await director.onClock(T0 + 40 * SEC);
    expect(looks).toBe(1);
    release();
    await director.settle();
    // The entry delay counts from the decision.
    expect(submitted.map((r) => r.plannedAt - T0)).toEqual([0, 30 * SEC]);
    await director.onClock(T0 + 50 * SEC);
    expect(looks).toBe(2);
    await director.settle();
  });
});
