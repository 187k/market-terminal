import {
  CHANNELS,
  connectRedis,
  createRedis,
  readFeeTiers,
  readQuoteRate,
  readRestPauses,
  readSpotView,
  readView,
  startHeartbeat,
  writeRestPause,
  writeSimLive,
} from '@mip/bus';
import { DepthFetcher } from '@mip/connectors';
import {
  ConfigError,
  createLogger,
  EXCHANGE_IDS,
  handleShutdown,
  loadDotEnv,
  parseEnv,
  SIM_MAIN_DELAY_SEC,
  simSpotTakerFee,
  simTakerFee,
  simulatorEnvSchema,
  type ExchangeId,
  type MarketKind,
  type QuoteRate,
  type StoredFeeTiers,
} from '@mip/core';
import { buildSimReport, createPrismaClient, loadSimReport } from '@mip/db';
import { guardedFetch, SimBooks } from './books.js';
import { SimBroker } from './broker.js';
import { LiveContext } from './context.js';
import { ControlJob } from './controls.js';
import { Coverage } from './coverage.js';
import { DailyReport, telegramSender } from './daily-report.js';
import { Director, type ActiveVariant } from './director.js';
import { FundingBooker } from './funding.js';
import { expensiveFunding, LiveValues } from './live.js';
import { quotesOf, spotPairsOf, spotQuotesOf, type SpotPair } from './quotes.js';
import { VARIANTS } from './registry.js';
import { PrismaSimStore } from './store.js';
import { spotCarryWatch } from './strategies/spot-carry.js';
import { TriggerFeed } from './trigger-feed.js';

const TICK_MS = 1_000;
const RATES_EVERY_MS = 10_000;
const FUNDING_EVERY_MS = 30_000;
const PURGE_EVERY_MS = 6 * 3_600_000;
/**
 * Of each exchange's IP limit; the other processes own the rest. MEXC and OKX allow only 10 requests in
 * 2 seconds: a tenth would be one book in 2 s, and entries of one moment would wait for each other.
 */
const REQUEST_SHARE = 0.1;
const SMALL_LIMIT_SHARE = 0.3;
/** An order book may serve entries of the same second, not later ones. */
const BOOK_CACHE_MS = 1_000;

/** Demo-trading simulator (Stage 8): virtual accounts only. It has no exchange keys and sends no orders. */
async function main(): Promise<void> {
  loadDotEnv();
  const env = parseEnv(simulatorEnvSchema);
  const logger = createLogger({ service: 'simulator', level: env.LOG_LEVEL, pretty: env.LOG_PRETTY });
  const redis = createRedis(env.REDIS_URL, logger, 'simulator');
  await connectRedis(redis);
  const subscriber = createRedis(env.REDIS_URL, logger, 'simulator-sub');
  await connectRedis(subscriber);
  const prisma = createPrismaClient(env.DATABASE_URL);
  const store = new PrismaSimStore(prisma);

  /** Runs a refresh job; logs an outage once and its end, and never overlaps with itself. */
  const guarded = (what: string, job: () => Promise<unknown>) => {
    let running = false;
    let down = false;
    return async () => {
      if (running) return;
      running = true;
      try {
        await job();
        if (down) logger.info({ what }, 'refresh works again');
        down = false;
      } catch (err) {
        if (!down) logger.warn({ what, err: (err as Error).message }, 'refresh failed');
        down = true;
      } finally {
        running = false;
      }
    };
  };

  let rate: QuoteRate | null = null;
  let tiers: StoredFeeTiers | null = null;
  const refreshRates = async () => {
    rate = await readQuoteRate(redis).catch(() => rate);
    tiers = await readFeeTiers(redis).catch(() => tiers);
  };
  await refreshRates();

  const depth = new DepthFetcher(
    logger,
    BOOK_CACHE_MS,
    env.MEXC_REST_URL ? { mexc: env.MEXC_REST_URL } : {},
    undefined,
    {
      share: (ex) => (ex === 'mexc' || ex === 'okx' ? SMALL_LIMIT_SHARE : REQUEST_SHARE),
      fetch: guardedFetch(env.MEXC_REST_URL),
    },
  );
  const books = new SimBooks(depth, {
    read: async (scope) => (await readRestPauses(redis, [scope]))[scope] ?? null,
    write: (scope, until) => writeRestPause(redis, scope, until),
  });
  const taker = (ex: ExchangeId, now: number, market: MarketKind = 'perp') =>
    market === 'spot'
      ? simSpotTakerFee(ex, env.SIM_SPOT_TAKER_FEES)
      : simTakerFee(ex, tiers, env.SIM_TAKER_FEES, now);
  let spotPairs: readonly SpotPair[] = [];
  const ctx = new LiveContext(prisma, () => rate, logger, {
    pairs: () => spotPairs,
    feeRate: (q) => taker(q.exchange, Date.now(), q.market).rate,
    book: (q) => books.book(q.exchange, q.symbol, q.contractSize, q.market),
  });
  let variants: ActiveVariant[] = [];
  const stopped = new Set<number>();
  const broker = new SimBroker({
    store,
    books,
    fees: { taker },
    rate: () => rate,
    exitRule: (id) => {
      const rule = VARIANTS.find((v) => v.id === id)?.exitRule;
      return rule ? (trade, quotes, now) => rule(trade, quotes, now, ctx) : null;
    },
    enabled: (accountId) => !stopped.has(accountId),
    logger,
  });
  const director = new Director({
    ctx,
    submit: (rows) => broker.submit(rows),
    decline: (rows, reason, detail) => broker.decline(rows, reason, detail),
    logger,
  });
  /** Versions, accounts and start / stop: at start, once a minute, and when the dashboard says so. */
  const syncVariants = async () => {
    variants = await store.syncVariants(VARIANTS, await ctx.loadSettings(), Date.now());
    for (const v of variants)
      for (const a of v.accounts) {
        if (v.enabled) stopped.delete(a.id);
        else stopped.add(a.id);
      }
    broker.setAccounts(variants.flatMap((v) => v.accounts));
    director.setVariants(variants);
  };
  await syncVariants();
  const accounts = [...variants.flatMap((v) => v.accounts), ...(await store.busyAccounts())];
  const restored = await broker.restore(accounts);
  await ctx.loadTwaps(
    broker.openTrades.map((t) => t.state.twapKey).filter((k): k is string => typeof k === 'string'),
  );
  // Prices first, so that the first refresh can already see BTC.
  ctx.setQuotes(quotesOf(await readView(redis, Date.now())));
  const refresh = guarded('context', () => ctx.refresh(Date.now()));
  const refreshSlow = guarded('volatility', () => ctx.refreshSlow(Date.now()));
  await refresh();
  await refreshSlow();

  const funding = new FundingBooker({
    store,
    rate: () => rate,
    onBooked: (...a) => broker.onFunding(...a),
    logger,
  });
  const feed = new TriggerFeed(store, (batch) => director.onTriggers(batch), logger);
  await feed.start();
  await subscriber.subscribe(CHANNELS.simTriggers, CHANNELS.simVariants, CHANNELS.settingsChanged);
  const resync = guarded('variants', syncVariants);
  subscriber.on('message', (channel: string) => {
    if (channel === CHANNELS.simTriggers) void feed.poll();
    else void resync();
  });

  const report = async () => buildSimReport(await loadSimReport(prisma), Date.now());
  const { TELEGRAM_CHAT_ID: chat, TELEGRAM_DEMO_BOT_TOKEN: token, TELEGRAM_DEMO_TOPIC_ID: topic } = env;
  const daily =
    chat && token && topic !== undefined
      ? new DailyReport({
          state: store,
          variants: report,
          figures: (from, to) => store.dayFigures(from, to, SIM_MAIN_DELAY_SEC),
          send: telegramSender(token, chat, topic),
          logger,
        })
      : null;
  const controls = new ControlJob(prisma, { taker }, (id) => id.startsWith('A'), logger);
  const runControls = guarded('controls', () => controls.run(Date.now()));
  const runDaily = guarded('daily report', async () => daily?.tick(Date.now()));
  void runControls();
  const coverage = new Coverage(store);
  const live = new LiveValues();
  let busy = false;
  let failing = false;
  const tick = async () => {
    if (busy) return; // a slow tick is skipped, never stacked
    busy = true;
    try {
      // Without spot data the perpetuals go on; positions with a spot leg wait for their price.
      const [view, spotView] = await Promise.all([
        readView(redis, Date.now()),
        readSpotView(redis, Date.now()),
      ]);
      const now = Date.now();
      const quotes = quotesOf(view);
      const spot = spotQuotesOf(spotView);
      ctx.setQuotes(quotes);
      spotPairs = spotPairsOf(spotView, spot, quotes);
      broker.tick(view, now, spot);
      // For the Live tab only: a failure here must not disturb the trading.
      const values = live.update(
        broker.openTrades,
        new Map([...quotes, ...spot]),
        rate,
        (ex, market) => taker(ex, now, market).rate,
        now,
      );
      const coins = spotPairs.length > 0 ? spotCarryWatch.coins : null;
      writeSimLive(redis, {
        ...values,
        expensive: expensiveFunding(quotes),
        spotCarry: coins === null ? null : { coins },
      }).catch(() => undefined);
      await director.onClock(now);
      const fresh = view.unusable
        ? 0
        : new Set(view.rows.map((r) => r.exchange)).size - view.staleExchanges.length;
      void coverage.tick(now, Math.max(0, Math.min(fresh, EXCHANGE_IDS.length)))?.catch(() => undefined);
      await feed.poll();
      if (failing) logger.info('simulator tick works again');
      failing = false;
    } catch (err) {
      if (!failing) logger.error({ err: (err as Error).message }, 'simulator tick failed');
      failing = true;
    } finally {
      busy = false;
    }
  };

  let fundingBusy = false;
  const runFunding = async () => {
    if (fundingBusy) return;
    fundingBusy = true;
    await funding
      .run(Date.now())
      .catch((err: Error) => logger.warn({ err: err.message }, 'booking funding failed'));
    fundingBusy = false;
  };
  const purge = async () => {
    const day = 86_400_000;
    const r = await store
      .purge(
        Date.now() - env.SIM_TRIGGER_RETENTION_DAYS * day,
        Date.now() - env.SIM_SERIES_RETENTION_DAYS * day,
      )
      .catch((err: Error) => void logger.warn({ err: err.message }, 'deleting old simulator data failed'));
    if (r && r.triggers + r.series > 0) logger.info(r, 'old simulator data deleted');
  };
  void purge();

  const timers = [
    setInterval(() => void tick(), TICK_MS),
    setInterval(() => void refreshRates(), RATES_EVERY_MS),
    setInterval(() => void runFunding(), FUNDING_EVERY_MS),
    setInterval(() => void purge(), PURGE_EVERY_MS),
    setInterval(() => void resync(), 60_000),
    setInterval(() => void refresh(), 5 * 60_000),
    setInterval(() => void refreshSlow(), 3_600_000),
    setInterval(() => void runControls(), 3_600_000),
    setInterval(() => void runDaily(), 60_000),
  ];
  const stopHeartbeat = startHeartbeat(redis, 'simulator', logger);

  handleShutdown(logger, async () => {
    for (const t of timers) clearInterval(t);
    await director.settle();
    await broker.settle();
    await stopHeartbeat();
    await subscriber.quit();
    await redis.quit();
    await prisma.$disconnect();
  });
  logger.info(
    {
      variants: variants.length,
      accounts: accounts.length,
      ...restored,
      ownFees: Object.keys(env.SIM_TAKER_FEES),
      ownSpotFees: Object.keys(env.SIM_SPOT_TAKER_FEES),
      dailyMessage: daily !== null,
    },
    'simulator running (virtual money only)',
  );
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) console.error(err.message);
  else console.error('simulator failed to start:', err);
  process.exit(1);
});
