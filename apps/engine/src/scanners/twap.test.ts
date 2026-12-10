import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  available,
  createLogger,
  defaultSettings,
  MARKET_FIELDS,
  unavailable,
  type ExchangeId,
  type ExchangeMarketSnapshot,
  type Field,
  type MarketField,
  type TradeEvent,
  type TwapSettings,
} from '@mip/core';
import {
  parseTwapHistory,
  summarizeTwapFills,
  TWAP_FILLS_MAX,
  TwapFillQueue,
  type TwapOrder,
} from '../hl-twap.js';
import { TradeBuffer } from '../trades.js';
import { buildView } from '../view.js';
import {
  confirmedGroups,
  evaluateTwap,
  twapNotionalThreshold,
  findPattern,
  formatTwap,
  toExecutions,
  type TwapData,
} from './twap.js';

// The synthetic patterns below score about 0.7 and are $100k on a $500M-turnover instrument; the
// Stage 7 confidence default (0.75) and turnover-relative threshold are tested separately.
const stage7 = defaultSettings('twap') as TwapSettings;
const defaults = { ...stage7, minConfidence: 0.6, minNotionalPctOfTurnover: 0 };
const NOW = 1_800_000_000_000;

/** Deterministic pseudo-random numbers (mulberry32) so tests never flake. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const trade = (
  ts: number,
  side: 'buy' | 'sell',
  size: number,
  price = 100,
  exchange: ExchangeId = 'bybit',
  extra: Partial<TradeEvent> = {},
): TradeEvent => ({
  exchange,
  symbol: 'XUSDT',
  ts,
  price,
  size,
  side,
  ...extra,
});

/** A TWAP: `n` buys of ~`size` every `everyMs` (± jitter), ending `endAgoMs` before NOW. */
function twapTrades(
  n: number,
  size: number,
  everyMs: number,
  opts: { jitter?: number; endAgoMs?: number; seed?: number } = {},
) {
  const r = rng(opts.seed ?? 1);
  const end = NOW - (opts.endAgoMs ?? 5_000);
  return Array.from({ length: n }, (_, i) =>
    trade(
      end - (n - 1 - i) * everyMs + Math.round((r() - 0.5) * (opts.jitter ?? 0)),
      'buy',
      size * (1 + (r() - 0.5) * 0.04),
    ),
  );
}

function fields(values: Partial<Record<MarketField, number>>): Record<MarketField, Field<number>> {
  return Object.fromEntries(
    MARKET_FIELDS.map((f) => [
      f,
      values[f] === undefined ? unavailable('not_received') : available(values[f]!, NOW),
    ]),
  ) as Record<MarketField, Field<number>>;
}

function viewFor(exchange: ExchangeId, symbol: string) {
  const snap: ExchangeMarketSnapshot = {
    exchange,
    ts: NOW,
    rows: [{ symbol, fields: fields({ mark: 102, turnover24h: 5e8 }) }],
  };
  return buildView([snap], null, null, NOW);
}

describe('TWAP pattern detection', () => {
  it('scores a regular, similar-size, one-sided sequence highly', () => {
    const p = findPattern(toExecutions(twapTrades(20, 50, 30_000, { jitter: 1_000 })), 'buy', defaults, NOW)!;
    expect(p.slices).toBe(20);
    expect(p.cvInterval).toBeLessThan(0.05);
    expect(p.oneSided).toBe(1);
    expect(p.confidence).toBeGreaterThan(0.85);
    expect(p.status).toBe('active');
    expect(p.executedNotional).toBeCloseTo(20 * 50 * 100, -3);
  });

  it('does not see a pattern in random two-sided retail flow', () => {
    const r = rng(7);
    const trades: TradeEvent[] = [];
    let t = NOW - 20 * 60_000;
    for (let i = 0; i < 80; i++) {
      t += Math.round(-Math.log(1 - r()) * 15_000); // Poisson arrivals
      trades.push(trade(t, r() < 0.5 ? 'buy' : 'sell', Math.exp(r() * 5)));
    }
    for (const side of ['buy', 'sell'] as const) {
      const p = findPattern(toExecutions(trades), side, defaults, NOW);
      expect(p === null || p.confidence < defaults.minConfidence).toBe(true);
    }
  });

  it('scores same-size trades at random times below the reporting threshold', () => {
    const r = rng(3);
    const trades: TradeEvent[] = [];
    let t = NOW - 25 * 60_000;
    for (let i = 0; i < 25; i++) {
      t += Math.round(-Math.log(1 - r()) * 40_000);
      trades.push(trade(t, i % 3 === 0 ? 'sell' : 'buy', 10)); // a common lot size, irregular timing, mixed sides
    }
    const p = findPattern(toExecutions(trades), 'buy', defaults, NOW);
    expect(p === null || p.confidence < defaults.minConfidence).toBe(true);
  });

  it('merges fills of one taker order into one execution', () => {
    const fills = [
      trade(1000, 'buy', 1, 100),
      trade(1000, 'buy', 3, 101),
      trade(1000, 'buy', 1, 102),
      trade(2000, 'buy', 2),
    ];
    const ex = toExecutions(fills);
    expect(ex).toHaveLength(2);
    expect(ex[0]).toMatchObject({ ts: 1000, size: 5 });
    expect(ex[0]!.price).toBeCloseTo((100 + 303 + 102) / 5, 12);
  });

  it('marks a pattern completed when slices stopped', () => {
    const p = findPattern(
      toExecutions(twapTrades(15, 50, 20_000, { endAgoMs: 10 * 60_000 })),
      'buy',
      defaults,
      NOW,
    )!;
    expect(p.status).toBe('completed');
  });

  it('requires enough slices and duration', () => {
    expect(findPattern(toExecutions(twapTrades(5, 50, 30_000)), 'buy', defaults, NOW)).toBeNull();
    expect(findPattern(toExecutions(twapTrades(15, 50, 1_000)), 'buy', defaults, NOW)).toBeNull(); // 14 s total
  });
});

describe('TWAP scanner', () => {
  it('reports a heuristic pattern labelled as an algorithmic assumption', () => {
    const buffer = new TradeBuffer(30 * 60_000);
    buffer.add(twapTrades(20, 50, 30_000, { jitter: 1_000 }));
    const c = evaluateTwap(viewFor('bybit', 'XUSDT'), defaults, buffer, null, NOW).candidates[0]!;
    expect(c.key).toBe('bybit:XUSDT:BUY');
    const d = c.data as TwapData;
    expect(d).toMatchObject({
      kind: 'heuristic',
      side: 'BUY',
      status: 'active',
      wallet: null,
      executedPct: null,
    });
    expect(d.label).toMatch(/algorithmic assumption/);
    expect(d.priceChangePct).toBeCloseTo(2, 9); // mark 102 vs first slice 100
    const html = formatTwap(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 });
    for (const s of [
      'Possible TWAP / DCA',
      'algorithmic assumption',
      'confidence',
      'Average execution price',
      'price change since start',
      'Market cap',
      'not available on this exchange',
    ])
      expect(html).toContain(s);
  });

  it('reports Hyperliquid zero-hash slices as exchange-confirmed with the order from userTwapHistory', () => {
    const wallet = '0xAbC0000000000000000000000000000000000001';
    const zero = '0x' + '0'.repeat(64);
    const trades = Array.from({ length: 6 }, (_, i) =>
      trade(NOW - 60_000 + i * 10_000, 'buy', 100, 100, 'hyperliquid', {
        symbol: 'BTC',
        hash: zero,
        users: [wallet, '0xmaker'],
      }),
    );
    expect(confirmedGroups(trades)[0]).toMatchObject({ wallet: wallet.toLowerCase(), side: 'buy' });
    const order: TwapOrder = {
      coin: 'BTC',
      user: wallet.toLowerCase(),
      side: 'B',
      sz: 2000,
      executedSz: 600,
      executedNtl: 60_000,
      minutes: 30,
      randomize: true,
      reduceOnly: false,
      startedAt: NOW - 300_000,
      status: 'activated',
      statusAt: NOW - 300_000,
    };
    const watched: string[] = [];
    const watcher = { watch: (u: string) => void watched.push(u), orders: () => [order] };
    const buffer = new TradeBuffer(30 * 60_000);
    buffer.add(trades);
    const c = evaluateTwap(viewFor('hyperliquid', 'BTC'), defaults, buffer, watcher, NOW).candidates[0]!;
    expect(watched).toEqual([wallet.toLowerCase()]);
    const d = c.data as TwapData;
    // An active order: Hyperliquid reports no progress yet, so show time elapsed and what we saw.
    expect(d).toMatchObject({
      kind: 'confirmed',
      status: 'active',
      wallet: wallet.toLowerCase(),
      executedPct: null,
      executedSource: 'observed',
      executedNotional: 60_000,
      walletTwapCount: 1,
    });
    expect(d.elapsedPct).toBeCloseTo((300_000 / 1_800_000) * 100, 9);
    expect(d.orderNotional).toBeCloseTo(2000 * 102, 9);
    expect(d.twap).toMatchObject({ minutes: 30, randomize: true });
    const html = formatTwap(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 });
    expect(html).toContain('TWAP (exchange-confirmed)');
    expect(html).toContain(wallet.toLowerCase());
    expect(html).toContain('of its scheduled time elapsed');

    // Once finished, the exchange's own executed figures are used.
    const done = { ...order, status: 'finished', executedSz: 2000, executedNtl: 201_000 };
    const finished = evaluateTwap(
      viewFor('hyperliquid', 'BTC'),
      defaults,
      buffer,
      { watch: () => undefined, orders: () => [done] },
      NOW,
    ).candidates[0]!.data as TwapData;
    expect(finished).toMatchObject({
      status: 'completed',
      executedPct: 100,
      executedSource: 'exchange',
      executedNotional: 201_000,
      elapsedPct: null,
    });
  });

  it('parses the documented WsTwapHistory shape', () => {
    const orders = parseTwapHistory([
      {
        state: {
          coin: 'ETH',
          user: '0x1',
          side: 'A',
          sz: 10,
          executedSz: 4,
          executedNtl: 7_200,
          minutes: 60,
          reduceOnly: false,
          randomize: false,
          timestamp: 5,
        },
        status: { status: 'finished', description: '' },
        time: 9,
      },
      { nonsense: true },
    ]);
    expect(orders).toEqual([
      {
        coin: 'ETH',
        user: '0x1',
        side: 'A',
        sz: 10,
        executedSz: 4,
        executedNtl: 7200,
        minutes: 60,
        randomize: false,
        reduceOnly: false,
        startedAt: 5,
        status: 'finished',
        statusAt: 9,
      },
    ]);
  });
});

describe('TradeBuffer', () => {
  it('keeps trades sorted and trims by window', () => {
    const b = new TradeBuffer(60_000);
    b.add([trade(NOW - 30_000, 'buy', 1), trade(NOW - 90_000, 'buy', 1), trade(NOW - 10_000, 'sell', 1)]);
    expect(b.get('bybit', 'XUSDT').map((t) => t.ts)).toEqual([NOW - 90_000, NOW - 30_000, NOW - 10_000]);
    b.trim(NOW);
    expect(b.get('bybit', 'XUSDT')).toHaveLength(2);
  });
});

describe('TWAP thresholds (Stage 7)', () => {
  it('raises the notional floor to a share of 24 h turnover', () => {
    expect(stage7.minConfidence).toBe(0.75);
    // 0.05 % of $500M = $250k > the $25k floor
    expect(twapNotionalThreshold(stage7, 5e8)).toBeCloseTo(250_000, 6);
    // small cap: 0.05 % of $10M = $5k < floor
    expect(twapNotionalThreshold(stage7, 1e7)).toBe(25_000);
    // no turnover figure: only the floor
    expect(twapNotionalThreshold(stage7, null)).toBe(25_000);
  });

  it('keeps a $100k pattern on a big coin as hold-only and opens it on a small one', () => {
    const buffer = new TradeBuffer(30 * 60_000);
    buffer.add(twapTrades(20, 50, 30_000, { jitter: 1_000 }));
    const s = { ...stage7, minConfidence: 0.6 };
    // $500M turnover → threshold $250k → strength 0.4 < resolveRatio 0.5: nothing
    expect(evaluateTwap(viewFor('bybit', 'XUSDT'), s, buffer, null, NOW).candidates).toHaveLength(0);
    // with the share switched off the floor applies: $100k / $25k = 4× → opens (and is "high")
    const [c] = evaluateTwap(
      viewFor('bybit', 'XUSDT'),
      { ...s, minNotionalPctOfTurnover: 0 },
      buffer,
      null,
      NOW,
    ).candidates;
    expect(c!.strength).toBeCloseTo(4, 1);
  });
});

describe('TWAP, Stage 7 Phase 2D', () => {
  const wallet = '0xabc0000000000000000000000000000000000002';
  const zero = '0x' + '0'.repeat(64);
  const slices = Array.from({ length: 6 }, (_, i) =>
    trade(NOW - 60_000 + i * 10_000, 'sell', 100, 100, 'hyperliquid', {
      symbol: 'BTC',
      hash: zero,
      users: ['0xmaker', wallet],
    }),
  );
  const order: TwapOrder = {
    coin: 'BTC',
    user: wallet,
    side: 'A',
    sz: 2000,
    executedSz: 0,
    executedNtl: 0,
    minutes: 30,
    randomize: false,
    reduceOnly: false,
    startedAt: NOW - 600_000,
    status: 'activated',
    statusAt: NOW - 600_000,
  };

  it('price impact in the order direction and remaining size (upper bound from observed slices)', () => {
    const buffer = new TradeBuffer(30 * 60_000);
    buffer.add(slices);
    const c = evaluateTwap(
      viewFor('hyperliquid', 'BTC'),
      defaults,
      buffer,
      { watch: () => undefined, orders: () => [order] },
      NOW,
    ).candidates[0]!;
    const d = c.data as TwapData;
    // SELL order, price up 2 % since the first slice: moved against it
    expect(d.impactPct).toBeCloseTo(-2, 9);
    expect(d.remaining).toMatchObject({ qty: 1400, basis: 'upper_bound' });
    expect(d.remaining!.minutes).toBeCloseTo(20, 9);
    expect(d.remaining!.notional).toBeCloseTo(1400 * 102, 9);
    const html = formatTwap(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 });
    expect(html).toContain('Price impact so far');
    expect(html).toContain('Remaining: at most');
  });

  it('uses the wallet fill history when it shows more than the slices seen', () => {
    const buffer = new TradeBuffer(30 * 60_000);
    buffer.add(slices);
    const requested: string[] = [];
    const fills = {
      request: (w: string) => void requested.push(w),
      orders: () => ({
        at: NOW,
        orders: [
          {
            twapId: 7,
            coin: 'BTC',
            side: 'A',
            executedSz: 900,
            executedNtl: 90_500,
            fills: 30,
            firstTs: NOW - 590_000,
            lastTs: NOW - 5_000,
            complete: true,
          },
        ],
      }),
    };
    const d = evaluateTwap(
      viewFor('hyperliquid', 'BTC'),
      defaults,
      buffer,
      { watch: () => undefined, orders: () => [order] },
      NOW,
      fills,
    ).candidates[0]!.data as TwapData;
    expect(requested).toEqual([wallet]);
    expect(d).toMatchObject({ executedSource: 'fills', executedNotional: 90_500, executedQty: 900 });
    expect(d.remaining).toMatchObject({ qty: 1100, basis: 'exchange' });
    const off = evaluateTwap(
      viewFor('hyperliquid', 'BTC'),
      { ...defaults, hyperliquidFillHistory: false },
      buffer,
      null,
      NOW,
      fills,
    );
    expect(off.candidates[0]!.data).toMatchObject({ executedSource: 'observed' });
  });

  it('heuristic patterns have no remaining size; Binance uses its own settings', () => {
    const buffer = new TradeBuffer(30 * 60_000);
    buffer.add(
      twapTrades(20, 50, 30_000, { jitter: 1_000 }).map((t) => ({ ...t, exchange: 'binance' as const })),
    );
    const v = viewFor('binance', 'XUSDT');
    const c = evaluateTwap(v, defaults, buffer, null, NOW).candidates[0]!;
    expect((c.data as TwapData).remaining).toBeNull();
    expect(formatTwap(c, { state: 'active', firstSeenAt: NOW, updatedAt: NOW, updates: 0 })).toContain(
      'Remaining size: unknown',
    );
    const strict = { ...defaults, binance: { ...defaults.binance, minSlices: 30 } };
    expect(evaluateTwap(v, strict, buffer, null, NOW).candidates).toHaveLength(0);
  });
});

describe('Hyperliquid TWAP fill history', () => {
  const recorded = JSON.parse(
    readFileSync(new URL('../fixtures/hyperliquid-twap-slice-fills.json', import.meta.url), 'utf8'),
  );

  it('sums the recorded userTwapSliceFills per TWAP order', () => {
    const orders = summarizeTwapFills(recorded);
    expect(orders.length).toBeGreaterThan(0);
    const total = orders.reduce((n, o) => n + o.fills, 0);
    expect(total).toBe(recorded.length);
    const o = orders[0]!;
    const own = recorded.filter((e: { twapId: number }) => e.twapId === o.twapId);
    expect(o.executedSz).toBeCloseTo(
      own.reduce((n: number, e: { fill: { sz: string } }) => n + Number(e.fill.sz), 0),
      6,
    );
    // 50 entries (< 2000): nothing truncated
    expect(orders.every((x) => x.complete)).toBe(true);
    expect(summarizeTwapFills({})).toEqual([]);
  });

  it('marks the oldest order of a full response as a lower bound', () => {
    const full = Array.from({ length: TWAP_FILLS_MAX }, (_, i) => ({
      twapId: i < 10 ? 1 : 2,
      fill: { coin: 'X', px: '1', sz: '1', side: 'B', time: 1000 + i },
    }));
    const byId = Object.fromEntries(summarizeTwapFills(full).map((o) => [o.twapId, o.complete]));
    expect(byId).toEqual({ 1: false, 2: true });
  });

  it('queues one wallet per request and does not repeat a fresh one', async () => {
    const sent: unknown[] = [];
    const q = new TwapFillQueue(
      { request: async (r) => (sent.push(r.body), full1) },
      createLogger({ service: 'test', level: 'silent' }),
    );
    const full1 = recorded;
    q.request('0xA', NOW);
    q.request('0xa', NOW);
    q.request('0xB', NOW);
    expect(q.queued()).toBe(2);
    await q.next(NOW);
    expect(sent).toEqual([{ type: 'userTwapSliceFills', user: '0xa' }]);
    expect(q.orders('0xA')!.orders.length).toBeGreaterThan(0);
    q.request('0xa', NOW + 60_000); // fetched a minute ago: not again
    expect(q.queued()).toBe(1);
  });
});
