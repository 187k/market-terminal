import {
  CHANNELS,
  connectRedis,
  createRedis,
  readExchangeHealth,
  readLeadLagMoves,
  readFeeTiers,
  readQuoteRate,
  readRestPauses,
  readTradeFilter,
  tradeThreshold,
  type StoredTradeFilter,
  startHeartbeat,
  writeRestPause,
  writeScannerStatus,
  writeSignals,
} from '@mip/bus';
import { createPublicRestClient, DepthFetcher, LIQUIDATION_FEEDS, pauseSharedLimiter } from '@mip/connectors';
import {
  ConfigError,
  createLogger,
  engineEnvSchema,
  EXCHANGE_IDS,
  handleShutdown,
  loadDotEnv,
  parseEnv,
  type ExchangeId,
  type QuoteRate,
  type StoredFeeTiers,
  type StoredLeadLagMoves,
} from '@mip/core';
import { createPrismaClient } from '@mip/db';
import { TelegramNotifier, telegramConfigFromEnv } from './notifier.js';
import { ScannerRunner } from './runner.js';
import { prismaHistorySource, SnapshotHistory } from './history.js';
import { createFairPriceScanner, type FairPriceDeps } from './scanners/fair-price.js';
import { feeLookup } from './fees.js';
import { prismaSettlementSource, SettlementBook } from './settlements.js';
import { createFundingScanner } from './scanners/funding.js';
import { createOpenInterestScanner, type OiDeps } from './scanners/open-interest.js';
import { createSpreadScanner, type ExchangeLatency } from './scanners/spread.js';
import { createTwapScanner } from './scanners/twap.js';
import { HlTwapWatcher, TwapFillQueue } from './hl-twap.js';
import { TradeBuffer, TradeFeed } from './trades.js';
import { SettingsStore } from './settings.js';
import { SignalEngine } from './signals.js';
import { PrismaSignalStore } from './store.js';
import { OutcomeTracker } from './outcomes.js';
import { PaperTrader } from './paper.js';
import { PrismaOutcomeStore, PrismaPaperStore, prismaFundingHistory } from './outcome-store.js';
import { readView } from './view.js';
import { BaselineBook, prismaBucketSource, prismaVolatilitySource, VolatilityBook } from './baselines.js';
import { prismaOiContext } from './oi-context.js';
import { FlowBook, prismaFlowSource } from './flow-book.js';
import { LiquidationBook, prismaLiquidationSource } from './liquidation-book.js';
import { LongShortBook, prismaLongShortSource } from './long-short-book.js';
import { prismaFlowBucketSource } from './baselines.js';
import { createLiquidationsScanner } from './scanners/liquidations.js';
import { createCarryScanner } from './scanners/carry.js';
import { createActivityScanner } from './scanners/activity.js';
import { createCrowdScanner } from './scanners/crowd.js';
import { createListingsScanner } from './scanners/listings.js';
import { createWhalesScanner } from './scanners/whales.js';
import { createLeadLagScanner } from './scanners/lead-lag.js';
import { ListingBook, prismaListingSource } from './listing-book.js';
import { LeadLagBook, prismaLeadLagSource } from './lead-lag-book.js';
import { WhaleWatcher } from './hl-whales.js';
import { prismaTriggerStore, TriggerRecorder } from './triggers.js';

const TICK_MS = 1_000;
const COUNTS_EVERY_MS = 60_000;
/** New per-minute snapshots are picked up this often. */
const HISTORY_EVERY_MS = 20_000;
/** Longest cooldown we restore signals for after a restart. */
const RESTORE_WINDOW_MS = 7 * 86_400_000;
/** Baselines pick up each newly completed 5-minute bucket; volatility is re-read hourly. */
const BASELINE_EVERY_MS = 60_000;
/** USDC/USDT rate, fee tiers and feed delays from Redis (the collector updates them). */
const QUOTE_RATE_EVERY_MS = 10_000;
/** Settlements arrive every 1–8 h per contract; the collector syncs them every few minutes. */
const SETTLEMENTS_EVERY_MS = 5 * 60_000;
const VOLATILITY_EVERY_MS = 3_600_000;
/** The trade buffer replays (and keeps at most) this much; the TWAP scanner may keep less. */
const TRADE_BUFFER_MS = 60 * 60_000;
/** Stage 7, Phase 3 data: trade flow minutes, liquidations, long/short ratios. */
const FLOW_KEEP_MS = 4.5 * 3_600_000;
const FLOW_EVERY_MS = 15_000;
const LIQUIDATIONS_EVERY_MS = 5_000;
const LIQ_BASELINE_EVERY_MS = 15 * 60_000;
const LONG_SHORT_EVERY_MS = 5 * 60_000;
/** Stage 7, Phase 4: listings change at most every 15 minutes per exchange; lead-lag stats are hours deep. */
const LISTINGS_EVERY_MS = 30_000;
const LEAD_LAG_STATS_EVERY_MS = 5 * 60_000;

/** Analytics engine: scanners → signals → Telegram, PostgreSQL and Redis. */
async function main(): Promise<void> {
  loadDotEnv();
  const env = parseEnv(engineEnvSchema);
  const logger = createLogger({ service: 'engine', level: env.LOG_LEVEL, pretty: env.LOG_PRETTY });

  const redis = createRedis(env.REDIS_URL, logger, 'engine');
  await connectRedis(redis);
  const subscriber = createRedis(env.REDIS_URL, logger, 'engine-sub');
  await connectRedis(subscriber);
  const prisma = createPrismaClient(env.DATABASE_URL);

  const store = new PrismaSignalStore(prisma);
  const notifier = new TelegramNotifier(telegramConfigFromEnv(env), { logger });
  await notifier.verify();
  const settings = new SettingsStore(prisma, logger);
  await settings.load();

  // 4 h OI windows need 4.5 h; the last settlement of an 8 h funding interval needs more than 8 h.
  const history = new SnapshotHistory(prismaHistorySource(prisma), 9 * 3_600_000);
  // Order books are fetched on demand for spread candidates only.
  const depth = new DepthFetcher(logger, undefined, env.MEXC_REST_URL ? { mexc: env.MEXC_REST_URL } : {});
  // Trades from the collector's stream; the last window is re-read at start-up.
  const tradeBuffer = new TradeBuffer(TRADE_BUFFER_MS);
  const tradeRedis = createRedis(env.REDIS_URL, logger, 'engine-trades');
  await connectRedis(tradeRedis);
  const tradeFeed = new TradeFeed(tradeRedis, tradeBuffer, logger);
  const replayed = await tradeFeed.start(Date.now() - TRADE_BUFFER_MS);
  logger.info({ trades: replayed }, 'recent trades loaded');
  const twapWatcher = new HlTwapWatcher(logger);
  twapWatcher.start();
  // Stage 7, 2D: TWAP wallets' fill history over REST, at most one request a minute.
  const twapFills = new TwapFillQueue(createPublicRestClient('hyperliquid', logger), logger);
  twapFills.start();
  // Phase 2.0 baselines: each instrument's own history (5-minute buckets) and 24 h volatility.
  // The scanner sees the book once it has loaded; until then its z-scores are "warming up".
  const oiDays = () => Number(settings.get('open-interest').settings.baselineDays ?? 7);
  const baselines = new BaselineBook(prismaBucketSource(prisma), ['openInterest'], oiDays(), logger);
  const volatility = new VolatilityBook(prismaVolatilitySource(prisma));
  const oiDeps: OiDeps = { history, baselines: null, volatility };
  // Phase 2B/2C: each instrument's own book quotes (premium vs mark, gap to the other venues),
  // shared by Fair Price and Spread; its period is the longer of the two scanners' baselineDays.
  const quoteDays = () =>
    Math.max(
      Number(settings.get('fair-price').settings.baselineDays ?? 7),
      Number(settings.get('spread').settings.baselineDays ?? 7),
    );
  const quoteBaselines = new BaselineBook(
    prismaBucketSource(prisma),
    ['mark', 'bid', 'ask', 'bidSize', 'askSize'],
    quoteDays(),
    logger,
  );
  let quoteRate: QuoteRate | null = null;
  const fairDeps: FairPriceDeps = { baselines: null, quoteRate: () => quoteRate };
  // Phase 2C: settled funding rates (persistence) and account fee tiers (read-only keys, collector).
  const settlementBook = new SettlementBook(prismaSettlementSource(prisma), logger);
  let feeTiers: StoredFeeTiers | null = null;
  const fees = feeLookup(() => feeTiers);
  // Phase 2C: each exchange's feed delay (collector health) for Spread's quote-time correction.
  let latency: Partial<Record<ExchangeId, ExchangeLatency>> = {};
  // Stage 7, 2D: the collector's per-instrument trade filter, named in the OI CVD line.
  let tradeFilter: StoredTradeFilter | null = null;
  const oiContext = prismaOiContext(
    prisma,
    tradeBuffer,
    () => Math.min(TRADE_BUFFER_MS, Number(settings.get('twap').settings.windowMinutes ?? 30) * 60_000),
    LIQUIDATION_FEEDS,
    (exchange, symbol) => tradeThreshold(tradeFilter, exchange, symbol, env.TRADES_MIN_NOTIONAL_USD),
  );
  // Stage 7, Phase 3: per-minute trade flow (CVD, activity), reported liquidations, long/short ratios.
  const flowBook = new FlowBook(prismaFlowSource(prisma), FLOW_KEEP_MS);
  const flowDays = () => Number(settings.get('activity').settings.baselineDays ?? 14) + 1;
  const flowBaselines = new BaselineBook(
    prismaFlowBucketSource(prisma),
    ['flowVolume', 'flowTrades', 'flowHigh', 'flowLow'],
    flowDays(),
    logger,
  );
  let flowBaselinesReady = false;
  const liqBook = new LiquidationBook(prismaLiquidationSource(prisma));
  const liqDays = () => Number(settings.get('liquidations').settings.baselineDays ?? 7);
  const longShort = new LongShortBook(prismaLongShortSource(prisma));
  const longShortDays = () => Number(settings.get('crowd').settings.baselineDays ?? 7);
  // Stage 7, Phase 4: listings (collector table), Hyperliquid wallets, lead-lag moves and statistics.
  const listingBook = new ListingBook(prismaListingSource(prisma));
  const whaleWatcher = new WhaleWatcher(createPublicRestClient('hyperliquid', logger), logger);
  const leadLagBook = new LeadLagBook(prismaLeadLagSource(prisma));
  let leadLagMoves: StoredLeadLagMoves | null = null;
  const leadLagStats = () => (leadLagBook.loadedAt > 0 ? leadLagBook : null);
  const scanners = [
    createFairPriceScanner(fairDeps),
    createOpenInterestScanner(oiDeps, oiContext),
    createFundingScanner(history, { settlements: settlementBook }),
    createSpreadScanner(depth, {
      baselines: () => (fairDeps.baselines ? quoteBaselines : null),
      quoteRate: () => quoteRate,
      latency: () => latency,
      fees,
      leadLag: leadLagStats,
    }),
    createTwapScanner(tradeBuffer, twapWatcher, twapFills),
    createLiquidationsScanner(() => ({
      book: liqBook,
      history,
      flow: flowBook.loaded ? flowBook : null,
      feeds: LIQUIDATION_FEEDS,
    })),
    createCarryScanner({ depth, settlements: () => settlementBook, fees, quoteRate: () => quoteRate }),
    createActivityScanner(() => ({
      flow: flowBook,
      flowBaselines: flowBaselinesReady ? flowBaselines : null,
      oiBaselines: oiDeps.baselines ? baselines : null,
      history,
    })),
    createCrowdScanner({ book: longShort, history }),
    createListingsScanner({ book: listingBook, history }),
    createWhalesScanner({ watcher: whaleWatcher }),
    createLeadLagScanner({ moves: () => leadLagMoves, stats: leadLagStats, latency: () => latency }),
  ];
  // Outcome tracking and Spread paper trades (Stage 7, Phase 1B) start when a signal opens.
  const outcomes = new OutcomeTracker(new PrismaOutcomeStore(prisma), logger);
  const paper = new PaperTrader(new PrismaPaperStore(prisma), depth, prismaFundingHistory(prisma), logger);
  const engine = new SignalEngine({
    store,
    notifier,
    logger,
    onOpened: (s) => {
      outcomes.onOpened(s);
      paper.onOpened(s);
    },
  });
  for (const s of scanners) engine.register(s);
  const restored = await engine.restore(Date.now(), RESTORE_WINDOW_MS);
  if (restored > 0) logger.info({ restored }, 'restored open and cooling signals');
  const tracking = await outcomes.restore(Date.now());
  const paperOpen = await paper.restore();
  logger.info({ tracking, paperOpen }, 'outcome tracking restored');

  // Stage 8: every separate finding for the demo-trading simulator, with a wake-up over Redis.
  const triggers = new TriggerRecorder(prismaTriggerStore(prisma), logger, (id) => {
    void redis.publish(CHANNELS.simTriggers, id).catch(() => undefined);
  });
  await triggers
    .restore(Date.now())
    .catch((err: Error) => logger.warn({ err: err.message }, 'open simulator triggers not restored'));

  const runner = new ScannerRunner({
    scanners,
    engine,
    settings,
    telegramStatus: (id) => notifier.status(id),
    logger,
    onEvaluated: (def, s, candidates, now) => triggers.record(def, s, candidates, now),
  });

  // Settings edited in the dashboard take effect within a second; a periodic reload is the fallback.
  // The collector announces backfilled exchange history (OI); that exchange's window is re-read.
  await subscriber.subscribe(CHANNELS.settingsChanged, CHANNELS.historyBackfilled);
  subscriber.on('message', (channel: string, message: string) => {
    if (channel === CHANNELS.historyBackfilled) {
      // The backfilled days are older than the baseline book's newest bucket: re-read them.
      void quoteBaselines.reload(Date.now()).catch(() => undefined);
      void baselines
        .reload(Date.now())
        .then(() =>
          logger.info(
            { exchange: message, coverageH: Math.round(baselines.coverageMs() / 3_600_000) },
            'OI baselines reloaded after backfill',
          ),
        )
        .catch((err: Error) => logger.warn({ err: err.message }, 'baseline reload failed'));
      void history
        .reloadExchange(message, Date.now())
        .then((rows) =>
          logger.info(
            {
              exchange: message,
              snapshots: rows,
              coverageMin: Math.round(history.coverageMs(Date.now(), message) / 60_000),
            },
            'snapshot history reloaded after backfill',
          ),
        )
        .catch((err: Error) => logger.warn({ err: err.message }, 'history reload failed'));
      return;
    }
    void settings.load().catch((err: Error) => logger.warn({ err: err.message }, 'settings reload failed'));
  });
  const reloadTimer = setInterval(() => void settings.load().catch(() => undefined), 60_000);

  // Resolved signals are history for the dashboard; keep SIGNAL_RETENTION_DAYS of them.
  const purgeSignals = async () => {
    try {
      const deleted = await store.purgeResolved(Date.now() - env.SIGNAL_RETENTION_DAYS * 86_400_000);
      if (deleted > 0) logger.info({ deleted }, 'old resolved signals deleted');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'deleting old signals failed');
    }
  };
  void purgeSignals();
  const purgeTimer = setInterval(() => void purgeSignals(), 3_600_000);

  let counts = await store.counts24h(Date.now()).catch(() => new Map());
  let countsAt = Date.now();
  const loaded = await history.refresh(Date.now());
  logger.info(
    { snapshots: loaded, coverageMin: Math.round(history.coverageMs(Date.now()) / 60_000) },
    'market history loaded',
  );
  let historyAt = Date.now();
  // Bans are per IP and shared with the collector: honour the ones it recorded, and record ours.
  const syncBans = async () => {
    const pauses = await readRestPauses(redis, EXCHANGE_IDS).catch(() => ({}));
    for (const [exchange, until] of Object.entries(pauses))
      pauseSharedLimiter(`${exchange}/rest`, until as number);
    for (const exchange of EXCHANGE_IDS) {
      const until = depth.pausedUntil(exchange);
      if (until) await writeRestPause(redis, exchange, until).catch(() => undefined);
    }
  };
  await syncBans();

  // Baselines load in the background (a few seconds per day of history), then move forward with
  // every completed bucket; a changed `baselineDays` re-reads the history.
  let baselineFailing = false;
  const refreshBaselines = async () => {
    try {
      const started = Date.now();
      await baselines.setDays(oiDays(), Date.now());
      await baselines.refresh(Date.now());
      if (!oiDeps.baselines) {
        oiDeps.baselines = baselines;
        logger.info(
          {
            days: baselines.days,
            coverageH: Math.round(baselines.coverageMs() / 3_600_000),
            ms: Date.now() - started,
          },
          'OI baselines ready',
        );
      }
      baselineFailing = false;
    } catch (err) {
      if (!baselineFailing) logger.warn({ err: (err as Error).message }, 'baseline refresh failed');
      baselineFailing = true;
    }
  };
  let quoteBaselineFailing = false;
  const refreshQuoteBaselines = async () => {
    try {
      const started = Date.now();
      await quoteBaselines.setDays(quoteDays(), Date.now());
      await quoteBaselines.refresh(Date.now());
      if (!fairDeps.baselines) {
        fairDeps.baselines = quoteBaselines;
        logger.info(
          {
            days: quoteBaselines.days,
            coverageH: Math.round(quoteBaselines.coverageMs() / 3_600_000),
            ms: Date.now() - started,
          },
          'quote baselines ready',
        );
      }
      quoteBaselineFailing = false;
    } catch (err) {
      if (!quoteBaselineFailing)
        logger.warn({ err: (err as Error).message }, 'quote baseline refresh failed');
      quoteBaselineFailing = true;
    }
  };
  const refreshQuoteRate = async () => {
    quoteRate = await readQuoteRate(redis).catch(() => quoteRate);
    feeTiers = await readFeeTiers(redis).catch(() => feeTiers);
    tradeFilter = await readTradeFilter(redis).catch(() => tradeFilter);
    const health = await readExchangeHealth(redis).catch(() => null);
    // A missing health snapshot (collector down) leaves every leg "low reliability".
    latency = Object.fromEntries(
      (health?.exchanges ?? []).map((h) => [
        h.exchange,
        { latencyMs: h.data?.latencyMs ?? null, latencyP95Ms: h.data?.latencyP95Ms ?? null },
      ]),
    );
  };
  let settlementsFailing = false;
  const refreshSettlements = async () => {
    try {
      await settlementBook.refresh(Date.now());
      settlementsFailing = false;
    } catch (err) {
      if (!settlementsFailing) logger.warn({ err: (err as Error).message }, 'settlement refresh failed');
      settlementsFailing = true;
    }
  };
  const refreshVolatility = async () => {
    try {
      const n = await volatility.refresh(Date.now());
      logger.info({ instruments: n }, 'volatility from candles refreshed');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'volatility refresh failed');
    }
  };
  let flowBaselineFailing = false;
  const refreshFlowBaselines = async () => {
    try {
      await flowBaselines.setDays(flowDays(), Date.now());
      await flowBaselines.refresh(Date.now());
      if (!flowBaselinesReady) {
        flowBaselinesReady = true;
        logger.info(
          { days: flowBaselines.days, coverageH: Math.round(flowBaselines.coverageMs() / 3_600_000) },
          'trade-flow baselines ready',
        );
      }
      flowBaselineFailing = false;
    } catch (err) {
      if (!flowBaselineFailing)
        logger.warn({ err: (err as Error).message }, 'trade-flow baseline refresh failed');
      flowBaselineFailing = true;
    }
  };
  // One book after the other, so the start-up loads do not compete for the database.
  const refreshAllBaselines = async () => {
    await refreshBaselines();
    await refreshQuoteBaselines();
    await refreshFlowBaselines();
  };
  // Each Phase 3 source logs once per outage and keeps the last data meanwhile.
  const failing = new Set<string>();
  const guarded = (name: string, task: () => Promise<unknown>) => async () => {
    try {
      await task();
      if (failing.delete(name)) logger.info({ source: name }, 'refresh works again');
    } catch (err) {
      if (!failing.has(name)) logger.warn({ source: name, err: (err as Error).message }, 'refresh failed');
      failing.add(name);
    }
  };
  const refreshFlow = guarded('trade flow', () => flowBook.refresh(Date.now()));
  const refreshLiquidations = guarded('liquidations', () => liqBook.refresh(Date.now()));
  const refreshLiqBaselines = guarded('liquidation baselines', () =>
    liqBook.refreshBaselines(Date.now(), liqDays()),
  );
  const refreshLongShort = guarded('long/short ratios', () => longShort.refresh(Date.now(), longShortDays()));
  const refreshListings = guarded('listings', () => {
    const s = settings.get('listings').settings;
    return listingBook.refresh(Date.now(), Number(s.trackHours ?? 6), Number(s.delistingHours ?? 1));
  });
  const refreshLeadLagStats = guarded('lead-lag statistics', () =>
    leadLagBook.refresh(Date.now(), Number(settings.get('lead-lag').settings.statsHours ?? 24)),
  );
  void refreshListings();
  void refreshLeadLagStats();
  const listingsTimer = setInterval(() => void refreshListings(), LISTINGS_EVERY_MS);
  const leadLagStatsTimer = setInterval(() => void refreshLeadLagStats(), LEAD_LAG_STATS_EVERY_MS);
  // Whale positions are polled only while the bot is on (they use Hyperliquid's request budget).
  const syncWhales = (now: number) => {
    const w = settings.get('whales');
    if (!w.enabled) return whaleWatcher.stop();
    const s = w.settings;
    whaleWatcher.start(Number(s.pollIntervalSec ?? 1.5) * 1_000);
    whaleWatcher.discover(
      tradeBuffer,
      {
        discoverTradeUsd: Number(s.discoverTradeUsd ?? 250_000),
        discoverTwapWallets: s.discoverTwapWallets !== false,
        maxWallets: Number(s.maxWallets ?? 300),
      },
      now,
    );
  };
  void refreshFlow();
  void refreshLiquidations().then(() => refreshLiqBaselines());
  void refreshLongShort();
  const flowTimer = setInterval(() => void refreshFlow(), FLOW_EVERY_MS);
  const liqTimer = setInterval(() => void refreshLiquidations(), LIQUIDATIONS_EVERY_MS);
  const liqBaselineTimer = setInterval(() => void refreshLiqBaselines(), LIQ_BASELINE_EVERY_MS);
  const longShortTimer = setInterval(() => void refreshLongShort(), LONG_SHORT_EVERY_MS);
  void refreshAllBaselines();
  void refreshVolatility();
  void refreshQuoteRate();
  void refreshSettlements();
  const settlementTimer = setInterval(() => void refreshSettlements(), SETTLEMENTS_EVERY_MS);
  const baselineTimer = setInterval(() => void refreshAllBaselines(), BASELINE_EVERY_MS);
  const quoteRateTimer = setInterval(() => void refreshQuoteRate(), QUOTE_RATE_EVERY_MS);
  const volatilityTimer = setInterval(() => void refreshVolatility(), VOLATILITY_EVERY_MS);

  let busy = false;
  let viewProblemLogged = false;
  const tick = async () => {
    if (busy) return; // a slow tick is skipped, never stacked
    busy = true;
    try {
      const now = Date.now();
      if (now - historyAt >= HISTORY_EVERY_MS) {
        await history
          .refresh(now)
          .catch((err: Error) => logger.warn({ err: err.message }, 'history refresh failed'));
        historyAt = now;
      }
      const view = await readView(redis, now);
      leadLagMoves = await readLeadLagMoves(redis).catch(() => null);
      syncWhales(now);
      await runner.tick(view, now);
      if (view.unusable) {
        if (!viewProblemLogged)
          logger.warn({ reason: view.unusable }, 'scanners waiting for a complete market view');
        viewProblemLogged = true;
      } else viewProblemLogged = false;
      if (!view.unusable) outcomes.tick(view, now);
      if (!view.unusable)
        paper.tick(
          view,
          now,
          new Set(engine.active('spread').map((s) => s.id)),
          Number(settings.get('spread').settings.paperMaxHoldingHours ?? 24),
        );
      for (const def of runner.scanners) {
        if (engine.takeDirty(def.id)) {
          await writeSignals(redis, def.id, {
            ts: now,
            active: engine.active(def.id),
            recent: engine.recent(def.id),
          });
        }
      }
      if (now - countsAt >= COUNTS_EVERY_MS) {
        counts = await store.counts24h(now).catch(() => counts);
        countsAt = now;
        await syncBans();
      }
      await writeScannerStatus(redis, runner.statuses(counts));
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'engine tick failed');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  const stopHeartbeat = startHeartbeat(redis, 'engine', logger);

  handleShutdown(logger, async () => {
    clearInterval(timer);
    clearInterval(reloadTimer);
    clearInterval(purgeTimer);
    clearInterval(baselineTimer);
    clearInterval(quoteRateTimer);
    twapFills.stop();
    clearInterval(settlementTimer);
    clearInterval(volatilityTimer);
    clearInterval(flowTimer);
    clearInterval(liqTimer);
    clearInterval(liqBaselineTimer);
    clearInterval(longShortTimer);
    clearInterval(listingsTimer);
    clearInterval(leadLagStatsTimer);
    whaleWatcher.stop();
    tradeFeed.stop();
    await twapWatcher.stop();
    await runner.settle();
    await triggers.settle();
    await engine.settle();
    await outcomes.settle();
    await paper.settle();
    tradeRedis.disconnect();
    await stopHeartbeat();
    await subscriber.quit();
    await redis.quit();
    await prisma.$disconnect();
  });

  logger.info(
    {
      scanners: scanners.map((s) => s.id),
      telegram: scanners.map((s) => `${s.id}:${notifier.status(s.id).state}`),
    },
    'engine running',
  );
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) console.error(err.message);
  else console.error('engine failed to start:', err);
  process.exit(1);
});
