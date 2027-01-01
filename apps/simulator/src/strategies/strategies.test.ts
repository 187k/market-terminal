import { describe, expect, it } from 'vitest';
import type { FlowWindow } from '@mip/analytics';
import {
  createLogger,
  defaultSettings,
  SIM_DELAYS_SEC,
  type CarryData,
  type LiquidationsData,
  type OpenInterestData,
  type ScannerId,
  type TwapData,
} from '@mip/core';
import type { Beta, PastPoint, StrategyContext } from '../context.js';
import { Director, type ActiveVariant } from '../director.js';
import type { NewIntent, Trade } from '../model.js';
import { quotesOf, type Quotes } from '../quotes.js';
import { paramsHash, VARIANTS, type Decision, type VariantDef } from '../registry.js';
import { HOUR, MIN, SEC, T0, viewOf, type Venue } from '../test-kit.js';
import type { Trigger } from '../trigger-feed.js';
import { A2 } from './carry.js';
import { B1, B1H } from './cascade.js';
import { B6A, B6B, B6BH, SettlementScan } from './funding-time.js';
import { C2, localGapPct } from './local-skew.js';
import { B3 } from './new-positions.js';
import { B4 } from './oi-matrix.js';
import { B8 } from './twap.js';

const V: Venue[] = [
  { exchange: 'bybit', symbol: 'ETHUSDT', asset: 'ETH', price: 100 },
  { exchange: 'okx', symbol: 'ETH-USDT-SWAP', asset: 'ETH', price: 100 },
  { exchange: 'bybit', symbol: 'BTCUSDT', asset: 'BTC', price: 50_000 },
  { exchange: 'okx', symbol: 'BTC-USDT-SWAP', asset: 'BTC', price: 50_000 },
];

interface Fake {
  now: number;
  venues: Venue[];
  /** Extra live fields by "exchange:symbol". */
  live: Record<string, { openInterest?: number; fundingRate?: number; fundingHours?: number }>;
  past: Record<string, Partial<PastPoint>>;
  flow: Partial<FlowWindow>;
  sigma: number | null;
  beta: Beta | null;
  lagging: string[];
  twapOver: string | null;
  asked: number[];
}

function fake(p: Partial<Fake> = {}) {
  const f: Fake = {
    now: T0,
    venues: V.map((v) => ({ ...v })),
    live: {},
    past: {},
    flow: { minutes: 60, expected: 60, volume: 1_000, cvd: 100, low: 90, high: 110 },
    sigma: 0.1,
    beta: { beta: 1.5, minutes: 10_000 },
    lagging: [],
    twapOver: null,
    asked: [],
    ...p,
  };
  const quotes = (): Quotes => {
    const q = new Map(quotesOf(viewOf(f.venues, f.now)));
    for (const [k, v] of Object.entries(f.live)) q.set(k, { ...q.get(k)!, ...v });
    return q;
  };
  const ctx: StrategyContext = {
    now: () => f.now,
    quotes,
    quote: (ex, s) => quotes().get(`${ex}:${s}`) ?? null,
    venuesOf: (id) => [...quotes().values()].filter((q) => q.assetId === id),
    sigma1m: () => f.sigma,
    beta: async () => f.beta,
    past: async (ex, s, at) => {
      f.asked.push(at);
      const x = f.past[`${ex}:${s}`];
      return x
        ? { ts: at, last: null, mark: null, openInterest: null, fundingRate: null, fundingHours: null, ...x }
        : null;
    },
    flow: async (_e, _s, from, to) => {
      f.asked.push(from, to);
      return f.flow as FlowWindow;
    },
    settings: (id) => defaultSettings(id) as Record<string, unknown>,
    settled: () => [],
    lagging: (_id, ex) => f.lagging.includes(ex),
    rate: () => null,
    btc24hPct: () => 1,
    twapOver: () => f.twapOver,
  };
  return { f, ctx };
}

const trigger = (
  scanner: ScannerId,
  findingKey: string,
  data: object,
  p: Partial<Trigger> = {},
): Trigger => ({
  id: '1',
  at: T0,
  scanner,
  kind: 'fired',
  findingKey,
  asset: 'ETH',
  exchange: 'bybit',
  symbol: 'ETHUSDT',
  direction: null,
  value: 0,
  strength: 1,
  ageKnown: true,
  settingsHash: 'x',
  data: data as Record<string, unknown>,
  ...p,
});
const planOf = (d: Decision | null) => {
  if (!d || !('plan' in d)) throw new Error(`expected a plan, got ${JSON.stringify(d)}`);
  return d.plan;
};
const why = (d: Decision | null) =>
  d && 'declined' in d ? d.declined : `not declined: ${JSON.stringify(d)}`;

describe('registry', () => {
  it('holds A1 and the 11 variants of the first wave with frozen, distinct identities', () => {
    expect(VARIANTS.map((v) => v.id)).toEqual([
      'A1',
      'A2',
      'B1',
      'B1-H',
      'B3',
      'B3-H',
      'B6-PRE',
      'B6-PRE-H',
      'B6-POST',
      'B6-POST-H',
      'B8',
      'B8-H',
    ]);
    expect(VARIANTS.length).toBeLessThanOrEqual(30);
  });

  it('a changed parameter or detection setting is a new version, a message setting is not', () => {
    const settings = (p: object) =>
      new Map([['carry' as ScannerId, { ...defaultSettings('carry'), ...p } as Record<string, unknown>]]);
    const h = paramsHash(A2, settings({}));
    expect(paramsHash(A2, settings({ cooldownMinutes: 1 }))).toBe(h);
    expect(paramsHash(A2, settings({ minNetPct: 0.2 }))).not.toBe(h);
    expect(paramsHash({ ...A2, params: { ...A2.params, maxSettlements: 8 } }, settings({}))).not.toBe(h);
    // Another scanner's settings do not concern it.
    expect(paramsHash(B6B, settings({ minNetPct: 0.2 }))).toBe(paramsHash(B6B));
  });
});

describe('B1 cascade reversal', () => {
  const START = T0 - 10 * MIN;
  const data: Partial<LiquidationsData> = {
    kind: 'exhausting',
    side: 'long',
    exchange: 'bybit',
    symbol: 'ETHUSDT',
    startedAt: START,
    cvdUsd: 5_000,
    peakPerMinuteUsd: 1e6,
  };
  const world = () => {
    const w = fake();
    for (const k of ['bybit:ETHUSDT', 'okx:ETH-USDT-SWAP']) {
      w.f.live[k] = { openInterest: 90, fundingRate: 0.0001, fundingHours: 8 };
      w.f.past[k] = { last: 104, openInterest: 100, fundingRate: 0.0003, fundingHours: 8 };
    }
    w.f.flow = { minutes: 10, expected: 10, volume: 1, cvd: 0, low: 98, high: 104 };
    return w;
  };
  const t = (p: object = {}, q: Partial<Trigger> = {}) =>
    trigger('liquidations', 'exhausting:eth:long', { ...data, ...p }, q);

  it('buys after a long cascade with stop below the extreme and target at half the move', async () => {
    const w = world();
    const p = planOf(await B1.onTrigger!(t(), w.ctx));
    expect(p.legs).toEqual([{ exchange: 'bybit', symbol: 'ETHUSDT', side: 1, notionalUsd: 1_000 }]);
    expect(p.options).toHaveLength(2);
    expect(p.target).toEqual({ kind: 'price', price: 98 + 0.5 * 6 });
    const stop = p.stop as { price: number };
    expect(stop.price).toBeCloseTo(98 * (1 - (0.5 * 0.1 * Math.sqrt(60)) / 100), 8);
    expect(p.holdMs).toBe(4 * HOUR);
  });

  it('mirrors for a short cascade', async () => {
    const w = world();
    for (const k of Object.keys(w.f.past)) {
      w.f.past[k] = { last: 96, openInterest: 100, fundingRate: -0.0003, fundingHours: 8 };
      w.f.live[k] = { openInterest: 90, fundingRate: -0.0001, fundingHours: 8 };
    }
    w.f.flow = { ...w.f.flow, low: 96, high: 102 };
    const p = planOf(await B1.onTrigger!(t({ side: 'short', cvdUsd: -5_000 }), w.ctx));
    expect(p.legs[0]!.side).toBe(-1);
    expect(p.target).toEqual({ kind: 'price', price: 99 });
    expect((p.stop as { price: number }).price).toBeGreaterThan(102);
  });

  it('needs every condition', async () => {
    const cases: [string, (w: ReturnType<typeof world>) => object | void, RegExp][] = [
      ['CVD', () => ({ cvdUsd: -1 }), /CVD .* still points/],
      ['CVD unknown', () => ({ cvdUsd: null }), /CVD .* unknown/],
      [
        'open interest',
        (w) =>
          void (w.f.live['bybit:ETHUSDT']!.openInterest = w.f.live['okx:ETH-USDT-SWAP']!.openInterest = 101),
        /did not fall/,
      ],
      [
        'funding',
        (w) =>
          void (w.f.live['bybit:ETHUSDT']!.fundingRate = w.f.live['okx:ETH-USDT-SWAP']!.fundingRate = 0.0004),
        /skew has not come down/,
      ],
      [
        'target',
        (w) => w.f.venues.forEach((v) => v.asset === 'ETH' && (v.price = 100.9)),
        /only \+0\.10 % away/,
      ],
      ['volatility', (w) => void (w.f.sigma = null), /no volatility/],
      ['flow', (w) => void (w.f.flow.minutes = 5), /not fully recorded/],
    ];
    for (const [name, change, expected] of cases) {
      const w = world();
      const extra = change(w) ?? {};
      expect(why(await B1.onTrigger!(t(extra), w.ctx)), name).toMatch(expected);
    }
    expect(why(await B1.onTrigger!(t({}, { ageKnown: false }), world().ctx))).toMatch(/before the engine/);
  });

  it('only wants exhausted cascades', () => {
    expect(B1.wants!(t())).toBe(true);
    expect(B1.wants!(t({ kind: 'cascade' }))).toBe(false);
    expect(B1.wants!(t({}, { kind: 'ended' }))).toBe(false);
  });

  it('the hedged version adds the opposite BTC position times beta on the same exchange', async () => {
    const p = planOf(await B1H.onTrigger!(t(), world().ctx));
    expect(p.options!.map((o) => o.legs.map((l) => [l.exchange, l.symbol, l.side, l.notionalUsd]))).toEqual([
      [
        ['bybit', 'ETHUSDT', 1, 1_000],
        ['bybit', 'BTCUSDT', -1, 1_500],
      ],
      [
        ['okx', 'ETH-USDT-SWAP', 1, 1_000],
        ['okx', 'BTC-USDT-SWAP', -1, 1_500],
      ],
    ]);
    const young = world();
    young.f.beta = { beta: 1, minutes: 1_440 };
    expect(why(await B1H.onTrigger!(t(), young.ctx))).toMatch(
      /beta to BTC needs 3 days of candles, 1\.0 stored/,
    );
  });
});

describe('B3 new positions', () => {
  const win = (p: object = {}) => ({
    available: true,
    changePct: 10,
    changeBase: 200,
    z: 6,
    priceChangePct: 2,
    ...p,
  });
  const data = (p: object = {}): Partial<OpenInterestData> => ({
    exchange: 'bybit',
    symbol: 'ETHUSDT',
    windows: { '30m': win(p) } as OpenInterestData['windows'],
  });
  const t = (p: object = {}) =>
    trigger('open-interest', 'bybit:ETHUSDT:OI_UP:30m', data(p), { direction: 'OI_UP' });
  const world = () => {
    const w = fake();
    w.f.live['okx:ETH-USDT-SWAP'] = { openInterest: 109 };
    w.f.past['okx:ETH-USDT-SWAP'] = { last: 98, openInterest: 100 };
    return w;
  };

  it('follows the price with a stop at 1.5σ of four hours', async () => {
    const w = world();
    const p = planOf(await B3.onTrigger!(t(), w.ctx));
    expect(p.legs[0]!.side).toBe(1);
    expect((p.stop as { pct: number }).pct).toBeCloseTo(1.5 * 0.1 * Math.sqrt(240), 10);
    expect(p).toMatchObject({ holdMs: 4 * HOUR, target: null });
    // No look into the future: nothing after the trigger was asked for.
    expect(Math.max(...w.f.asked)).toBeLessThanOrEqual(T0);
  });

  it('goes short when price and CVD fall', async () => {
    const w = world();
    w.f.flow.cvd = -100;
    w.f.past['okx:ETH-USDT-SWAP']!.last = 102;
    expect(planOf(await B3.onTrigger!(t({ priceChangePct: -2 }), w.ctx)).legs[0]!.side).toBe(-1);
  });

  it('needs every condition', async () => {
    const no = async (p: object, change: (w: ReturnType<typeof world>) => void = () => undefined) => {
      const w = world();
      change(w);
      return why(await B3.onTrigger!(t(p), w.ctx));
    };
    expect(await no({ z: 3.9 })).toMatch(/below 4/);
    expect(await no({ z: null, zNote: 'warming_up' })).toMatch(/not available/);
    expect(await no({}, (w) => (w.f.flow.cvd = -1))).toMatch(/different directions/);
    expect(await no({ changeBase: 99 })).toMatch(/9\.9 % of the volume/);
    expect(await no({}, (w) => (w.f.live['okx:ETH-USDT-SWAP']!.openInterest = 107))).toMatch(
      /no second exchange/,
    );
    expect(await no({}, (w) => (w.f.past['okx:ETH-USDT-SWAP']!.last = 101))).toMatch(/no second exchange/);
    expect(await no({}, (w) => (w.f.flow.minutes = 10))).toMatch(/not fully recorded/);
  });

  it('wants rises over 30 minutes and one hour only', () => {
    expect(B3.wants!(t())).toBe(true);
    expect(B3.wants!(trigger('open-interest', 'bybit:ETHUSDT:OI_UP:5m', {}, { direction: 'OI_UP' }))).toBe(
      false,
    );
    expect(
      B3.wants!(trigger('open-interest', 'bybit:ETHUSDT:OI_DOWN:1h', {}, { direction: 'OI_DOWN' })),
    ).toBe(false);
  });
});

describe('B6 funding time', () => {
  const settleAt = T0 + HOUR;
  const event = (rate: number, conflict = false) => ({
    asset: 'ETH',
    assetId: 'eth',
    settleAt,
    rate,
    exchange: 'bybit',
    symbol: 'ETHUSDT',
    hours: 8,
    conflict,
  });

  it('goes against the payer before and with the payer after the settlement', async () => {
    const { ctx } = fake();
    const pre = await B6B.onSettlement!(event(0.002), ctx);
    expect(planOf(pre)).toMatchObject({ exitAt: settleAt - 2 * MIN, legs: [{ side: -1 }], refPrice: 100 });
    const post = await B6A.onSettlement!(event(0.002), ctx);
    expect(planOf(post)).toMatchObject({ exitAt: settleAt + 60 * MIN, legs: [{ side: 1 }], refPrice: null });
    expect(post).toMatchObject({ entryAt: settleAt + MIN });
    expect(planOf(await B6B.onSettlement!(event(-0.002), ctx)).legs[0]!.side).toBe(1);
    expect((planOf(pre).stop as { pct: number }).pct).toBeCloseTo(1.5 * 0.1 * Math.sqrt(60), 10);
    expect(why(await B6B.onSettlement!(event(0.002, true), ctx))).toMatch(/disagree/);
  });

  it('finds each expensive settlement once, 60 minutes ahead, by the largest rate', () => {
    const w = fake();
    for (const v of w.f.venues) Object.assign(v, { nextFundingTime: settleAt, fundingHours: 8 });
    w.f.live = {
      'bybit:ETHUSDT': { fundingRate: 0.0011 },
      'okx:ETH-USDT-SWAP': { fundingRate: 0.002 },
      'bybit:BTCUSDT': { fundingRate: 0.0009 },
      'okx:BTC-USDT-SWAP': { fundingRate: 0 },
    };
    const scan = new SettlementScan();
    expect(scan.scan(w.ctx, T0 + 5 * SEC)).toEqual([]);
    const found = scan.scan(w.ctx, T0 + 10 * SEC);
    expect(found).toMatchObject([{ asset: 'ETH', rate: 0.002, exchange: 'okx', conflict: false }]);
    expect(scan.scan(w.ctx, T0 + 11 * SEC)).toEqual([]);
    // Started too late: the hour mark has passed and is not caught up.
    expect(new SettlementScan().scan(w.ctx, T0 + 2 * MIN)).toEqual([]);
    w.f.live['bybit:ETHUSDT'] = { fundingRate: -0.0011 };
    expect(new SettlementScan().scan(w.ctx, T0 + 10 * SEC)[0]!.conflict).toBe(true);
  });

  it('BTC has no hedged version, and lagging exchanges are left out', async () => {
    const w = fake();
    expect(
      await B6BH.onSettlement!({ ...event(0.002), asset: 'BTC', assetId: 'btc', symbol: 'BTCUSDT' }, w.ctx),
    ).toBeNull();
    w.f.lagging = ['bybit'];
    expect(
      planOf(await B6B.onSettlement!(event(0.002), w.ctx)).options!.map((o) => o.legs[0]!.exchange),
    ).toEqual(['okx']);
  });
});

describe('B8 follow a TWAP', () => {
  const HL = { exchange: 'hyperliquid', symbol: 'ETH', asset: 'ETH', price: 100 } as const;
  const startedAt = T0 - 16 * MIN;
  const data = (p: Partial<TwapData> = {}): Partial<TwapData> => ({
    kind: 'confirmed',
    status: 'active',
    exchange: 'hyperliquid',
    symbol: 'ETH',
    side: 'BUY',
    twap: { minutes: 46, randomize: false, reduceOnly: false, startedAt },
    turnover24h: 1_440_000, // 1,000 a minute
    remaining: { qty: 15, notional: 1_500, minutes: 30, basis: 'exchange' },
    ...p,
  });
  const world = () => {
    const w = fake({ venues: [HL] });
    w.f.past['hyperliquid:ETH'] = { mark: 99.7 };
    return w;
  };
  const t = (p: Partial<TwapData> = {}, q: Partial<Trigger> = {}) =>
    trigger('twap', 'hl:0x1:ETH:BUY', data(p), { exchange: 'hyperliquid', symbol: 'ETH', ...q });

  it('follows until the scheduled end, decided once per order', async () => {
    const d = await B8.onTrigger!(t(), world().ctx);
    expect(planOf(d)).toMatchObject({ exitAt: T0 + 30 * MIN, legs: [{ side: 1 }] });
    expect((planOf(d).stop as { pct: number }).pct).toBeCloseTo(1.5 * 0.1 * Math.sqrt(30), 10);
    expect(d).toMatchObject({ dedupeKey: `twap:hl:0x1:ETH:BUY:${startedAt}` });
  });

  it('needs time, size and a price that has not moved yet', async () => {
    const w = world();
    expect(why(await B8.onTrigger!(t({ twap: { ...data().twap!, minutes: 30 } }), w.ctx))).toMatch(
      /only 14 min left/,
    );
    expect(
      why(await B8.onTrigger!(t({ remaining: { ...data().remaining!, notional: 1_400 } }), w.ctx)),
    ).toMatch(/4\.7 % of the usual turnover/);
    w.f.past['hyperliquid:ETH'] = { mark: 99.5 }; // 1σ over 16 minutes is 0.4 %
    expect(why(await B8.onTrigger!(t(), w.ctx))).toMatch(/more than 1σ/);
  });

  it('waits for the order details and leaves when the order is over', () => {
    expect(B8.wants!(t({ twap: null }))).toBe(false);
    expect(B8.wants!(t({}, { kind: 'updated' }))).toBe(true);
    expect(B8.wants!(t({ status: 'cancelled' }))).toBe(false);
    const w = world();
    const trade = { state: { twapKey: 'k', twapStartedAt: startedAt } } as unknown as Trade;
    expect(B8.exitRule!(trade, new Map(), T0, w.ctx)).toBeNull();
    w.f.twapOver = 'cancelled';
    expect(B8.exitRule!(trade, new Map(), T0, w.ctx)!.detail).toMatch(/cancelled/);
  });
});

describe('A2 carry', () => {
  const leg = (exchange: string, symbol: string, rate: number, p: object = {}) => ({
    exchange,
    symbol,
    rate,
    intervalHours: 8,
    rate24h: rate * 3,
    nextFundingTime: T0 + HOUR,
    persistence: { n: 9, sameSign: 9, share: 1 },
    bookComplete: true,
    ...p,
  });
  const data = (p: Partial<CarryData> = {}) =>
    ({
      asset: 'ETH',
      long: leg('bybit', 'ETHUSDT', 0),
      short: leg('okx', 'ETH-USDT-SWAP', 0.001),
      horizons: [{ netPct: 0.3, hours: 65 }],
      best: 0,
      persistenceKnown: true,
      ...p,
    }) as unknown as CarryData;
  const t = (p: Partial<CarryData> = {}) => trigger('carry', 'carry:ETH:bybit:okx', data(p));

  it('opens both legs and limits the trade to nine settlements', async () => {
    const p = planOf(await A2.onTrigger!(t(), fake().ctx));
    expect(p.legs.map((l) => [l.exchange, l.side, l.notionalUsd])).toEqual([
      ['bybit', 1, 1_000],
      ['okx', -1, 1_000],
    ]);
    expect(p.exitAt).toBe(T0 + HOUR + 8 * 8 * HOUR + MIN);
  });

  it('declines without settlement history or a book, or below the threshold', async () => {
    const { ctx } = fake();
    expect(why(await A2.onTrigger!(t({ persistenceKnown: false }), ctx))).toMatch(/history/);
    expect(
      why(await A2.onTrigger!(t({ short: leg('okx', 'x', 0.001, { bookComplete: false }) as never }), ctx)),
    ).toMatch(/order book/);
    expect(why(await A2.onTrigger!(t({ horizons: [{ netPct: 0.05 }] as never }), ctx))).toMatch(/below 0\.1/);
  });

  const trade = (openedAt = T0) =>
    ({
      openedAt,
      expiresAt: T0 + 80 * HOUR,
      state: {},
      legs: [
        { side: 1, exchange: 'bybit', symbol: 'ETHUSDT', quote: 'USDT', open: { price: 100, fx: 1 } },
        { side: -1, exchange: 'okx', symbol: 'ETH-USDT-SWAP', quote: 'USDT', open: { price: 100, fx: 1 } },
      ],
    }) as unknown as Trade;

  it('leaves when the price gap widens by 1 % against it, not in its favour', () => {
    const w = fake();
    w.f.venues[1]!.price = 101.1;
    expect(A2.exitRule!(trade(), w.ctx.quotes(), T0, w.ctx)!.detail).toMatch(/gap widened/);
    w.f.venues[1]!.price = 98;
    expect(A2.exitRule!(trade(), w.ctx.quotes(), T0, w.ctx)).toBeNull();
  });

  it('judges the outlook once after each settlement', () => {
    const w = fake();
    const settled = T0 + HOUR;
    for (const v of w.f.venues) Object.assign(v, { nextFundingTime: settled + 8 * HOUR, fundingHours: 8 });
    w.f.live = { 'bybit:ETHUSDT': { fundingRate: 0.001 }, 'okx:ETH-USDT-SWAP': { fundingRate: 0 } };
    const x = trade();
    const at = (ms: number) => A2.exitRule!(x, w.ctx.quotes(), ms, w.ctx);
    expect(at(settled + MIN)).toBeNull(); // the new rate is still forming
    expect(at(settled + 3 * MIN)!.detail).toMatch(/turned negative/);
    expect(at(settled + 4 * MIN)).toBeNull();
    // A trade opened after the settlement has not lived through one yet.
    expect(A2.exitRule!(trade(settled + MIN), w.ctx.quotes(), settled + 5 * MIN, w.ctx)).toBeNull();
  });
});

describe('Director', () => {
  const setup = (def: VariantDef, enabled = true) => {
    const w = fake();
    const submitted: NewIntent[] = [];
    const declined: { rows: NewIntent[]; reason: string; detail: string }[] = [];
    const director = new Director({
      ctx: w.ctx,
      submit: async (rows) => (submitted.push(...rows), rows.length),
      decline: async (rows, reason, detail) => void declined.push({ rows, reason, detail }),
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    const accounts = SIM_DELAYS_SEC.map((delaySec, i) => ({
      id: i + 1,
      variantId: def.id,
      version: 1,
      paramsHash: 'h',
      delaySec,
      balance: 0n,
    }));
    director.setVariants([{ def, version: 1, enabled, accounts } satisfies ActiveVariant]);
    return { w, submitted, declined, director };
  };
  const carry = () =>
    trigger('carry', 'k', {
      long: {
        exchange: 'bybit',
        symbol: 'ETHUSDT',
        nextFundingTime: T0 + HOUR,
        intervalHours: 8,
        rate: 0,
        rate24h: 0,
        bookComplete: true,
      },
      short: {
        exchange: 'okx',
        symbol: 'ETH-USDT-SWAP',
        nextFundingTime: T0 + HOUR,
        intervalHours: 8,
        rate: 0,
        rate24h: 0,
        bookComplete: true,
      },
      horizons: [{ netPct: 0.3, hours: 1 }],
      best: 0,
      persistenceKnown: true,
    });

  it('gives every delay its own account and entry time', async () => {
    const s = setup(A2);
    await s.director.onTriggers([carry()]);
    expect(s.submitted.map((r) => [r.accountId, r.plannedAt - T0])).toEqual([
      [1, 0],
      [2, 30 * SEC],
      [3, 300 * SEC],
    ]);
    await s.director.onTriggers([carry()]);
    expect(s.submitted).toHaveLength(3);
  });

  it('records why a strategy declined, and signals that came while it was down', async () => {
    const s = setup(A2);
    const t = carry();
    await s.director.onTriggers([{ ...t, data: { ...t.data, persistenceKnown: false } }]);
    expect(s.declined).toMatchObject([{ reason: 'rule', detail: 'no settlement history on a leg' }]);
    s.w.f.now = T0 + 7 * MIN;
    await s.director.onTriggers([{ ...t, findingKey: 'other' }]);
    expect(s.declined[1]).toMatchObject({ reason: 'missed' });
    expect(s.declined[1]!.rows).toHaveLength(3);
  });

  it('does nothing for a stopped variant and survives a failing strategy', async () => {
    const off = setup(A2, false);
    await off.director.onTriggers([carry()]);
    expect(off.submitted).toHaveLength(0);
    const broken = setup({
      ...A2,
      onTrigger: async () => {
        throw new Error('x');
      },
    });
    await broken.director.onTriggers([carry()]);
    expect(broken.submitted).toHaveLength(0);
  });
});

describe('B4 (second wave, backtest only)', () => {
  const oi = (direction: 'OI_UP' | 'OI_DOWN', priceChangePct: number | null, p: Partial<Trigger> = {}) =>
    trigger(
      'open-interest',
      `bybit:ETHUSDT:${direction}:5m`,
      {
        exchange: 'bybit',
        symbol: 'ETHUSDT',
        windows: { '5m': { available: true, changePct: 5, priceChangePct } },
      } as unknown as OpenInterestData,
      { direction, strength: 2, ...p },
    );
  const answers = async (t: Trigger) => {
    const { ctx } = fake();
    const out: Record<string, number> = {};
    for (const v of B4.filter((x) => !x.hedged && x.wants!(t))) {
      const d = await v.onTrigger!(t, ctx);
      if (d && 'plan' in d) out[v.id] = d.plan.legs[0]!.side;
    }
    return out;
  };

  it('has eight variants, none of them in the registry', () => {
    expect(B4).toHaveLength(8);
    expect(VARIANTS.some((v) => v.id.startsWith('B4') || v.id === 'C2')).toBe(false);
  });

  it('takes exactly one cell per signal, with its side', async () => {
    expect(await answers(oi('OI_UP', 1))).toEqual({ 'B4-UU': 1 });
    expect(await answers(oi('OI_UP', -1))).toEqual({ 'B4-UD': -1 });
    expect(await answers(oi('OI_DOWN', 1))).toEqual({ 'B4-DU': -1 });
    expect(await answers(oi('OI_DOWN', -1))).toEqual({ 'B4-DD': 1 });
  });

  it('declines without a price change and for a change of unknown age', async () => {
    expect(await answers(oi('OI_UP', null))).toEqual({});
    expect(await answers(oi('OI_UP', 1, { ageKnown: false }))).toEqual({});
  });

  it('uses 1.5σ over 4 hours and holds 4 hours', async () => {
    const { ctx } = fake();
    const p = planOf(await B4[0]!.onTrigger!(oi('OI_UP', 1), ctx));
    expect(p.holdMs).toBe(4 * HOUR);
    expect(p.stop?.kind === 'pct' && p.stop.pct).toBeCloseTo(1.5 * 0.1 * Math.sqrt(240), 9);
  });
});

describe('C2 (second wave, backtest only)', () => {
  const venues = (own: number): Venue[] => [
    { exchange: 'bybit', symbol: 'ETHUSDT', asset: 'ETH', price: own },
    { exchange: 'okx', symbol: 'ETH-USDT-SWAP', asset: 'ETH', price: 100 },
    { exchange: 'gate', symbol: 'ETH_USDT', asset: 'ETH', price: 100 },
    { exchange: 'mexc', symbol: 'ETH_USDT', asset: 'ETH', price: 100 },
  ];
  const signal = (direction: 'LONG' | 'SHORT', basis = 'consensus') =>
    trigger('fair-price', `bybit:ETHUSDT:${direction}`, {
      exchange: 'bybit',
      symbol: 'ETHUSDT',
      direction,
      basis,
    });

  it('wants only signals based on the consensus', () => {
    expect(['consensus', 'both', 'mark'].map((b) => C2.wants!(signal('LONG', b)))).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('trades on the same exchange towards the consensus', async () => {
    const low = planOf(await C2.onTrigger!(signal('LONG'), fake({ venues: venues(99) }).ctx));
    expect(low.legs).toMatchObject([{ exchange: 'bybit', side: 1 }]);
    expect(low.state!.gapPct).toBeCloseTo(1, 6);
    const high = planOf(await C2.onTrigger!(signal('SHORT'), fake({ venues: venues(101) }).ctx));
    expect(high.legs).toMatchObject([{ exchange: 'bybit', side: -1 }]);
    expect(high.holdMs).toBe(HOUR);
  });

  it('declines once the gap has closed or without a consensus', async () => {
    expect(await C2.onTrigger!(signal('LONG'), fake({ venues: venues(100) }).ctx)).toHaveProperty('declined');
    expect(await C2.onTrigger!(signal('LONG'), fake({ venues: venues(99).slice(0, 2) }).ctx)).toHaveProperty(
      'declined',
    );
  });

  it('leaves when a fifth of the gap is left', () => {
    const t = {
      legs: [{ exchange: 'bybit', symbol: 'ETHUSDT', side: 1 }],
      state: { gapPct: 1, minVenues: 3 },
    } as unknown as Trade;
    const at = (own: number) => {
      const { ctx } = fake({ venues: venues(own) });
      return C2.exitRule!(t, ctx.quotes(), T0, ctx);
    };
    expect(at(99.5)).toBeNull();
    expect(at(99.85)).not.toBeNull();
    expect(at(100.5)).not.toBeNull();
    expect(localGapPct(fake({ venues: venues(99) }).ctx.quotes(), 'okx', 'nope', 1, 3, null, T0)).toBeNull();
  });
});
