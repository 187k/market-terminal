import {
  CHANNELS,
  connectRedis,
  createRedis,
  readRestPauses,
  startHeartbeat,
  writeRestPause,
  writeScannerStatus,
  writeSignals,
} from '@mip/bus';
import { DepthFetcher, LIQUIDATION_FEEDS, pauseSharedLimiter } from '@mip/connectors';
import {
  ConfigError,
  createLogger,
  engineEnvSchema,
  EXCHANGE_IDS,
  handleShutdown,
  loadDotEnv,
  parseEnv,
} from '@mip/core';
import { createPrismaClient } from '@mip/db';
import { TelegramNotifier, telegramConfigFromEnv } from './notifier.js';
import { ScannerRunner } from './runner.js';
import { prismaHistorySource, SnapshotHistory } from './history.js';
import { fairPriceScanner } from './scanners/fair-price.js';
import { createFundingScanner } from './scanners/funding.js';
import { createOpenInterestScanner, type OiDeps } from './scanners/open-interest.js';
import { createSpreadScanner } from './scanners/spread.js';
import { createTwapScanner } from './scanners/twap.js';
import { HlTwapWatcher } from './hl-twap.js';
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

const TICK_MS = 1_000;
const COUNTS_EVERY_MS = 60_000;
/** New per-minute snapshots are picked up this often. */
const HISTORY_EVERY_MS = 20_000;
/** Longest cooldown we restore signals for after a restart. */
const RESTORE_WINDOW_MS = 7 * 86_400_000;
/** Baselines pick up each newly completed 5-minute bucket; volatility is re-read hourly. */
const BASELINE_EVERY_MS = 60_000;
const VOLATILITY_EVERY_MS = 3_600_000;
/** The trade buffer replays (and keeps at most) this much; the TWAP scanner may keep less. */
const TRADE_BUFFER_MS = 60 * 60_000;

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
  // Phase 2.0 baselines: each instrument's own history (5-minute buckets) and 24 h volatility.
  // The scanner sees the book once it has loaded; until then its z-scores are "warming up".
  const oiDays = () => Number(settings.get('open-interest').settings.baselineDays ?? 7);
  const baselines = new BaselineBook(prismaBucketSource(prisma), ['openInterest'], oiDays(), logger);
  const volatility = new VolatilityBook(prismaVolatilitySource(prisma));
  const oiDeps: OiDeps = { history, baselines: null, volatility };
  const oiContext = prismaOiContext(
    prisma,
    tradeBuffer,
    () => Math.min(TRADE_BUFFER_MS, Number(settings.get('twap').settings.windowMinutes ?? 30) * 60_000),
    LIQUIDATION_FEEDS,
    env.TRADES_MIN_NOTIONAL_USD,
  );
  const scanners = [
    fairPriceScanner,
    createOpenInterestScanner(oiDeps, oiContext),
    createFundingScanner(history),
    createSpreadScanner(depth),
    createTwapScanner(tradeBuffer, twapWatcher),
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

  const runner = new ScannerRunner({
    scanners,
    engine,
    settings,
    telegramStatus: (id) => notifier.status(id),
    logger,
  });

  // Settings edited in the dashboard take effect within a second; a periodic reload is the fallback.
  // The collector announces backfilled exchange history (OI); that exchange's window is re-read.
  await subscriber.subscribe(CHANNELS.settingsChanged, CHANNELS.historyBackfilled);
  subscriber.on('message', (channel: string, message: string) => {
    if (channel === CHANNELS.historyBackfilled) {
      // The backfilled days are older than the baseline book's newest bucket: re-read them.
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
  const refreshVolatility = async () => {
    try {
      const n = await volatility.refresh(Date.now());
      logger.info({ instruments: n }, 'volatility from candles refreshed');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'volatility refresh failed');
    }
  };
  void refreshBaselines();
  void refreshVolatility();
  const baselineTimer = setInterval(() => void refreshBaselines(), BASELINE_EVERY_MS);
  const volatilityTimer = setInterval(() => void refreshVolatility(), VOLATILITY_EVERY_MS);

  let busy = false;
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
      await runner.tick(view, now);
      outcomes.tick(view, now);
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
    clearInterval(volatilityTimer);
    tradeFeed.stop();
    await twapWatcher.stop();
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
