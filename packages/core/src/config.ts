import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { EXCHANGE_IDS, isExchangeId, type ExchangeId } from './types/exchanges.js';

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Loads the nearest `.env` file, walking up from `startDir` to the repository root
 * (the first directory containing package-lock.json). Variables already present in
 * the environment win over the file. Returns the file path, or null if none was found.
 */
export function loadDotEnv(startDir: string = process.cwd()): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const file = path.join(dir, '.env');
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return file;
    }
    const parent = path.dirname(dir);
    if (existsSync(path.join(dir, 'package-lock.json')) || parent === dir) return null;
    dir = parent;
  }
}

/** Parses environment variables with a zod schema. Error messages never include values. */
export function parseEnv<S extends z.ZodType>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.output<S> {
  // Treat empty strings as unset so `KEY=` in .env falls back to defaults / optional.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const result = schema.safeParse(cleaned);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => {
    const key = issue.path.join('.') || '(root)';
    return `${key}: ${issue.code === 'invalid_type' && issue.input === undefined ? 'is required' : issue.message}`;
  });
  throw new ConfigError(problems);
}

const booleanString = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const exchangeList = z.string().transform((value, ctx): ExchangeId[] => {
  const ids = value
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = ids.filter((id) => !isExchangeId(id));
  if (unknown.length > 0) {
    ctx.addIssue({
      code: 'custom',
      message: `unknown exchange(s): ${unknown.join(', ')}; allowed: ${EXCHANGE_IDS.join(', ')}`,
    });
    return z.NEVER;
  }
  return [...new Set(ids)] as ExchangeId[];
});

export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: booleanString.default(false),
  REDIS_URL: z.url(),
});

export const databaseEnvSchema = z.object({
  DATABASE_URL: z.url(),
});

const optionalSecret = z.string().min(1).optional();

export const collectorEnvSchema = baseEnvSchema.extend({
  ...databaseEnvSchema.shape,
  EXCHANGES_ENABLED: exchangeList.default([...EXCHANGE_IDS]),
  /** Number of assets to monitor. */
  UNIVERSE_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  /** How assets are ranked: CoinGecko market cap, or summed 24 h perpetual turnover. */
  UNIVERSE_RANKING: z.enum(['market_cap', 'volume']).default('market_cap'),
  UNIVERSE_REFRESH_HOURS: z.coerce.number().positive().default(24),
  /** Largest relative gap between an instrument's price and the reference price for a mapping to count. */
  UNIVERSE_MAX_PRICE_DEVIATION: z.coerce.number().positive().max(1).default(0.15),
  /**
   * Tier-2 coins (Stage 7, Phase 4.1): after the top UNIVERSE_SIZE, the next coins by summed 24 h
   * perpetual turnover that are listed on at least UNIVERSE_TIER2_MIN_EXCHANGES exchanges. 0 = off.
   * Started small on the owner's dev PC (owner, 2026-12-10); the prompt proposes 200.
   */
  UNIVERSE_TIER2_SIZE: z.coerce.number().int().min(0).max(1000).default(100),
  UNIVERSE_TIER2_MIN_EXCHANGES: z.coerce.number().int().min(1).max(8).default(2),
  /**
   * New listings (Phase 4.2): found by comparing instrument lists at start and every 15 minutes
   * (`instrument_listings`). A new listing joins tier 2 at once and stays for UNIVERSE_LISTING_DAYS
   * (0 = never added to the universe; the listings bot still reports it). Delisted rows are purged
   * after LISTING_RETENTION_DAYS.
   */
  LISTINGS_ENABLED: booleanString.default(true),
  UNIVERSE_LISTING_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  LISTING_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /**
   * Lead-lag moves (Phase 4.4, Bot 11): a universe coin whose mid moves LEAD_LAG_MIN_MOVE_PCT within
   * LEAD_LAG_WINDOW_SEC on some exchange is recorded with each venue's first-move time (exchange
   * event times). The lead-lag bot signals moves at or above its own `minMovePct`, so keep this
   * threshold at or below it. Stored moves are purged after LEAD_LAG_RETENTION_DAYS.
   */
  LEAD_LAG_ENABLED: booleanString.default(true),
  LEAD_LAG_MIN_MOVE_PCT: z.coerce.number().min(0.05).max(20).default(0.3),
  LEAD_LAG_WINDOW_SEC: z.coerce.number().int().min(2).max(60).default(10),
  LEAD_LAG_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * Stage 8, phase 5: live prices and one-minute candles of the spot pairs on Bybit, Binance and OKX whose
   * coin has a tracked perpetual there. Used by strategy A1 (spot–perp carry). Candles are kept
   * CANDLE_RETENTION_DAYS.
   */
  SPOT_ENABLED: booleanString.default(true),
  COINGECKO_API_KEY: optionalSecret,
  COINGECKO_API_PLAN: z.enum(['demo', 'pro']).default('demo'),
  /**
   * Seconds between CoinGecko polls for the home page (coin figures with 7-day charts, and
   * global market stats). Each poll costs 2 calls (one more per 250 universe coins beyond the
   * first 250) out of the budget the universe build also uses.
   */
  OVERVIEW_REFRESH_SEC: z.coerce.number().int().min(60).max(3600).default(120),
  // Read-only exchange keys (optional). Used only where an endpoint requires a key.
  BYBIT_API_KEY: optionalSecret,
  BYBIT_API_SECRET: optionalSecret,
  BINANCE_API_KEY: optionalSecret,
  BINANCE_API_SECRET: optionalSecret,
  MEXC_API_KEY: optionalSecret,
  MEXC_API_SECRET: optionalSecret,
  BITGET_API_KEY: optionalSecret,
  BITGET_API_SECRET: optionalSecret,
  BITGET_API_PASSPHRASE: optionalSecret,
  BINGX_API_KEY: optionalSecret,
  BINGX_API_SECRET: optionalSecret,
  GATE_API_KEY: optionalSecret,
  GATE_API_SECRET: optionalSecret,
  /**
   * Hyperliquid wallet address (0x…, 40 hex digits) for its account fee tier (public `userFees`
   * request; no key exists or is needed). Empty = default Hyperliquid fees.
   */
  HYPERLIQUID_WALLET_ADDRESS: z
    .string()
    .trim()
    .regex(/^(0x[0-9a-fA-F]{40})?$/, 'must be a 0x address with 40 hex digits')
    .optional()
    .transform((v) => (v ? v : undefined)),
  /** Stream public trades to the engine (needed by the TWAP / DCA detector). */
  TRADES_ENABLED: booleanString.default(true),
  /**
   * Trade filter (Stage 7, 2D): a trade is forwarded when price × size reaches the instrument's
   * threshold, TRADES_TURNOVER_SHARE × its 24 h turnover clamped to [TRADES_MIN_NOTIONAL_USD,
   * TRADES_MAX_MIN_NOTIONAL_USD]. Hyperliquid TWAP slices are always forwarded.
   */
  TRADES_MIN_NOTIONAL_USD: z.coerce.number().min(0).default(100),
  TRADES_TURNOVER_SHARE: z.coerce.number().min(0).max(0.01).default(0.000002),
  TRADES_MAX_MIN_NOTIONAL_USD: z.coerce.number().min(0).default(2_000),
  /** Days of per-minute market snapshots kept in PostgreSQL (history for OI windows and funding). */
  MARKET_SNAPSHOT_RETENTION_DAYS: z.coerce.number().positive().max(365).default(7),
  /**
   * Hours of exchange open-interest history (5-minute steps, with the mark price) written into the
   * snapshots at start for Bybit, Binance and Gate, so OI windows work right after a restart.
   * Only gaps are filled. 0 = off. Binance serves at most 30 days. Default 7 days (Phase 2A; was
   * 24 h): the OI baselines (`baselineDays`, default 7) then have their history right away.
   */
  OI_BACKFILL_HOURS: z.coerce.number().min(0).max(720).default(168),
  /** Store every settled funding rate from the exchanges' history endpoints (`funding_settlements`). */
  FUNDING_HISTORY_ENABLED: booleanString.default(true),
  /** Days of funding history loaded for an instrument that has none stored yet. */
  FUNDING_HISTORY_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** Days of settled funding rates kept; 0 = keep forever (a few thousand rows a day). */
  FUNDING_SETTLEMENT_RETENTION_DAYS: z.coerce.number().int().min(0).max(36500).default(0),
  /** Store the exchanges' one-minute candles for every tracked instrument (`candles_1m`). */
  CANDLES_ENABLED: booleanString.default(true),
  /** How often new one-minute candles are fetched (one request per instrument). */
  CANDLE_SYNC_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  /** Hours of candles loaded for an instrument that has none stored yet, and the longest gap refilled. */
  CANDLE_BACKFILL_HOURS: z.coerce.number().min(0).max(168).default(24),
  /**
   * Days of one-minute candles kept (daily partitions). 35 since Stage 8 (7 before): the demo-trading
   * controls are computed after each week closes and follow trades for days. About 0.36 GB a day.
   */
  CANDLE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(35),
  /** Days of 5-minute bars (rolled up daily from snapshots and candles) kept. */
  BAR_5M_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(180),
  /** Days of hourly bars kept; 0 = keep forever. */
  BAR_1H_RETENTION_DAYS: z.coerce.number().int().min(0).max(36500).default(0),
  /** Days of WebSocket / REST connection events kept in PostgreSQL. */
  CONNECTION_EVENT_RETENTION_DAYS: z.coerce.number().positive().max(3650).default(30),
  /** Record the liquidations the exchanges publish (Bybit, Binance, Bitget, Gate) for the Liquidations page. */
  LIQUIDATIONS_ENABLED: booleanString.default(true),
  /** Days of reported liquidations (and feed coverage minutes) kept in PostgreSQL. At least 30: the page shows 30 days. */
  LIQUIDATION_RETENTION_DAYS: z.coerce.number().min(30).max(3650).default(30),
  /**
   * Stage 7, Phase 3: every received trade summed per instrument and minute before the trade
   * filter (`trade_flow_1m`): full volume, trade count and CVD for the activity and liquidation bots.
   */
  TRADE_FLOW_ENABLED: booleanString.default(true),
  /** Days of per-minute trade flow kept (daily partitions); older days live on in 5-minute bars. */
  TRADE_FLOW_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  /** Poll the exchanges' long/short ratios every 5 minutes (`long_short_ratios`, Phase 3). */
  LONG_SHORT_ENABLED: booleanString.default(true),
  /**
   * Also poll tier-2 coins (Stage 7, Phase 4.1). Off by default: three Binance and OKX requests per
   * instrument every 5 minutes would push a sweep past its period in the shared history pacer.
   */
  LONG_SHORT_TIER2: booleanString.default(false),
  /** Days of long/short ratios kept (the crowd bot's baseline reads up to 30). */
  LONG_SHORT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /** Host overrides for networks where MEXC's documented hosts are blocked (leave empty normally). */
  MEXC_REST_URL: z.url().optional(),
  MEXC_WS_URL: z.url().optional(),
});

/** Telegram: one chat (forum supergroup) with one topic and one bot per scanner. All optional. */
const telegramShape = {
  TELEGRAM_CHAT_ID: z.string().min(1).optional(),
  TELEGRAM_FAIR_PRICE_BOT_TOKEN: optionalSecret,
  TELEGRAM_FAIR_PRICE_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_OPEN_INTEREST_BOT_TOKEN: optionalSecret,
  TELEGRAM_OPEN_INTEREST_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_FUNDING_BOT_TOKEN: optionalSecret,
  TELEGRAM_FUNDING_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_SPREAD_BOT_TOKEN: optionalSecret,
  TELEGRAM_SPREAD_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_TWAP_BOT_TOKEN: optionalSecret,
  TELEGRAM_TWAP_TOPIC_ID: z.coerce.number().int().optional(),
  // Stage 7, Phase 3 bots.
  TELEGRAM_LIQUIDATIONS_BOT_TOKEN: optionalSecret,
  TELEGRAM_LIQUIDATIONS_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_CARRY_BOT_TOKEN: optionalSecret,
  TELEGRAM_CARRY_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_ACTIVITY_BOT_TOKEN: optionalSecret,
  TELEGRAM_ACTIVITY_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_CROWD_BOT_TOKEN: optionalSecret,
  TELEGRAM_CROWD_TOPIC_ID: z.coerce.number().int().optional(),
  // Stage 7, Phase 4 bots.
  TELEGRAM_LISTINGS_BOT_TOKEN: optionalSecret,
  TELEGRAM_LISTINGS_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_WHALES_BOT_TOKEN: optionalSecret,
  TELEGRAM_WHALES_TOPIC_ID: z.coerce.number().int().optional(),
  TELEGRAM_LEAD_LAG_BOT_TOKEN: optionalSecret,
  TELEGRAM_LEAD_LAG_TOPIC_ID: z.coerce.number().int().optional(),
};

export const engineEnvSchema = baseEnvSchema.extend({
  ...databaseEnvSchema.shape,
  ...telegramShape,
  /**
   * Days resolved signals are kept (history in the dashboard). At least 8: restarts restore
   * signals of the last 7 days so cooldowns survive them.
   */
  SIGNAL_RETENTION_DAYS: z.coerce.number().min(8).max(3650).default(90),
  /** Same override as the collector's: the engine fetches MEXC order books for the spread scanner. */
  MEXC_REST_URL: z.url().optional(),
  /**
   * The collector's trade floor, used in the OI scanner's CVD line only while the collector's
   * per-instrument filter (Redis) is missing (same `.env`).
   */
  TRADES_MIN_NOTIONAL_USD: z.coerce.number().min(0).default(100),
});

export const apiEnvSchema = baseEnvSchema.extend({
  ...databaseEnvSchema.shape,
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DASHBOARD_USER: z.string().min(1),
  DASHBOARD_PASSWORD: z.string().min(1),
  SESSION_SECRET: z.string().min(16, 'must be at least 16 characters'),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(168),
  COOKIE_SECURE: booleanString.default(false),
  /** Same override as the collector's: the terminal fetches MEXC candles and order books. */
  MEXC_REST_URL: z.url().optional(),
  /**
   * The collector's trade floor, shown next to the terminal's trade list only while its
   * per-instrument filter (Redis) is missing (same `.env`).
   */
  TRADES_MIN_NOTIONAL_USD: z.coerce.number().min(0).default(100),
  /** How often the terminal re-requests the viewed order book from the exchange (REST). */
  TERMINAL_BOOK_REFRESH_MS: z.coerce.number().int().min(1_000).max(60_000).default(2_000),
  /** How often the terminal re-syncs the newest candles from the exchange (REST). */
  TERMINAL_CANDLE_SYNC_MS: z.coerce.number().int().min(2_000).max(300_000).default(10_000),
  /**
   * Media page: how often the API re-reads a Telegram channel's public web preview (t.me/s/<name>)
   * while someone has the page open. Every viewer shares one read per channel per interval.
   */
  MEDIA_REFRESH_SECONDS: z.coerce.number().int().min(30).max(3_600).default(60),
  /** Price alerts that fired are deleted after this many days (purged hourly by the API). */
  ALERT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
});

/** `exchange:rate` pairs, e.g. "bybit:0.00055,okx:0.0005" (fractions). */
const feeList = z.string().transform((value, ctx): Partial<Record<ExchangeId, number>> => {
  const out: Partial<Record<ExchangeId, number>> = {};
  for (const part of value.split(',').map((s) => s.trim())) {
    if (!part) continue;
    const [ex, raw] = part.split(':').map((s) => s.trim());
    const rate = Number(raw);
    // A rate typed as a percentage (0.055) would be 100 times too high: 1 % is the limit.
    if (!ex || !isExchangeId(ex.toLowerCase()) || !raw || !(rate >= 0 && rate < 0.01)) {
      ctx.addIssue({
        code: 'custom',
        message: 'expected exchange:rate pairs with fractions below 0.01, e.g. bybit:0.00055,okx:0.0005',
      });
      return z.NEVER;
    }
    out[ex.toLowerCase() as ExchangeId] = rate;
  }
  return out;
});

/**
 * Stage 8: the demo-trading simulator. It has no exchange keys and must never get any: it only reads
 * public order books. The Compose service therefore lists its variables instead of loading `.env`.
 */
export const simulatorEnvSchema = baseEnvSchema.extend({
  ...databaseEnvSchema.shape,
  /**
   * Your own taker fees per exchange, read from each exchange's fee page (fractions). Used where the
   * collector has no fetched account tier. An exchange without either uses the published base rate and
   * its trades are marked `feesAssumed`.
   */
  SIM_TAKER_FEES: feeList.default({}),
  /** The same for spot (Bybit, Binance, OKX): spot has its own fee table. */
  SIM_SPOT_TAKER_FEES: feeList.default({}),
  /** Days simulator triggers that led to no trade decision are kept. */
  SIM_TRIGGER_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
  /** Days of account values (every 5 minutes) and coverage minutes kept. Trades are kept forever. */
  SIM_SERIES_RETENTION_DAYS: z.coerce.number().int().min(60).max(3650).default(365),
  /** Daily message (one, silent): sent only when the chat, this bot's token and its topic are all set. */
  TELEGRAM_CHAT_ID: z.string().min(1).optional(),
  TELEGRAM_DEMO_BOT_TOKEN: optionalSecret,
  TELEGRAM_DEMO_TOPIC_ID: z.coerce.number().int().optional(),
  /** Same override as the collector's, for networks where MEXC's documented host is blocked. */
  MEXC_REST_URL: z.url().optional(),
});

/** Example values from `.env.example` that must not survive into production. */
const EXAMPLE_VALUES = new Set(['change-me', 'replace-with-a-long-random-string']);

/**
 * Settings that work but are unsafe on a server. Returned as messages (never containing the
 * values) for the API to log at startup; only checked when NODE_ENV=production.
 */
export function apiSecurityWarnings(
  env: Pick<ApiEnv, 'NODE_ENV' | 'DASHBOARD_PASSWORD' | 'SESSION_SECRET' | 'COOKIE_SECURE' | 'DATABASE_URL'>,
): string[] {
  if (env.NODE_ENV !== 'production') return [];
  const out: string[] = [];
  if (EXAMPLE_VALUES.has(env.DASHBOARD_PASSWORD)) out.push('DASHBOARD_PASSWORD is still the example value');
  else if (env.DASHBOARD_PASSWORD.length < 12) out.push('DASHBOARD_PASSWORD is shorter than 12 characters');
  if (EXAMPLE_VALUES.has(env.SESSION_SECRET)) out.push('SESSION_SECRET is still the example value');
  else if (env.SESSION_SECRET.length < 32) out.push('SESSION_SECRET is shorter than 32 characters');
  if (!env.COOKIE_SECURE)
    out.push(
      'COOKIE_SECURE is false: fine on localhost, but set it to true when the dashboard is served over HTTPS',
    );
  try {
    if (decodeURIComponent(new URL(env.DATABASE_URL).password) === 'mip')
      out.push('the database password is the default (POSTGRES_PASSWORD)');
  } catch {
    // DATABASE_URL was validated as a URL already
  }
  return out;
}

export type BaseEnv = z.output<typeof baseEnvSchema>;
export type CollectorEnv = z.output<typeof collectorEnvSchema>;
export type EngineEnv = z.output<typeof engineEnvSchema>;
export type ApiEnv = z.output<typeof apiEnvSchema>;
export type SimulatorEnv = z.output<typeof simulatorEnvSchema>;
