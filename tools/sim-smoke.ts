// Development check of the demo-trading broker (Stage 8) against the running collector: opens, holds,
// restarts and closes a few virtual positions at real order-book prices, then recomputes the ledger.
//
//   npm run sim:smoke            (needs the stack running and REDIS_URL / DATABASE_URL in .env)
//   npm run sim:smoke -- --long  holds over the next full hour (Hyperliquid funding) with a pause of
//                                100 s in between, which has to be replayed from the stored candles
//   npm run sim:smoke -- --pause the same pause without waiting for the hour (about 20 minutes)
//   npm run sim:smoke -- --strategies  strategy B6 decides now on every coin with expensive funding, as
//                                if it settled in an hour, and A1 on five coins as if their funding were
//                                0.1 % per interval; closes after 90 s
//   … --keep                     leaves the throwaway database for a look (the next run drops it)
//
// It works in its own database "<name>_simsmoke", created for the run and dropped afterwards, so the
// real virtual accounts never see it. Exchange traffic: a handful of public order books through the
// simulator's own guarded, rate-limited fetcher. Virtual money only.
import { execSync } from 'node:child_process';
import path from 'node:path';
import {
  connectRedis,
  createRedis,
  readQuoteRate,
  readRestPauses,
  readSpotView,
  readView,
  writeRestPause,
} from '@mip/bus';
import { DepthFetcher } from '@mip/connectors';
import { createLogger, loadDotEnv, simSpotTakerFee, simTakerFee, type SimPlan } from '@mip/core';
import { createPrismaClient } from '@mip/db';
import { moneyText } from '@mip/analytics';
import { guardedFetch, SimBooks } from '../apps/simulator/src/books.js';
import { SimBroker } from '../apps/simulator/src/broker.js';
import { FundingBooker } from '../apps/simulator/src/funding.js';
import { LiveContext } from '../apps/simulator/src/context.js';
import { quotesOf, spotPairsOf, spotQuotesOf, type Quote } from '../apps/simulator/src/quotes.js';
import { B6B, B6BH } from '../apps/simulator/src/strategies/funding-time.js';
import { SpotCarryWatch } from '../apps/simulator/src/strategies/spot-carry.js';
import { PrismaSimStore } from '../apps/simulator/src/store.js';
import type { VariantDef } from '../apps/simulator/src/registry.js';
import { verifySimulator } from './verify-sim.js';

loadDotEnv();
const base = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!base || !redisUrl) throw new Error('REDIS_URL and DATABASE_URL must be set (.env)');
const url = new URL(base);
const smokeDb = `${url.pathname.slice(1)}_simsmoke`;
if (!/^[a-z0-9_]+_simsmoke$/i.test(smokeDb)) throw new Error('unexpected database name');
const smokeUrl = Object.assign(new URL(base), { pathname: `/${smokeDb}` }).toString();
const logger = createLogger({ service: 'sim-smoke', level: 'warn' });
const overHour = process.argv.includes('--long');
const long = overHour || process.argv.includes('--pause');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const admin = createPrismaClient(base);
await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${smokeDb}" WITH (FORCE)`);
await admin.$executeRawUnsafe(`CREATE DATABASE "${smokeDb}"`);
execSync('npx prisma migrate deploy', {
  cwd: path.resolve('packages/db'),
  env: { ...process.env, DATABASE_URL: smokeUrl },
  stdio: 'ignore',
});
const prisma = createPrismaClient(smokeUrl);
const redis = createRedis(redisUrl, logger, 'sim-smoke');
await connectRedis(redis);
let exitCode = 1;
try {
  const real = new PrismaSimStore(admin);
  // The ledger is the throwaway one; candles, settlements and marks are the collector's.
  const store = new (class extends PrismaSimStore {
    override candles = (...a: Parameters<PrismaSimStore['candles']>) => real.candles(...a);
    override settlements = (...a: Parameters<PrismaSimStore['settlements']>) => real.settlements(...a);
    override lastSettlement = (...a: Parameters<PrismaSimStore['lastSettlement']>) =>
      real.lastSettlement(...a);
    override markBefore = (...a: Parameters<PrismaSimStore['markBefore']>) => real.markBefore(...a);
  })(prisma);
  let rate = await readQuoteRate(redis);
  const depth = new DepthFetcher(logger, 1_000, {}, undefined, {
    share: (ex) => (ex === 'mexc' || ex === 'okx' ? 0.3 : 0.1),
    fetch: guardedFetch(),
  });
  const books = new SimBooks(depth, {
    read: async (scope) => (await readRestPauses(redis, [scope]))[scope] ?? null,
    write: (scope, until) => writeRestPause(redis, scope, until),
  });
  const variant: VariantDef = {
    id: 'SMOKE',
    name: 'Broker check',
    rules: 1,
    hypothesis: 'broker check',
    description: [],
    wave: 1,
    params: {},
    scanner: null,
    hedged: false,
    horizonMs: 3_600_000,
  };
  const accounts = (await store.syncVariants([variant], new Map(), Date.now()))[0]!.accounts;
  const again = (await store.syncVariants([variant], new Map(), Date.now()))[0]!.accounts;
  if (accounts.length !== 3 || again.length !== 3) throw new Error('expected three accounts, once');
  const create = async () => {
    const b = new SimBroker({
      store,
      books,
      fees: {
        taker: (ex, now, market) =>
          market === 'spot' ? simSpotTakerFee(ex, {}) : simTakerFee(ex, null, {}, now),
      },
      rate: () => rate,
      logger,
    });
    console.log('restored:', await b.restore(await store.busyAccounts().then((x) => [...accounts, ...x])));
    return b;
  };
  let broker = await create();
  const view = await readView(redis);
  const symbols = (asset: string) => view.universe?.assets.find((a) => a.symbol === asset)?.instruments ?? [];
  const leg = (asset: string, exchange: string, side: 1 | -1) => {
    const i = symbols(asset).find((x) => x.exchange === exchange);
    return i ? [{ exchange: i.exchange, symbol: i.symbol, side, notionalUsd: 1_000 }] : [];
  };
  const spotRows = (await readSpotView(redis)).rows;
  const nextHour = Math.ceil(Date.now() / 3_600_000) * 3_600_000;
  const plan = (legs: SimPlan['legs'], p: Partial<SimPlan> = {}): SimPlan => ({
    legs,
    stop: { kind: 'pct', pct: 5 },
    target: { kind: 'pct', pct: 5 },
    exitAt: null,
    ...(long
      ? { holdMs: null, exitAt: overHour ? nextHour + 5 * 60_000 : Date.now() + 4 * 60_000 }
      : { holdMs: 60_000 }),
    refPrice: null,
    cancelOnEnd: null,
    reason: 'smoke test',
    ...p,
  });
  const plans: [string, SimPlan][] = [
    ...['bybit', 'binance', 'mexc', 'hyperliquid', 'bitget', 'bingx', 'gate', 'okx'].map(
      (ex, n): [string, SimPlan] => [`ETH ${ex}`, plan(leg('ETH', ex, n % 2 ? -1 : 1))],
    ),
    [
      'PEPE pair',
      plan([...leg('PEPE', 'bybit', 1), ...leg('PEPE', 'hyperliquid', -1)], { stop: null, target: null }),
    ],
    // Spot bought, perpetual sold on the same exchange (A1's trade, phase 5).
    ...(['bybit', 'binance', 'okx'] as const).map((ex, n): [string, SimPlan] => {
      const perp = leg(['ETH', 'SOL', 'PEPE'][n]!, ex, -1);
      const spot = spotRows.find(
        (r) => r.instrument.exchange === ex && r.instrument.perp === perp[0]?.symbol,
      );
      return [
        `spot ${ex}`,
        plan(
          spot
            ? [
                {
                  exchange: ex,
                  symbol: spot.instrument.symbol,
                  market: 'spot',
                  side: 1,
                  notionalUsd: 1_000,
                },
                ...perp,
              ]
            : [],
          { stop: null, target: null },
        ),
      ];
    }),
    ['tight stop', plan(leg('SOL', 'bybit', 1), { stop: { kind: 'pct', pct: 0.0001 }, holdMs: 120_000 })],
  ];
  if (process.argv.includes('--strategies')) {
    const ctx = new LiveContext(admin, () => rate, logger);
    ctx.setQuotes(quotesOf(await readView(redis)));
    await ctx.loadSettings();
    await ctx.refresh(Date.now());
    await ctx.refreshSlow(Date.now());
    const hot = new Map<string, Quote>();
    for (const q of ctx.quotes().values()) {
      const seen = hot.get(q.assetId);
      if (
        Math.abs(q.fundingRate ?? 0) >= 0.001 &&
        Math.abs(q.fundingRate!) > Math.abs(seen?.fundingRate ?? 0)
      )
        hot.set(q.assetId, q);
    }
    plans.length = 0;
    for (const q of hot.values())
      for (const def of [B6B, B6BH]) {
        const d = await def.onSettlement!(
          {
            asset: q.asset,
            assetId: q.assetId,
            settleAt: Date.now() + 3_600_000,
            rate: q.fundingRate!,
            exchange: q.exchange,
            symbol: q.symbol,
            hours: q.fundingHours,
            conflict: false,
          },
          ctx,
        );
        if (d && 'plan' in d)
          plans.push([`${def.id} ${q.asset}`, { ...d.plan, exitAt: Date.now() + 90_000 }]);
        else console.log(`${def.id} ${q.asset}: ${d && 'declined' in d ? d.declined : 'no decision'}`);
      }
    // A1 decides on real prices, books and settlement history; only the funding rate is assumed.
    const spotView = await readSpotView(redis);
    const assumed = ['ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'];
    const pairs = spotPairsOf(spotView, spotQuotesOf(spotView), ctx.quotes())
      .filter((p) => assumed.includes(p.spot.asset))
      .map((p) => ({ ...p, perp: { ...p.perp, fundingRate: 0.001 } }));
    const look = new LiveContext(admin, () => rate, logger, {
      pairs: () => pairs,
      feeRate: (q) =>
        q.market === 'spot'
          ? simSpotTakerFee(q.exchange, {}).rate
          : simTakerFee(q.exchange, null, {}, Date.now()).rate,
      book: (q) => books.book(q.exchange, q.symbol, q.contractSize, q.market),
    });
    look.setQuotes(ctx.quotes());
    await look.refresh(Date.now());
    const watch = new SpotCarryWatch();
    for (const d of [...(await watch.run(look)), ...(await watch.run(look))]) {
      if ('plan' in d) plans.unshift([`A1 ${d.asset}`, { ...d.plan, holdMs: 90_000 }]);
      console.log(`A1 ${d.asset}: ${'plan' in d ? d.plan.reason : d.declined}`);
    }
    console.log(`btc 24h ${ctx.btc24hPct()?.toFixed(2)} %, ${plans.length} plans from ${hot.size} coins`);
  }
  const now = Date.now();
  // Three accounts of five trades hold them all; the coin name only has to differ within an account.
  const rows = plans
    .filter(([, p]) => p.legs.length > 0)
    .map(([name, p], n) => ({
      accountId: accounts[n % 3]!.id,
      dedupeKey: name,
      triggerId: null,
      asset: name,
      decidedAt: now,
      plannedAt: now + 2_000,
      priority: 0,
      plan: p,
      signal: { smoke: true },
    }));
  console.log('intents:', await broker.submit(rows), 'repeated:', await broker.submit(rows));
  const started = Date.now();
  let restarted = false;
  let paused = false;
  const booker = new FundingBooker({
    store,
    rate: () => rate,
    onBooked: (...a) => broker.onFunding(...a),
    logger,
  });
  const limitMs = overHour ? nextHour + 35 * 60_000 - started : long ? 30 * 60_000 : 100_000;
  while (Date.now() - started < limitMs) {
    rate = (await readQuoteRate(redis)) ?? rate;
    const [now1, spot1] = [await readView(redis), spotQuotesOf(await readSpotView(redis))];
    broker.tick(now1, Date.now(), spot1);
    if (!restarted && Date.now() - started > 25_000) {
      await broker.settle();
      console.log(`restart with ${broker.openTrades.length} open trades`);
      broker = await create();
      restarted = true;
    }
    if (long && restarted && !paused) {
      console.log('pause of 100 s');
      await wait(100_000);
      paused = true;
    }
    if (long) await booker.run(Date.now());
    if (restarted && broker.openTrades.length === 0) {
      if (!long || (await store.provisionalTrades()).length === 0) break;
    }
    await wait(1_000);
  }
  await broker.settle();
  for (const i of await prisma.simIntent.findMany({ where: { status: 'skipped' } }))
    console.log(`skipped  ${i.asset.padEnd(16)} ${i.skipReason}: ${i.detail}`);
  for (const t of await prisma.simTrade.findMany({
    include: { legs: { include: { fills: true } } },
    orderBy: { id: 'asc' },
  })) {
    const held = t.closedAt ? Math.round((t.closedAt.getTime() - t.openedAt.getTime()) / 1000) : null;
    console.log(
      `${t.status.padEnd(8)} ${t.asset.padEnd(16)} exit=${t.exitReason ?? '—'} held=${held}s delay=${t.openedAt.getTime() - t.plannedAt.getTime()}ms notional=${t.notionalUsd} gross=${t.grossUsd} fees=${t.feesUsd} slippage=${t.slippageUsd} net=${t.netUsd} ${JSON.stringify(t.flags)} ${t.legs.flatMap((l) => l.fills.map((f) => `${l.exchange}${l.market === 'spot' ? ' spot' : ''}:${f.source}@${f.price}`)).join(' ')}`,
    );
  }
  for (const f of await prisma.simFunding.findMany({ include: { leg: true }, orderBy: { id: 'asc' } }))
    console.log(
      `funding  ${f.leg.exchange.padEnd(12)} ${f.leg.symbol} side=${f.leg.side} ${f.settleAt.toISOString()} ${f.status} rate=${f.rate} mark=${f.mark} (${f.markSource}) amount=${f.amountUsd}`,
    );
  console.log('order-book requests:', books.stats);
  const report = await verifySimulator(prisma);
  for (const l of report.lines) console.log(l);
  for (const f of report.failures) console.log(`FAIL: ${f}`);
  for (const a of accounts) console.log(`account ${a.id}: ${moneyText((await store.balance(a.id))!)}`);
  exitCode = report.failures.length > 0 ? 1 : 0;
} finally {
  redis.disconnect();
  await prisma.$disconnect();
  if (process.argv.includes('--keep')) console.log(`kept: ${smokeDb}`);
  else await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${smokeDb}" WITH (FORCE)`);
  await admin.$disconnect();
}
process.exit(exitCode);
