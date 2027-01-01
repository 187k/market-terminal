import { describe, expect, it } from 'vitest';
import type { ControlCandle } from '@mip/analytics';
import { DEFAULT_TAKER_FEES, type SimPlan } from '@mip/core';
import type { PrismaClient } from '@mip/db';
import type { Quotes } from '../../apps/simulator/src/quotes.js';
import { EXTRA_SLIPPAGE_PCT, Places, runPlan, type PastMarket } from './account.js';
import { sessionsOf } from './inventory.js';
import { FLOW_LAG_MS, pastFlow, pastHistory, pastLiquidations, universeFrom, type Clock } from './past.js';
import { PastContext } from './replay.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2027, 0, 4, 12);

const candle = (openTime: number, p: Partial<ControlCandle> = {}): ControlCandle => ({
  openTime,
  open: 100,
  high: 100.1,
  low: 99.9,
  close: 100,
  ...p,
});
const flat = (n: number, change: Record<number, Partial<ControlCandle>> = {}) =>
  Array.from({ length: n }, (_, i) => candle(T0 + i * MIN, change[i]));

function market(
  p: Partial<Record<string, ControlCandle[]>>,
  half: Record<string, number | null> = {},
): PastMarket {
  return {
    halfSpreadPct: (ex) => (ex in half ? half[ex]! : 0.01),
    candles: async (ex, _s, from) => (p[ex] ?? []).filter((c) => c.openTime >= from),
    funding: async () => [],
    multiplier: () => 1,
    quote: (ex) => (ex === 'hyperliquid' ? 'USDC' : 'USDT'),
  };
}
const leg = (exchange: 'okx' | 'bybit' | 'hyperliquid', side: 1 | -1 = 1) => ({
  exchange,
  symbol: 'ETH',
  side,
  notionalUsd: 1_000,
});
const plan = (p: Partial<SimPlan> = {}): SimPlan => ({
  legs: [leg('okx')],
  stop: { kind: 'pct', pct: 2 },
  target: null,
  refPrice: null,
  exitAt: null,
  holdMs: HOUR,
  cancelOnEnd: null,
  reason: '',
  ...p,
});

describe('runPlan', () => {
  it('enters at the next minute and charges fees and the assumed slippage twice', async () => {
    const out = await runPlan(plan(), T0 + 45_000, market({ okx: flat(120, { 1: { open: 100 } }) }));
    if (!('trade' in out)) throw new Error(JSON.stringify(out));
    expect(out.trade.reason).toBe('time');
    expect(out.trade.netPct).toBeCloseTo(-2 * (DEFAULT_TAKER_FEES.okx * 100 + 0.01 + EXTRA_SLIPPAGE_PCT), 9);
  });

  it('never uses a price from before the entry', async () => {
    // A crash in the minute of the decision must not stop a trade that is entered afterwards.
    const out = await runPlan(plan(), T0 + 45_000, market({ okx: flat(120, { 0: { low: 50 } }) }));
    expect('trade' in out && out.trade.reason).toBe('time');
  });

  it('takes a stop at the worst price of its minute', async () => {
    const out = await runPlan(plan(), T0, market({ okx: flat(120, { 30: { low: 95 } }) }));
    if (!('trade' in out)) throw new Error('no trade');
    expect(out.trade.reason).toBe('stop');
    expect(out.trade.exitAt).toBe(T0 + 31 * MIN);
    expect(out.trade.netPct).toBeLessThan(-5);
  });

  it('chooses the exchange where entering is cheapest', async () => {
    const both = { legs: [leg('okx')], stop: null, target: null, refPrice: null };
    const out = await runPlan(
      plan({ options: [both, { ...both, legs: [leg('bybit')] }] }),
      T0,
      market({ okx: flat(120), bybit: flat(120) }, { okx: 0.15, bybit: 0.01 }),
    );
    expect('trade' in out && out.trade.exchange).toBe('bybit');
  });

  it('refuses a wide spread, a missing price and an unconvertible currency', async () => {
    const c = { okx: flat(120), hyperliquid: flat(120) };
    expect(await runPlan(plan(), T0, market(c, { okx: 0.25 }))).toMatchObject({ skip: 'too_thin' });
    expect(await runPlan(plan(), T0, market(c, { okx: null }))).toMatchObject({ skip: 'stale' });
    expect(await runPlan(plan({ legs: [leg('hyperliquid')] }), T0, market(c))).toMatchObject({
      skip: 'stale',
      detail: 'no stored USDC rate for hyperliquid',
    });
  });

  it('gives no result when the data ends before the exit', async () => {
    expect(await runPlan(plan(), T0, market({ okx: flat(30) }))).toHaveProperty('unfinished');
    // Also when a stop was hit before: only losers would be counted otherwise.
    expect(await runPlan(plan(), T0, market({ okx: flat(30, { 5: { low: 90 } }) }))).toHaveProperty(
      'unfinished',
    );
  });

  it('cancels when the price has passed the stop or the target before the entry', async () => {
    const m = market({ okx: flat(120) });
    expect(await runPlan(plan({ stop: { kind: 'price', price: 101 } }), T0, m)).toMatchObject({
      skip: 'rule',
    });
    expect(await runPlan(plan({ stop: null, target: { kind: 'price', price: 99 } }), T0, m)).toMatchObject({
      skip: 'rule',
    });
  });

  it("leaves when the strategy's own rule fires, and not later", async () => {
    const out = await runPlan(plan(), T0, market({ okx: flat(120) }), () => T0 + 10 * MIN);
    expect('trade' in out && [out.trade.reason, out.trade.exitAt]).toEqual(['strategy', T0 + 10 * MIN]);
  });
});

it('keeps five places and one trade per coin', () => {
  const p = new Places();
  for (const a of ['A', 'B', 'C', 'D', 'E']) p.take(a, T0 + HOUR);
  expect(p.blocked('F', T0)).toBe('5 trades are already open');
  expect(p.blocked('A', T0)).toBe('a trade on A is already open');
  expect(p.blocked('A', T0 + HOUR)).toBeNull();
});

it('groups recorded minutes into stretches', () => {
  const s = sessionsOf([0, 1, 2, 30, 31].map((m) => T0 + m * MIN));
  expect(s.map((x) => x.minutes)).toEqual([3, 2]);
});

it('connects contracts of one coin, and refuses to run when nothing is connected', () => {
  const row = (exchange: string, assetId: string) => ({
    exchange,
    symbol: `X-${exchange}`,
    assetId,
    asset: 'X',
  });
  expect(universeFrom([row('okx', 'x'), row('gate', 'x')]).assets).toHaveLength(1);
  expect(() => universeFrom([row('okx', 'a'), row('gate', 'b')])).toThrow('do not connect');
});

describe('no look into the future', () => {
  /** Answers every query and keeps the upper time limit it was asked with. */
  const asked: { model: string; until: number }[] = [];
  const spy = (model: string, field: string) => ({
    findMany: async (q: { where: Record<string, { lte?: Date }> }) => {
      asked.push({ model, until: q.where[field]?.lte?.getTime() ?? Number.POSITIVE_INFINITY });
      return [];
    },
  });
  const prisma = {
    marketSnapshot: spy('snapshots', 'ts'),
    tradeFlow1m: spy('flow', 'openTime'),
    liquidation: spy('liquidations', 'ts'),
    liquidationFeedMinute: spy('feed', 'ts'),
    leadLagMove: spy('moves', 'ts'),
  } as unknown as PrismaClient;
  const clock: Clock = { now: T0 };

  it('asks every source only for what was stored by then', async () => {
    asked.length = 0;
    await pastHistory(prisma, clock).since(0);
    await pastFlow(prisma, clock).since(0);
    await pastLiquidations(prisma, clock).events(null, 0);
    await pastLiquidations(prisma, clock).feedMinutes(0);
    const ctx = new PastContext(
      prisma,
      clock,
      { series: () => [] },
      { minutes: () => [] },
      { sigma: () => null },
      new Map(),
    );
    await ctx.refreshLagging();
    expect(asked.map((a) => a.model)).toEqual(['snapshots', 'flow', 'liquidations', 'feed', 'moves']);
    for (const a of asked) expect(a.until, a.model).toBeLessThanOrEqual(T0);
    // The newest minute of trade flow is the one that ended at the clock, used 30 s later.
    expect(asked.find((a) => a.model === 'flow')!.until).toBe(T0 - FLOW_LAG_MS);
  });

  it('does not show a strategy a snapshot newer than the clock', async () => {
    const point = (ts: number) => ({
      ts,
      last: ts,
      mark: null,
      openInterest: null,
      fundingRate: null,
      fundingInterval: null,
      nextFundingTime: null,
    });
    const series = () => [point(T0 - MIN), point(T0 + MIN)];
    const ctx = new PastContext(
      prisma,
      clock,
      { series },
      { minutes: () => [] },
      { sigma: () => null },
      new Map(),
    );
    expect((await ctx.past('okx', 'ETH', T0 + 30_000))?.ts).toBe(T0 - MIN);
    expect(await ctx.past('okx', 'ETH', T0 + 2 * MIN)).toBeNull();
  });

  it('assumes no USDC rate', () => {
    const ctx = new PastContext(
      prisma,
      clock,
      { series: () => [] },
      { minutes: () => [] },
      { sigma: () => null },
      new Map(),
    );
    expect(ctx.rate()).toBeNull();
    expect(ctx.quotes()).toEqual(new Map() as Quotes);
  });
});
