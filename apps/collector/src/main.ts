import {
  connectRedis,
  createRedis,
  publishConnectionEvent,
  publishHistoryBackfilled,
  readRestPauses,
  startHeartbeat,
  writeExchangeHealth,
  writeInstruments,
  writeMarketOverview,
  writeMarketSnapshots,
  writeRestPause,
  writeUniverse,
} from '@mip/bus';
import {
  CoinGeckoClient,
  CONNECTOR_CAPABILITIES,
  CONNECTOR_FACTORIES,
  ConnectorSupervisor,
  HistoryFetcher,
  KlineFetcher,
  LIQUIDATION_FEEDS,
  LongShortFetcher,
  FeeTierFetcher,
  pauseSharedLimiter,
  QuoteRateFetcher,
  type Credentials,
} from '@mip/connectors';
import {
  collectorEnvSchema,
  ConfigError,
  createLogger,
  EXCHANGE_IDS,
  handleShutdown,
  loadDotEnv,
  parseEnv,
  type CollectorEnv,
  type ExchangeId,
  type InstrumentInfo,
  type LiquidationEvent,
  type MarketsBootstrap,
  type TradeEvent,
  type UniverseInfo,
} from '@mip/core';
import { createPrismaClient } from '@mip/db';
import { ClockProbe } from './clock.js';
import { ConnectionEventWriter } from './event-writer.js';
import { CandleSync, prismaCandleStore } from './history/candles.js';
import { FundingSync, prismaFundingStore } from './history/funding-sync.js';
import { OiBackfill, prismaOiBackfillStore } from './history/oi-backfill.js';
import { RequestPacer, instrumentKey } from './history/pacer.js';
import { PartitionMaintenance } from './history/partitions.js';
import { HistoryRollup, prismaRollupStore } from './history/rollup.js';
import { instrumentRefs, LiquidationRecorder } from './liquidations.js';
import { MarketState } from './market-state.js';
import { MarketOverviewPoller } from './overview.js';
import { FeeTierPoller, QuoteRatePoller } from './rates.js';
import { symbolsFor } from './universe/select.js';
import { SnapshotWriter } from './snapshots.js';
import { TradeForwarder } from './trades.js';
import { TradeFlowRecorder } from './flow.js';
import { LongShortPoller, prismaLongShortStore } from './history/long-short.js';
import { UniverseService } from './universe/service.js';

const PUBLISH_MS = 1_000;
const HOUR_MS = 3_600_000;
/**
 * Pause between history requests per exchange (Stage 7, Phase 1C). Binance's funding history shares
 * a 500 requests / 5 min / IP limit with fundingInfo; Hyperliquid info requests weigh 20+ of 1,200
 * a minute. The shared limiters enforce the hard limits; these keep headroom for the connectors.
 */
const HISTORY_GAPS_MS: Partial<Record<ExchangeId, number>> = {
  binance: 700,
  hyperliquid: 2_500,
  mexc: 300,
  // OKX's statistics (rubik) endpoints allow 5 requests per 2 s; one request per slot stays under it.
  okx: 500,
};
/** Clock offset to Bybit server time is measured this often (one light public request). */
const CLOCK_PROBE_MS = 60_000;

/** Read-only keys from the environment; an exchange gets credentials only when key and secret are both set. */
function credentialsFromEnv(env: CollectorEnv): Partial<Record<ExchangeId, Credentials>> {
  const pairs: Record<ExchangeId, [string | undefined, string | undefined, string?]> = {
    bybit: [env.BYBIT_API_KEY, env.BYBIT_API_SECRET],
    binance: [env.BINANCE_API_KEY, env.BINANCE_API_SECRET],
    mexc: [env.MEXC_API_KEY, env.MEXC_API_SECRET],
    hyperliquid: [undefined, undefined],
    bitget: [env.BITGET_API_KEY, env.BITGET_API_SECRET, env.BITGET_API_PASSPHRASE],
    bingx: [env.BINGX_API_KEY, env.BINGX_API_SECRET],
    gate: [env.GATE_API_KEY, env.GATE_API_SECRET],
    // No fee-tier fetcher for OKX yet: no key is read.
    okx: [undefined, undefined],
  };
  const out: Partial<Record<ExchangeId, Credentials>> = {};
  for (const [exchange, [apiKey, apiSecret, passphrase]] of Object.entries(pairs) as [
    ExchangeId,
    [string?, string?, string?],
  ][]) {
    if (apiKey && apiSecret) out[exchange] = { apiKey, apiSecret, ...(passphrase ? { passphrase } : {}) };
  }
  return out;
}

async function main(): Promise<void> {
  loadDotEnv();
  const env = parseEnv(collectorEnvSchema);
  const logger = createLogger({ service: 'collector', level: env.LOG_LEVEL, pretty: env.LOG_PRETTY });

  const redis = createRedis(env.REDIS_URL, logger, 'collector');
  await connectRedis(redis);
  const prisma = createPrismaClient(env.DATABASE_URL);
  const events = new ConnectionEventWriter(prisma, logger, {
    retentionDays: env.CONNECTION_EVENT_RETENTION_DAYS,
  });
  void events.purge();
  const state = new MarketState();
  const credentials = credentialsFromEnv(env);
  const coingecko = new CoinGeckoClient({
    logger,
    ...(env.COINGECKO_API_KEY ? { apiKey: env.COINGECKO_API_KEY } : {}),
    plan: env.COINGECKO_API_PLAN,
  });
  // Home page figures share the CoinGecko client, so they share its rate limiter with the universe.
  const overview = new MarketOverviewPoller({
    source: coingecko,
    write: (value) => writeMarketOverview(redis, value),
    logger,
    refreshMs: env.OVERVIEW_REFRESH_SEC * 1_000,
  });

  const startable = env.EXCHANGES_ENABLED.filter((e) => CONNECTOR_FACTORIES[e]);
  for (const ex of startable) state.register(ex, CONNECTOR_CAPABILITIES[ex]!);

  // History and storage (Stage 7, Phase 1C): partitions first, so no row lands in DEFAULT.
  const partitions = new PartitionMaintenance(prisma, logger, [
    { table: 'market_snapshots', retentionDays: env.MARKET_SNAPSHOT_RETENTION_DAYS },
    { table: 'candles_1m', retentionDays: env.CANDLE_RETENTION_DAYS },
    { table: 'trade_flow_1m', retentionDays: env.TRADE_FLOW_RETENTION_DAYS },
  ]);
  await partitions.run();
  const restBaseUrls = env.MEXC_REST_URL ? { mexc: env.MEXC_REST_URL } : {};
  const historyFetcher = new HistoryFetcher(logger, restBaseUrls);
  const pacer = new RequestPacer(HISTORY_GAPS_MS);
  const oiBackfill =
    env.OI_BACKFILL_HOURS > 0
      ? new OiBackfill({
          source: historyFetcher,
          store: prismaOiBackfillStore(prisma),
          pacer,
          hours: env.OI_BACKFILL_HOURS,
          logger,
          onFilled: (exchange) =>
            void publishHistoryBackfilled(redis, exchange).catch((err: Error) =>
              logger.warn({ err: err.message }, 'announcing backfilled history failed'),
            ),
        })
      : null;
  const fundingSync = env.FUNDING_HISTORY_ENABLED
    ? new FundingSync({
        source: historyFetcher,
        store: prismaFundingStore(prisma),
        pacer,
        historyDays: env.FUNDING_HISTORY_DAYS,
        retentionDays: env.FUNDING_SETTLEMENT_RETENTION_DAYS,
        intervals: () => {
          const out = new Map<string, number>();
          for (const ex of state.exchanges())
            for (const r of state.snapshot(ex).rows) {
              const f = r.fields.fundingIntervalHours;
              if (f.available) out.set(instrumentKey(ex, r.symbol), f.value);
            }
          return out;
        },
        logger,
      })
    : null;
  // Stage 7, Phase 3 (3.5): exchange long/short ratios, one request per pacer slot.
  const longShort = env.LONG_SHORT_ENABLED
    ? new LongShortPoller({
        fetcher: new LongShortFetcher(logger),
        store: prismaLongShortStore(prisma),
        pacer,
        retentionDays: env.LONG_SHORT_RETENTION_DAYS,
        logger,
      })
    : null;
  const candleSync = env.CANDLES_ENABLED
    ? new CandleSync({
        // Background job: waiting up to a minute for the shared limiter is fine here.
        source: new KlineFetcher(logger, restBaseUrls, 60_000),
        store: prismaCandleStore(prisma),
        pacer,
        syncMinutes: env.CANDLE_SYNC_MINUTES,
        backfillHours: env.CANDLE_BACKFILL_HOURS,
        logger,
      })
    : null;
  const rollup = new HistoryRollup({
    store: prismaRollupStore(prisma),
    logger,
    minuteRetentionDays: Math.min(
      env.MARKET_SNAPSHOT_RETENTION_DAYS,
      env.CANDLE_RETENTION_DAYS,
      env.TRADE_FLOW_ENABLED ? env.TRADE_FLOW_RETENTION_DAYS : Number.POSITIVE_INFINITY,
    ),
    backfillHours: Math.max(env.OI_BACKFILL_HOURS, env.CANDLE_BACKFILL_HOURS),
    bar5mRetentionDays: env.BAR_5M_RETENTION_DAYS,
    bar1hRetentionDays: env.BAR_1H_RETENTION_DAYS,
  });
  const storageTimer = setInterval(() => {
    void partitions.run().then(() => rollup.run());
  }, HOUR_MS);

  // Reported liquidations of tracked instruments, for the Liquidations page.
  const liquidations = env.LIQUIDATIONS_ENABLED
    ? new LiquidationRecorder(prisma, logger, {
        feeds: startable.filter((e) => LIQUIDATION_FEEDS[e].coverage !== 'none'),
        retentionDays: env.LIQUIDATION_RETENTION_DAYS,
      })
    : null;
  liquidations?.start();

  const publishUniverse = async (universe: UniverseInfo, instruments: Map<ExchangeId, InstrumentInfo[]>) => {
    liquidations?.setInstruments(instrumentRefs(universe, instruments));
    const tracked: Partial<Record<ExchangeId, InstrumentInfo[]>> = {};
    for (const [ex, list] of instruments) {
      const wanted = new Set(symbolsFor(universe, ex));
      tracked[ex] = list.filter((i) => wanted.has(i.symbol));
    }
    const trackedList = Object.values(tracked).flat();
    void oiBackfill?.run(trackedList);
    fundingSync?.setInstruments(trackedList);
    longShort?.setInstruments(trackedList);
    candleSync?.setInstruments(trackedList);
    await writeUniverse(redis, universe);
    await writeInstruments(redis, {
      ts: Date.now(),
      instruments: tracked,
      capabilities: Object.fromEntries(startable.map((ex) => [ex, CONNECTOR_CAPABILITIES[ex]!])),
    });
  };

  const universe = new UniverseService({
    logger,
    prisma,
    coingecko,
    settings: {
      size: env.UNIVERSE_SIZE,
      ranking: env.UNIVERSE_RANKING,
      refreshHours: env.UNIVERSE_REFRESH_HOURS,
      maxDeviation: env.UNIVERSE_MAX_PRICE_DEVIATION,
    },
    expected: startable,
    onChange: (u, instruments) => {
      void publishUniverse(u, instruments).catch((err: Error) =>
        logger.warn({ err: err.message }, 'publishing universe failed'),
      );
      overview.setUniverse(u);
      // Started from an outdated stored ranking: refresh from CoinGecko in the background.
      if (universe.needsRefresh && !refreshScheduled) {
        refreshScheduled = true;
        setTimeout(
          () =>
            void refreshUniverse().catch((err: Error) =>
              logger.error({ err: err.message }, 'background universe refresh failed'),
            ),
          15_000,
        ).unref();
      }
    },
  });
  let refreshScheduled = false;

  // Stage 7, 2D: each instrument's trade filter follows its 24 h turnover.
  const trades = env.TRADES_ENABLED
    ? new TradeForwarder(
        redis,
        {
          floorUsd: env.TRADES_MIN_NOTIONAL_USD,
          turnoverShare: env.TRADES_TURNOVER_SHARE,
          capUsd: env.TRADES_MAX_MIN_NOTIONAL_USD,
        },
        (exchange, symbol) => {
          const f = state.field(exchange, symbol, 'turnover24h');
          return f.available ? f.value : null;
        },
        logger,
      )
    : null;
  trades?.start();
  // Stage 7, Phase 3: every trade summed per instrument and minute, before the filter above.
  const flow = env.TRADE_FLOW_ENABLED
    ? new TradeFlowRecorder(prisma, logger, {
        tracked: (exchange) => state.tracked(exchange),
        exchanges: startable,
      })
    : null;
  const flowTimer = flow ? setInterval(() => void flow.flush(), 5_000) : null;
  const publishTradeFilter = () =>
    trades
      ?.publishFilter(
        state
          .exchanges()
          .flatMap((exchange) => state.tracked(exchange).map((symbol) => ({ exchange, symbol }))),
      )
      .catch((err: Error) => logger.warn({ err: err.message }, 'publishing the trade filter failed'));
  const tradeFilterTimer = trades ? setInterval(() => void publishTradeFilter(), 60_000) : null;

  const mexcEndpoints = {
    ...(env.MEXC_REST_URL ? { restUrl: env.MEXC_REST_URL } : {}),
    ...(env.MEXC_WS_URL ? { wsUrl: env.MEXC_WS_URL } : {}),
  };
  const supervisor = new ConnectorSupervisor({
    enabled: env.EXCHANGES_ENABLED,
    factories: CONNECTOR_FACTORIES,
    logger,
    credentials,
    endpoints: Object.keys(mexcEndpoints).length > 0 ? { mexc: mexcEndpoints } : {},
    sink: {
      market: (exchange, update) => state.apply(exchange, update),
      instruments: (exchange, list) => state.setInstrumentCount(exchange, list.length),
      // Without this hook the connectors do not subscribe to trades at all.
      ...(trades || flow
        ? {
            trade: (t: TradeEvent) => {
              flow?.push(t);
              trades?.push(t);
            },
          }
        : {}),
      // Likewise for the liquidation feeds.
      ...(liquidations ? { liquidation: (l: LiquidationEvent) => liquidations.push(l) } : {}),
    },
    selectSymbols: async (exchange, boot) => {
      const symbols = await universe.select(exchange, boot);
      state.setTracked(exchange, symbols);
      return symbols;
    },
    onLoadFailed: (exchange) => universe.loadFailed(exchange),
  });
  supervisor.on('connection', (event) => {
    events.push(event);
    if (event.state !== 'open') state.connectionDown(event.exchange, event.connection, event.at);
    void publishConnectionEvent(redis, event).catch(() => undefined);
  });

  // Clock offset to Bybit server time, shown on Bybit's health row (Stage 7, task 0.2).
  const clock = startable.includes('bybit') ? new ClockProbe(logger) : null;
  const probeClock = () => void clock?.probe();
  let clockTimer: NodeJS.Timeout | undefined;

  const publish = async () => {
    const now = Date.now();
    const exchanges = state.exchanges().filter((ex) => state.tracked(ex).length > 0);
    await writeMarketSnapshots(
      redis,
      exchanges.map((ex) => state.snapshot(ex, now)),
    );
    const health = supervisor.health().map((h) => ({
      ...h,
      data: state.dataHealth(h.exchange, now),
      ...(clock && h.exchange === clock.reference ? { clock: clock.health() } : {}),
    }));
    liquidations?.sample(health, now);
    flow?.sample(health, now);
    await writeExchangeHealth(redis, health);
    // Remember bans / rate-limit pauses so a restarted collector keeps honouring them.
    for (const h of health) {
      const until = h.rest?.pausedUntil;
      if (until && until > now && until !== recordedPauses.get(h.exchange)) {
        recordedPauses.set(h.exchange, until);
        await writeRestPause(redis, h.exchange, until);
      }
    }
  };
  const recordedPauses = new Map<ExchangeId, number>();
  const publishTimer = setInterval(
    () =>
      void publish().catch((err: Error) =>
        logger.warn({ err: err.message }, 'publishing market state failed'),
      ),
    PUBLISH_MS,
  );

  // Daily: fresh CoinGecko ranking and instrument lists, then new tracked sets.
  const refreshUniverse = async () => {
    const boots = new Map<ExchangeId, MarketsBootstrap>();
    await Promise.all(
      startable.map(async (ex) => {
        const connector = supervisor.connector(ex);
        // Only running connectors: one that is still starting (e.g. waiting out a ban) is skipped.
        if (!connector || connector.health().state === 'starting') return;
        const boot = await Promise.race([
          connector.loadMarkets(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('timed out after 60 s')), 60_000).unref(),
          ),
        ]).catch((err: Error) => {
          logger.warn(
            { exchange: ex, err: err.message },
            'reloading markets for the universe refresh failed',
          );
          return null;
        });
        if (boot) boots.set(ex, boot);
      }),
    );
    const u = await universe.refresh(boots);
    for (const ex of boots.keys()) {
      const symbols = symbolsFor(u, ex);
      state.setTracked(ex, symbols);
      supervisor.setTracked(ex, symbols);
    }
  };
  const refreshTimer = setInterval(
    () =>
      void refreshUniverse().catch((err: Error) =>
        logger.error({ err: err.message }, 'universe refresh failed'),
      ),
    env.UNIVERSE_REFRESH_HOURS * 3_600_000,
  );

  const stopHeartbeat = startHeartbeat(redis, 'collector', logger);
  // Stage 7, 2B: USDC/USDT for converting Hyperliquid prices (Fair Price consensus, Spread).
  const quoteRate = new QuoteRatePoller(new QuoteRateFetcher(logger), redis, logger);
  // Stage 7, 2C: account fee tiers for Spread and Funding net figures (read-only endpoints only).
  const feeTiers = new FeeTierPoller(
    new FeeTierFetcher({ credentials, hyperliquidWallet: env.HYPERLIQUID_WALLET_ADDRESS, logger }),
    redis,
    EXCHANGE_IDS,
    logger,
  );
  const snapshots = new SnapshotWriter(prisma, state, logger);
  snapshots.start();

  handleShutdown(logger, async () => {
    overview.stop();
    quoteRate.stop();
    if (tradeFilterTimer) clearInterval(tradeFilterTimer);
    feeTiers.stop();
    snapshots.stop();
    clearInterval(storageTimer);
    pacer.stop();
    fundingSync?.stop();
    longShort?.stop();
    candleSync?.stop();
    await trades?.stop();
    if (flowTimer) clearInterval(flowTimer);
    await flow?.flush();
    await liquidations?.close();
    clearInterval(publishTimer);
    clearInterval(refreshTimer);
    clearInterval(clockTimer);
    universe.stop();
    await supervisor.stop();
    await events.close();
    await stopHeartbeat();
    await redis.quit();
    await prisma.$disconnect();
  });

  logger.info(
    {
      exchanges: env.EXCHANGES_ENABLED,
      universe: { size: env.UNIVERSE_SIZE, ranking: env.UNIVERSE_RANKING },
      coingecko: coingecko.plan,
      apiKeys: Object.keys(credentials),
    },
    'collector starting',
  );
  // Bans recorded by a previous process: hold those exchanges' REST requests until they end.
  const pauses = await readRestPauses(redis, startable);
  for (const [exchange, until] of Object.entries(pauses) as [ExchangeId, number][]) {
    pauseSharedLimiter(`${exchange}/rest`, until);
    logger.warn(
      { exchange, until: new Date(until).toISOString() },
      'exchange paused us before the restart; holding its REST requests until then',
    );
  }
  // After the persisted bans are applied, so the first probe honours them.
  probeClock();
  clockTimer = setInterval(probeClock, CLOCK_PROBE_MS);
  await publish();
  overview.start();
  quoteRate.start();
  // The first filter once the instruments are known; then every minute.
  setTimeout(() => void publishTradeFilter(), 15_000).unref();
  feeTiers.start();
  fundingSync?.start();
  longShort?.start();
  candleSync?.start();
  // The first roll-up waits a little so start-up requests go first.
  setTimeout(() => void rollup.run(), 2 * 60_000).unref();
  await supervisor.start();
  logger.info('collector running');
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) console.error(err.message);
  else console.error('collector failed to start:', err);
  process.exit(1);
});
