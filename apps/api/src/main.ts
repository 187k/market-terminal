import {
  connectRedis,
  createRedis,
  readTradeFilter,
  startHeartbeat,
  TradeBuffer,
  TradeFeed,
  tradeThreshold,
  type StoredTradeFilter,
} from '@mip/bus';
import { DepthFetcher, KlineFetcher, TelegramPreviewClient } from '@mip/connectors';
import {
  apiEnvSchema,
  apiSecurityWarnings,
  ConfigError,
  createLogger,
  handleShutdown,
  loadDotEnv,
  parseEnv,
} from '@mip/core';
import { createPrismaClient } from '@mip/db';
import {
  createAlertSource,
  createNotificationSource,
  prismaAlertStore,
  prismaSignalNotifications,
  redisAlertReaders,
  startAlertWatcher,
} from './alerts.js';
import { createAssetSource } from './assets.js';
import { createLeadLagSource } from './lead-lag.js';
import { createLiquidationSource } from './liquidations.js';
import { createMarketSource } from './markets.js';
import { createMediaSource, prismaMediaStore } from './media.js';
import { createOverviewSource } from './overview.js';
import { createPerformanceSource } from './performance.js';
import { createScannerSource } from './scanners.js';
import { buildServer } from './server.js';
import { RedisSessionStore } from './sessions.js';
import { createSimSource } from './sim.js';
import { createStatusSource } from './status.js';
import { createTerminalSource, redisTerminalReaders, startBanSync } from './terminal.js';
import { createTerminalContextSource, prismaContextStore, redisContextReaders } from './terminal-context.js';

/** Trades kept per instrument for the terminal, and how far back the trade stream is read. */
const TERMINAL_TRADES_PER_INSTRUMENT = 100;
const TERMINAL_TRADES_WINDOW_MS = 6 * 3_600_000;
const TRADE_REPLAY_MS = 60 * 60_000;

async function main(): Promise<void> {
  loadDotEnv();
  const env = parseEnv(apiEnvSchema);
  const logger = createLogger({ service: 'api', level: env.LOG_LEVEL, pretty: env.LOG_PRETTY });
  for (const warning of apiSecurityWarnings(env)) logger.warn(`insecure setting: ${warning}`);

  const redis = createRedis(env.REDIS_URL, logger, 'api');
  await connectRedis(redis);
  const prisma = createPrismaClient(env.DATABASE_URL);
  const scanners = createScannerSource(redis, prisma);

  // Terminal: candles and order books on demand from the exchanges' public REST APIs (shared
  // limiters, bans shared through Redis); trades from the collector's stream.
  const baseUrls = env.MEXC_REST_URL ? { mexc: env.MEXC_REST_URL } : {};
  const klines = new KlineFetcher(logger, baseUrls);
  const depth = new DepthFetcher(logger, env.TERMINAL_BOOK_REFRESH_MS, baseUrls);
  const stopBanSync = startBanSync(
    redis,
    [(ex) => klines.pausedUntil(ex), (ex) => depth.pausedUntil(ex)],
    logger,
  );
  // Stage 7, 2D: the collector's per-instrument trade filter, shown next to the terminal's trade list.
  let tradeFilter: StoredTradeFilter | null = null;
  const refreshTradeFilter = async () => {
    tradeFilter = await readTradeFilter(redis).catch(() => tradeFilter);
  };
  await refreshTradeFilter();
  const tradeBuffer = new TradeBuffer(TERMINAL_TRADES_WINDOW_MS, TERMINAL_TRADES_PER_INSTRUMENT);
  const tradeRedis = createRedis(env.REDIS_URL, logger, 'api-trades');
  await connectRedis(tradeRedis);
  const tradeFeed = new TradeFeed(tradeRedis, tradeBuffer, logger);
  const tradesSince = Date.now() - TRADE_REPLAY_MS;
  await tradeFeed.start(tradesSince);
  const trimTimer = setInterval(() => tradeBuffer.trim(Date.now()), 10 * 60_000);
  // Media page: public Telegram channel previews, read only while the page is open.
  const telegram = new TelegramPreviewClient({ logger });

  // Price alerts: checked every second against the live last price; fired ones are notifications.
  const alertStore = prismaAlertStore(prisma);
  const alerts = createAlertSource({ store: alertStore, ...redisAlertReaders(redis) });
  const stopAlerts = startAlertWatcher(alerts, alertStore, env.ALERT_RETENTION_DAYS, logger);

  const app = await buildServer({
    logger,
    auth: {
      username: env.DASHBOARD_USER,
      password: env.DASHBOARD_PASSWORD,
      ttlSeconds: env.SESSION_TTL_HOURS * 3600,
      cookieSecure: env.COOKIE_SECURE,
    },
    cookieSecret: env.SESSION_SECRET,
    sessions: new RedisSessionStore(redis),
    status: createStatusSource(redis, prisma),
    markets: createMarketSource(redis),
    scanners,
    assets: createAssetSource(redis, prisma, scanners),
    overview: createOverviewSource(redis, prisma),
    liquidations: createLiquidationSource(redis, prisma),
    leadLag: createLeadLagSource(prisma),
    performance: createPerformanceSource(prisma),
    sim: createSimSource(prisma, redis),
    media: createMediaSource({
      store: prismaMediaStore(prisma),
      read: (username) => telegram.channel(username),
      refreshMs: env.MEDIA_REFRESH_SECONDS * 1_000,
    }),
    alerts,
    notifications: createNotificationSource({
      signals: prismaSignalNotifications(prisma),
      alerts: alertStore,
    }),
    terminalContext: createTerminalContextSource({
      store: prismaContextStore(prisma),
      ...redisContextReaders(redis),
    }),
    terminal: createTerminalSource({
      ...redisTerminalReaders(redis),
      klines,
      depth,
      trades: tradeBuffer,
      tradesSince: () => tradesSince,
      tradesMinNotional: (exchange, symbol) =>
        tradeThreshold(tradeFilter, exchange, symbol, env.TRADES_MIN_NOTIONAL_USD),
      bookRefreshMs: env.TERMINAL_BOOK_REFRESH_MS,
      candleSyncMs: env.TERMINAL_CANDLE_SYNC_MS,
    }),
  });

  const stopHeartbeat = startHeartbeat(redis, 'api', logger);
  const tradeFilterTimer = setInterval(() => void refreshTradeFilter(), 60_000);
  handleShutdown(logger, async () => {
    clearInterval(tradeFilterTimer);
    stopAlerts();
    await app.close();
    stopBanSync();
    clearInterval(trimTimer);
    tradeFeed.stop();
    await stopHeartbeat();
    tradeRedis.disconnect();
    await redis.quit();
    await prisma.$disconnect();
  });

  await app.listen({ host: env.API_HOST, port: env.API_PORT });
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) console.error(err.message);
  else console.error('api failed to start:', err);
  process.exit(1);
});
