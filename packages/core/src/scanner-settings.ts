import { z } from 'zod';
import { EXCHANGE_IDS } from './types/exchanges.js';
import { UNIVERSE_TIERS } from './types/market.js';
import type { OiWindow, ScannerId } from './types/scanners.js';

/**
 * Settings every scanner has: filters, deduplication and notification behaviour.
 * All values can be changed at runtime (dashboard / API) without touching code.
 */
export const commonSettingsShape = {
  /** Send Telegram messages (signals are recorded and shown in the dashboard either way). */
  notifyTelegram: z.boolean().default(true),
  /** Only these exchanges; empty = all. */
  exchanges: z.array(z.enum(EXCHANGE_IDS)).default([]),
  /** Only these asset codes (e.g. "BTC"); empty = all. */
  includeAssets: z.array(z.string().min(1)).default([]),
  /** Never these asset codes. */
  excludeAssets: z.array(z.string().min(1)).default([]),
  /**
   * Universe tiers this scanner looks at (Stage 7, Phase 4.1): '1' = the top coins by market cap,
   * '2' = the next coins by perpetual turnover and new listings.
   */
  tiers: z.array(z.enum(UNIVERSE_TIERS)).min(1).default(['1', '2']),
  /** Minimum 24 h turnover of the instrument, quote currency (USDT / USDC ≈ USD). */
  minTurnover24hUsd: z.number().min(0).default(1_000_000),
  /** A condition must hold this long before a signal opens (filters single-tick noise). */
  confirmSec: z.number().min(0).max(3600).default(5),
  /** A signal resolves after its condition has been absent this long. */
  resolveAfterSec: z.number().min(0).max(86_400).default(60),
  /** After resolving, the same signal reappearing within this time reopens it instead of a new message. */
  cooldownMinutes: z.number().min(0).max(10_080).default(30),
  /** Minimum time between edits of an open signal's message. */
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(60),
  /** Relative change of the main metric that counts as significant (edits the message), percent. */
  significantChangePct: z.number().min(0).max(1000).default(25),
  /** Edit the message when the signal resolves. */
  notifyResolved: z.boolean().default(true),

  // --- Stage 7: noise reduction --------------------------------------------------------------
  /**
   * Hysteresis: a signal opens when its metric reaches the open threshold, and stays open while
   * the metric is at least this fraction of it (0.5 = resolves only below half the threshold).
   * A value hovering around the threshold therefore opens one signal, not many.
   */
  resolveRatio: z.number().min(0.1).max(1).default(0.5),
  /**
   * What one signal (and its cooldown) covers. `asset`: one per coin and direction, merging
   * exchanges, windows and instruments; `asset+exchange`: one per coin, exchange and direction;
   * `signal`: one per finding (the behaviour before Stage 7).
   */
  cooldownScope: z.enum(['asset', 'asset+exchange', 'signal']).default('asset'),
  /** Importance is `high` when the metric reaches this multiple of the open threshold. */
  highStrength: z.number().min(1).max(100).default(2),
  /** Importance is also `high` when one signal merges findings from this many exchanges (0 = off). */
  highMinExchanges: z.number().int().min(0).max(8).default(3),
  /**
   * Telegram delivery of `normal` signals: `digest` (listed in the periodic digest), `message`
   * (own message, without notification sound) or `none`. `high` signals always get their own
   * message with a notification.
   */
  normalDelivery: z.enum(['digest', 'message', 'none']).default('digest'),
  /** One digest message per this many minutes, aligned to the clock (0 = no digest messages). */
  digestIntervalMinutes: z.number().int().min(0).max(1440).default(60),
  /**
   * Individual Telegram messages per rolling 24 h (0 = no limit). Beyond it, normal signals go
   * to the digest; high signals are still sent, and the scanner status shows the budget is hit.
   */
  maxSignalsPerDay: z.number().int().min(0).max(1000).default(20),
};

/**
 * Stage 7, Phase 2.0: adaptive thresholds. A metric is compared with what is normal for that coin
 * on that exchange: a robust z-score against the median and MAD of its own stored history.
 */
export const adaptiveSettingsShape = {
  /**
   * `absolute`: the fixed thresholds only; `zscore`: the z-score only; `both`: the z-score must
   * reach `zThreshold` AND the absolute threshold must be met (the absolute values act as floors).
   */
  thresholdMode: z.enum(['absolute', 'zscore', 'both']).default('both'),
  /** Length of the baseline (the instrument's own history behind median and MAD), days. */
  baselineDays: z.number().int().min(1).max(30).default(7),
  /**
   * The z-score is used only once the baseline holds this many hours of data; before that it is
   * "warming up" and never guessed.
   */
  minBaselineHours: z.number().min(1).max(720).default(72),
  /**
   * In `both` mode, while an instrument's z-score is warming up (or its history has no variation),
   * use the absolute threshold alone and say so in the signal. Off: no signal until it is ready.
   */
  absoluteWhileWarmingUp: z.boolean().default(true),
};

export const fairPriceSettingsSchema = z.object({
  ...commonSettingsShape,
  /** |last − mark| / mark × 100 must reach this. */
  minDeviationPct: z.number().min(0).max(100).default(0.5),
  /**
   * Also require the order book to still offer the deviation: ask below mark for LONG, bid
   * above mark for SHORT, by at least `minExecutableEdgePct`. Filters stale last prices.
   */
  requireExecutable: z.boolean().default(true),
  minExecutableEdgePct: z.number().min(0).max(100).default(0.1),
  /** Warn when |mark − index| / index × 100 exceeds this. */
  fairIndexWarnPct: z.number().min(0).max(100).default(0.5),
  /** Notional at the best level on the side you would take. */
  minTopOfBookUsd: z.number().min(0).default(1_000),
  /** Ignore books wider than this (bid–ask spread, percent of mid). */
  maxSpreadPct: z.number().min(0).max(100).default(2),
  // Stage 7, Phase 2B.
  ...adaptiveSettingsShape,
  /**
   * Robust z-score of the executable premium (ask vs mark for LONG, bid vs mark for SHORT) against
   * the instrument's own premium in the baseline period. The fixed thresholds above are the floors.
   */
  zThreshold: z.number().min(0.5).max(50).default(4),
  /**
   * Cross-exchange consensus: also signal when a venue's executable price (ask for LONG, bid for
   * SHORT) is this far from the depth-weighted median mid of the same coin's other venues, percent.
   * 0 switches the consensus check off.
   */
  minConsensusEdgePct: z.number().min(0).max(100).default(0.3),
  /** Other venues needed for a consensus (the venue itself is never part of its own consensus). */
  minConsensusVenues: z.number().int().min(1).max(6).default(2),
  /**
   * Mark a deviation as "in line with funding" (LONG while funding is negative, SHORT while it is
   * positive, beyond `fundingAlignMin24hPct` per 24 h) and keep it at normal importance: the
   * discount or premium is already priced into funding.
   */
  fundingAlignment: z.boolean().default(true),
  fundingAlignMin24hPct: z.number().min(0).max(100).default(0.05),
  /**
   * Hyperliquid's own thresholds: its mark is a median of oracle, book and external prices and its
   * prices are in USDC, so its deviations behave differently. Same defaults as the others; adjust
   * after looking at the backtest (`tools/backtest-fair-price.ts`).
   */
  hyperliquid: z
    .object({
      minDeviationPct: z.number().min(0).max(100),
      minExecutableEdgePct: z.number().min(0).max(100),
      minConsensusEdgePct: z.number().min(0).max(100),
    })
    .default({ minDeviationPct: 0.5, minExecutableEdgePct: 0.1, minConsensusEdgePct: 0.3 }),
});

export const OI_WINDOW_MS: Record<OiWindow, number> = {
  '5m': 5 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
};

const oiThreshold = (growthPct: number, declinePct: number) =>
  z
    .object({ growthPct: z.number().min(0).max(1000), declinePct: z.number().min(0).max(100) })
    .default({ growthPct, declinePct });

export const openInterestSettingsSchema = z.object({
  ...commonSettingsShape,
  // OI windows are already averaged over minutes; no extra confirmation needed.
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(300),
  cooldownMinutes: z.number().min(0).max(10_080).default(60),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(300),
  /** Signal when OI grows / declines by at least this much within the window (percent). */
  thresholds: z
    .object({
      '5m': oiThreshold(3, 3),
      '30m': oiThreshold(8, 6),
      '1h': oiThreshold(12, 8),
      '4h': oiThreshold(25, 15),
    })
    .default({
      '5m': { growthPct: 3, declinePct: 3 },
      '30m': { growthPct: 8, declinePct: 6 },
      '1h': { growthPct: 12, declinePct: 8 },
      '4h': { growthPct: 25, declinePct: 15 },
    }),
  signalOnGrowth: z.boolean().default(true),
  signalOnDecline: z.boolean().default(true),
  ...adaptiveSettingsShape,
  /**
   * Robust z-score of the window's OI change against the instrument's own changes over the same
   * window length in the baseline period (Phase 2.0). The percentages above are the floors.
   */
  zThreshold: z.number().min(0.5).max(50).default(4),
  /** Current OI × mark price. */
  minOiUsd: z.number().min(0).default(2_000_000),
  /** Notional at the best bid and at the best ask (the smaller of the two). */
  minTopOfBookUsd: z.number().min(0).default(1_000),
});

export const fundingSettingsSchema = z.object({
  ...commonSettingsShape,
  // Funding moves slowly; wait before announcing and keep messages calm.
  confirmSec: z.number().min(0).max(3600).default(60),
  resolveAfterSec: z.number().min(0).max(86_400).default(600),
  cooldownMinutes: z.number().min(0).max(10_080).default(240),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(900),
  /** |funding normalised to 24 h| that counts as extreme, percent. */
  extreme24hPct: z.number().min(0).max(100).default(0.3),
  signalExtremes: z.boolean().default(true),
  /**
   * An extreme funding signal becomes `high` (a new message with a notification) when the next
   * settlement is this close, minutes (0 = off).
   */
  preSettlementMinutes: z.number().min(0).max(1440).default(30),
  // Stage 7, Phase 2C.
  /** Signal extreme funding only within `preSettlementMinutes` of the next settlement. */
  extremesOnlyBeforeSettlement: z.boolean().default(false),
  /** Settled rates (funding_settlements) behind the persistence score. */
  persistenceSettlements: z.number().int().min(3).max(24).default(9),
  /**
   * Extreme funding needs at least this share of those settlements on the same side (0–1). 0 = the
   * score is shown but does not filter.
   */
  minPersistence: z.number().min(0).max(1).default(0),
  /** Signal when an exchange changes a contract's funding interval (e.g. 8 h → 4 h). */
  signalIntervalChanges: z.boolean().default(true),
  /** How long after the change it stays a signal, hours. */
  intervalChangeHours: z.number().min(1).max(8).default(6),
});

const fee = (v: number) => z.number().min(0).max(0.01).default(v);

/**
 * Default taker fees (fraction): published base-tier rates, or the contract metadata where the
 * exchange publishes it (MEXC, Bitget, BingX, Gate). Your account tier may differ: adjust here.
 */
export const DEFAULT_TAKER_FEES = {
  bybit: 0.00055,
  binance: 0.0005,
  mexc: 0.0004,
  hyperliquid: 0.00045,
  bitget: 0.0006,
  bingx: 0.0005,
  gate: 0.00075,
  /** OKX regular-user taker rate for USDT-margined swaps (fee schedule, tier Lv1). */
  okx: 0.0005,
} as const;

export const spreadSettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(3),
  resolveAfterSec: z.number().min(0).max(86_400).default(30),
  cooldownMinutes: z.number().min(0).max(10_080).default(15),
  /** Gross spread (best bid of the dearer venue vs best ask of the cheaper one), percent. */
  minGrossSpreadPct: z.number().min(0).max(100).default(0.3),
  /** Net spread after fees, VWAP slippage and funding, percent of the purchase. */
  minNetSpreadPct: z.number().min(-100).max(100).default(0.1),
  /** Position size per leg used for VWAP and profit, USD (owner decision 2026-12-09: $1,000). */
  positionUsd: z.number().positive().default(1_000),
  /** Funding is charged / credited over this holding period, hours (0 = ignore funding). */
  holdingHours: z.number().min(0).max(720).default(8),
  /**
   * Paper trades (outcome tracking): a spread signal's paper position is closed when the signal
   * resolves, or after this many hours at the latest.
   */
  paperMaxHoldingHours: z.number().min(0.1).max(720).default(24),
  /** Larger gaps are treated as a probable instrument-mapping problem, never as a signal. */
  maxPlausibleSpreadPct: z.number().min(0).max(1000).default(5),
  /**
   * Both quotes must be this close in time, ms, after removing each exchange's measured feed delay
   * (Stage 7, 2C: event time ≈ receive time − median delay).
   */
  maxQuoteSkewMs: z.number().min(0).max(600_000).default(1_000),
  /** A leg whose feed delay p95 exceeds this (or is unknown) is marked "low reliability", ms. */
  lowReliabilityLatencyMs: z.number().min(0).max(60_000).default(1_000),
  /**
   * Compare USDC-quoted (Hyperliquid) with USDT-quoted contracts. Hyperliquid prices are converted
   * with the USDC/USDT spot rate when it is available; otherwise the basis is ignored and flagged.
   */
  allowMixedQuotes: z.boolean().default(true),
  // Stage 7, Phase 2C: the pair's own gap history (asset, buy venue, sell venue).
  ...adaptiveSettingsShape,
  /** Robust z-score of the gross gap against this venue pair's history. The net floor still applies. */
  zThreshold: z.number().min(0.5).max(50).default(4),
  takerFees: z
    .object({
      bybit: fee(DEFAULT_TAKER_FEES.bybit),
      binance: fee(DEFAULT_TAKER_FEES.binance),
      mexc: fee(DEFAULT_TAKER_FEES.mexc),
      hyperliquid: fee(DEFAULT_TAKER_FEES.hyperliquid),
      bitget: fee(DEFAULT_TAKER_FEES.bitget),
      bingx: fee(DEFAULT_TAKER_FEES.bingx),
      gate: fee(DEFAULT_TAKER_FEES.gate),
      okx: fee(DEFAULT_TAKER_FEES.okx),
    })
    .default({ ...DEFAULT_TAKER_FEES }),
});

export const twapSettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(900),
  cooldownMinutes: z.number().min(0).max(10_080).default(60),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(300),
  /** Edit the message when the executed volume grew by this much. */
  significantChangePct: z.number().min(0).max(1000).default(50),
  /** Trades of the last N minutes are analysed. */
  windowMinutes: z.number().min(5).max(120).default(30),
  /** Minimum number of similar executions on one side. */
  minSlices: z.number().int().min(3).max(1000).default(10),
  /** The executions must span at least this long. */
  minDurationSec: z.number().min(0).max(86_400).default(180),
  /** Executed volume of the pattern, USD: the floor of the threshold. */
  minNotionalUsd: z.number().min(0).default(25_000),
  /**
   * Executed volume must also reach this share of the instrument's 24 h turnover, percent
   * (threshold = max(minNotionalUsd, share × turnover)). Exchange-confirmed Hyperliquid TWAPs
   * need only `minNotionalUsd`. 0 = off.
   */
  minNotionalPctOfTurnover: z.number().min(0).max(100).default(0.05),
  /** Executions count as "similar size" within this tolerance, percent. */
  sizeTolerancePct: z.number().min(1).max(100).default(15),
  /** Heuristic patterns below this confidence (0–1) are not reported. */
  minConfidence: z.number().min(0).max(1).default(0.75),
  /** Report Hyperliquid TWAP slices (zero transaction hash) as exchange-confirmed. */
  hyperliquidConfirmed: z.boolean().default(true),
  /**
   * Binance's own pattern settings (Stage 7, 2D): its public stream is aggTrade, which merges fills
   * at the same price and side within 100 ms, so one "execution" can be several fills. Same
   * defaults as the others (Binance produced 1 heuristic signal in 3 days when this was added).
   */
  binance: z
    .object({
      minSlices: z.number().int().min(3).max(1000),
      sizeTolerancePct: z.number().min(1).max(100),
      minConfidence: z.number().min(0).max(1),
    })
    .default({ minSlices: 10, sizeTolerancePct: 15, minConfidence: 0.75 }),
  /**
   * Fetch the fill history of TWAP wallets (Hyperliquid `userTwapSliceFills`, one request a minute
   * at most), for executed figures beyond the 10 wallets the WebSocket can follow.
   */
  hyperliquidFillHistory: z.boolean().default(true),
});

/**
 * Default maker fees (fraction): published base-tier maker rates, used by Carry when `feeMode` is
 * `maker`. Your account tier may differ: adjust in the Carry settings.
 */
export const DEFAULT_MAKER_FEES = {
  bybit: 0.0002,
  binance: 0.0002,
  mexc: 0,
  hyperliquid: 0.00015,
  bitget: 0.0002,
  bingx: 0.0002,
  gate: 0.0002,
  okx: 0.0002,
} as const;

/** Stage 7, Phase 3, Bot 6: liquidation cascades across exchanges. */
export const liquidationsSettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(180),
  cooldownMinutes: z.number().min(0).max(10_080).default(30),
  /** Rolling window over which liquidations, price and OI change are summed, minutes. */
  windowMinutes: z.number().int().min(1).max(15).default(5),
  /** One side's liquidations across exchanges in the window, USD: the floor in `both` mode. */
  minLiquidationUsd: z.number().min(0).default(500_000),
  ...adaptiveSettingsShape,
  /**
   * Robust z-score of the side's window total (on log10(1 + USD)) against the coin's own 5-minute
   * totals in the baseline period. The USD floor above still applies in `both` mode.
   */
  zThreshold: z.number().min(0.5).max(50).default(4),
  /** Require open interest to fall over the window (median across the coin's exchanges). */
  requireOiDecline: z.boolean().default(true),
  /** Require the price to move the liquidated side's way by at least `minPriceMovePct`. */
  requirePriceMove: z.boolean().default(true),
  minPriceMovePct: z.number().min(0).max(50).default(0.3),
  /** Also signal when a cascade stops: liquidations fade and the price stabilises. */
  signalExhaustion: z.boolean().default(true),
  /** Quiet minutes that make a cascade "exhausting". */
  exhaustionQuietMinutes: z.number().int().min(1).max(10).default(2),
  /** In those minutes each minute's liquidations stay below this share of the peak minute (0–1). */
  exhaustionRatio: z.number().min(0).max(1).default(0.2),
  /** And the price moved at most this much over them, percent. */
  exhaustionStableMovePct: z.number().min(0).max(10).default(0.3),
  /** How long after a cascade its exhaustion is still looked for, minutes. */
  exhaustionLookbackMinutes: z.number().int().min(5).max(120).default(20),
});

const carryHorizon = z.number().int().min(1).max(90);
const makerFee = (v: number) => z.number().min(-0.001).max(0.01).default(v);

/** Stage 7, Phase 3, Bot 7: funding carry between two perpetuals of one coin. */
export const carrySettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(60),
  resolveAfterSec: z.number().min(0).max(86_400).default(600),
  cooldownMinutes: z.number().min(0).max(10_080).default(240),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(900),
  /**
   * Horizons, in settlements of the leg that settles least often (1 = until its next settlement).
   * Each leg's own settlements in that time are counted on its real schedule.
   */
  horizons: z.array(carryHorizon).min(1).max(5).default([1, 3, 9]),
  /** Expected net carry over a horizon (funding + entry + exit − fees), percent of the position. */
  minNetPct: z.number().min(-100).max(100).default(0.1),
  /** Position size per leg for the order-book VWAP and dollar figures, USD. */
  positionUsd: z.number().positive().default(1_000),
  /** Settled rates behind each leg's persistence weight. */
  persistenceSettlements: z.number().int().min(3).max(24).default(9),
  /** Order books are fetched for at most this many pairs per evaluation (the best funding first). */
  maxBookChecks: z.number().int().min(1).max(30).default(6),
  /** `taker`: four taker fees (account tier when fetched, else the default); `maker`: the maker fees below. */
  feeMode: z.enum(['taker', 'maker']).default('taker'),
  makerFees: z
    .object({
      bybit: makerFee(DEFAULT_MAKER_FEES.bybit),
      binance: makerFee(DEFAULT_MAKER_FEES.binance),
      mexc: makerFee(DEFAULT_MAKER_FEES.mexc),
      hyperliquid: makerFee(DEFAULT_MAKER_FEES.hyperliquid),
      bitget: makerFee(DEFAULT_MAKER_FEES.bitget),
      bingx: makerFee(DEFAULT_MAKER_FEES.bingx),
      gate: makerFee(DEFAULT_MAKER_FEES.gate),
      okx: makerFee(DEFAULT_MAKER_FEES.okx),
    })
    .default({ ...DEFAULT_MAKER_FEES }),
  /** Pair Hyperliquid (USDC) with USDT contracts, converting with the live USDC/USDT rate. */
  allowMixedQuotes: z.boolean().default(true),
  /** A larger price gap between the legs is treated as a mapping problem, never as a signal, percent. */
  maxPlausibleGapPct: z.number().min(0).max(100).default(5),
});

export const ACTIVITY_WINDOWS = ['5m', '15m'] as const;
export type ActivityWindow = (typeof ACTIVITY_WINDOWS)[number];

/** Stage 7, Phase 3, Bot 8: activity far above the same time of day, on several exchanges. */
export const activitySettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(600),
  cooldownMinutes: z.number().min(0).max(10_080).default(60),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(300),
  windows: z.array(z.enum(ACTIVITY_WINDOWS)).min(1).default(['5m', '15m']),
  /** Which metrics count: volume, trade count, price range (all from the full trade flow), OI change. */
  metrics: z
    .object({ volume: z.boolean(), trades: z.boolean(), range: z.boolean(), openInterest: z.boolean() })
    .default({ volume: true, trades: true, range: true, openInterest: true }),
  /**
   * `zscore`: robust z-score (log scale) against the same time of day; `absolute`: times the normal
   * (median) value only; `both`: both must be met.
   */
  thresholdMode: z.enum(['absolute', 'zscore', 'both']).default('both'),
  zThreshold: z.number().min(0.5).max(50).default(4),
  /** Times the same-time-of-day median a metric must reach (the floor in `both` mode). */
  minTimesNormal: z.number().min(1).max(1000).default(3),
  /** Days of history behind the same-time-of-day baseline. */
  baselineDays: z.number().int().min(2).max(30).default(14),
  /** Days with data at that time of day needed before a metric is judged ("warming up" before). */
  minBaselineDays: z.number().int().min(1).max(30).default(3),
  /** Buckets within this many minutes of the same time of day on earlier days form the baseline. */
  timeOfDayMinutes: z.number().int().min(0).max(180).default(30),
  /** Anomalous metrics an exchange needs to count. */
  minMetrics: z.number().int().min(1).max(4).default(1),
  /**
   * An exchange counts only when at least one trade-flow metric (volume, trade count or price
   * range) is anomalous; an OI change alone is the Open Interest bot's job (Stage 7, Phase 4).
   */
  requireFlowMetric: z.boolean().default(true),
  /** Exchanges that must be anomalous at once. */
  minExchanges: z.number().int().min(1).max(8).default(2),
  /** Traded value in the window on an exchange before it can count, USD. */
  minWindowVolumeUsd: z.number().min(0).default(100_000),
  /** "Moved first" = the first minute at this multiple of the exchange's normal per-minute volume. */
  firstMoverFactor: z.number().min(1).max(100).default(3),
});

/** Stage 7, Phase 3, Bot 12: crowded positioning from the exchanges' long/short ratios. */
export const crowdSettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(1800),
  cooldownMinutes: z.number().min(0).max(10_080).default(720),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(1800),
  // Hours-to-days horizon (owner, 2026-12-09: lower priority): fewer own messages.
  maxSignalsPerDay: z.number().int().min(0).max(1000).default(10),
  /** Days of hourly long/short points behind each baseline (the collector keeps LONG_SHORT_RETENTION_DAYS). */
  baselineDays: z.number().int().min(1).max(30).default(7),
  /** Hours of points needed before a z-score is used ("warming up" before; there is no fixed fallback). */
  minBaselineHours: z.number().min(6).max(720).default(72),
  /** Robust z-score of the all-accounts long share against the coin's own history on that exchange. */
  zThreshold: z.number().min(0.5).max(50).default(3),
  /** Funding the same way as the crowd, per 24 h, percent (positive for crowded longs). */
  minFunding24hPct: z.number().min(0).max(100).default(0.03),
  /** Open interest must have risen at least this much over `oiWindowHours`, percent. */
  minOiRisePct: z.number().min(-100).max(1000).default(1),
  oiWindowHours: z.number().min(0.5).max(8).default(1),
  signalCrowded: z.boolean().default(true),
  /** Exchanges that must agree on the crowded side. */
  minExchanges: z.number().int().min(1).max(4).default(1),
  /** Top traders' long share minus all accounts' long share: z-score and minimum gap (percentage points). */
  signalDivergence: z.boolean().default(true),
  divergenceZThreshold: z.number().min(0.5).max(50).default(3),
  minDivergencePct: z.number().min(0).max(100).default(10),
  /** Ratios older than this are not used (exchanges publish every 5 minutes), minutes. */
  maxDataAgeMinutes: z.number().min(5).max(120).default(15),
});

/** Stage 7, Phase 4.2, Bot 9: new perpetual listings and delistings. */
export const listingsSettingsSchema = z.object({
  ...commonSettingsShape,
  // A fresh listing has no 24 h turnover yet.
  minTurnover24hUsd: z.number().min(0).default(0),
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(120),
  cooldownMinutes: z.number().min(0).max(10_080).default(1440),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(900),
  /** A listing signal stays open (its message updated with funding, OI and spreads) this long after it was found, hours. */
  trackHours: z.number().min(0.5).max(72).default(6),
  /** Report instruments that left an exchange's tradable list (delisted, settling or close-only). */
  signalDelistings: z.boolean().default(true),
  /** Only delistings of instruments that were in the monitored universe. */
  delistingsUniverseOnly: z.boolean().default(true),
  /** A delisting signal stays open this long, hours. */
  delistingHours: z.number().min(0.1).max(72).default(1),
  /** A listing of a coin already traded on another monitored exchange is high importance. */
  highWhenTradedElsewhere: z.boolean().default(true),
  /**
   * A listing outside the universe is tied to other venues by its ticker; it counts as the same coin
   * only when its mid is within this distance of their median mid (tickers collide), percent.
   */
  maxPriceMatchPct: z.number().min(1).max(100).default(15),
});

/** Stage 7, Phase 4.3, Bot 10: large Hyperliquid positions of public wallets. */
export const whalesSettingsSchema = z.object({
  ...commonSettingsShape,
  minTurnover24hUsd: z.number().min(0).default(0),
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(900),
  cooldownMinutes: z.number().min(0).max(10_080).default(120),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(300),
  /** A Hyperliquid trade of at least this notional adds both wallets to the watch list, USD. */
  discoverTradeUsd: z.number().min(1_000).default(250_000),
  /** Also watch wallets seen executing TWAP slices. */
  discoverTwapWallets: z.boolean().default(true),
  /** Wallets watched at most; the least recently active give way. */
  maxWallets: z.number().int().min(1).max(2_000).default(300),
  /** Seconds between two position requests (one wallet each; weight 2 of the 1,200 per minute). */
  pollIntervalSec: z.number().min(0.5).max(60).default(1.5),
  /** Positions smaller than this are not reported, USD. */
  minPositionUsd: z.number().min(0).default(1_000_000),
  /** An open, increase or reduction of at least this much between two polls, USD. */
  minChangeUsd: z.number().min(0).default(500_000),
  /** Report large positions whose mark price is within this distance of their liquidation price, percent. */
  liquidationDistancePct: z.number().min(0).max(50).default(5),
  signalOpens: z.boolean().default(true),
  signalReductions: z.boolean().default(true),
  signalNearLiquidation: z.boolean().default(true),
});

/** Stage 7, Phase 4.4, Bot 11: which exchange moves first, and lagging venues. */
export const leadLagSettingsSchema = z.object({
  ...commonSettingsShape,
  confirmSec: z.number().min(0).max(3600).default(0),
  resolveAfterSec: z.number().min(0).max(86_400).default(20),
  cooldownMinutes: z.number().min(0).max(10_080).default(30),
  minUpdateIntervalSec: z.number().min(0).max(86_400).default(10),
  /**
   * Signal moves of at least this much on the leading exchange, percent. The collector records moves
   * from LEAD_LAG_MIN_MOVE_PCT within LEAD_LAG_WINDOW_SEC (env); smaller values here change nothing.
   */
  minMovePct: z.number().min(0.05).max(20).default(0.6),
  /** A venue is lagging while it has moved less than this share of the leader's move. */
  maxLagShare: z.number().min(0).max(0.9).default(0.3),
  /** Depth at the lagging venue's best level on the entry side, USD. */
  minDepthUsd: z.number().min(0).default(5_000),
  /** Venues whose measured feed delay (p95) is above this are left out, ms. */
  maxFeedDelayMs: z.number().min(100).max(30_000).default(3_000),
  /** Signal lagging venues (the statistics are collected either way). */
  signalLaggards: z.boolean().default(true),
  /** Hours of moves behind the per-coin statistics. */
  statsHours: z.number().min(1).max(720).default(24),
});

export type CommonSettings = z.output<z.ZodObject<typeof commonSettingsShape>>;
export type LiquidationsSettings = z.output<typeof liquidationsSettingsSchema>;
export type CarrySettings = z.output<typeof carrySettingsSchema>;
export type ActivitySettings = z.output<typeof activitySettingsSchema>;
export type CrowdSettings = z.output<typeof crowdSettingsSchema>;
export type ListingsSettings = z.output<typeof listingsSettingsSchema>;
export type WhalesSettings = z.output<typeof whalesSettingsSchema>;
export type LeadLagSettings = z.output<typeof leadLagSettingsSchema>;
export type AdaptiveSettings = z.output<z.ZodObject<typeof adaptiveSettingsShape>>;
export type TwapSettings = z.output<typeof twapSettingsSchema>;
export type SpreadSettings = z.output<typeof spreadSettingsSchema>;
export type FundingSettings = z.output<typeof fundingSettingsSchema>;
export type FairPriceSettings = z.output<typeof fairPriceSettingsSchema>;
export type OpenInterestSettings = z.output<typeof openInterestSettingsSchema>;

/** Settings schema per scanner. Scanners not built yet use the common settings only. */
export const SCANNER_SETTINGS_SCHEMAS: Record<ScannerId, z.ZodObject> = {
  'fair-price': fairPriceSettingsSchema,
  'open-interest': openInterestSettingsSchema,
  funding: fundingSettingsSchema,
  spread: spreadSettingsSchema,
  twap: twapSettingsSchema,
  liquidations: liquidationsSettingsSchema,
  carry: carrySettingsSchema,
  activity: activitySettingsSchema,
  crowd: crowdSettingsSchema,
  listings: listingsSettingsSchema,
  whales: whalesSettingsSchema,
  'lead-lag': leadLagSettingsSchema,
};

/**
 * JSON Schema of a scanner's settings (types, bounds, enums), so a client can build a form
 * without copying the rules. Validation still happens on the server with the zod schema.
 */
export function settingsJsonSchema(scanner: ScannerId): Record<string, unknown> {
  return z.toJSONSchema(SCANNER_SETTINGS_SCHEMAS[scanner], { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Applies a partial settings update: nested objects (OI `thresholds`, spread `takerFees`) are
 * merged key by key, so submitting one threshold keeps the others; arrays and scalars replace.
 */
export function mergeSettings(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const base = out[key];
    out[key] = isPlainObject(base) && isPlainObject(value) ? mergeSettings(base, value) : value;
  }
  return out;
}

export function defaultSettings(scanner: ScannerId): Record<string, unknown> {
  return SCANNER_SETTINGS_SCHEMAS[scanner].parse({}) as Record<string, unknown>;
}

/**
 * Validates stored or submitted settings. Unknown keys are dropped; missing keys get defaults.
 * Returns the problems (key: message) instead of throwing, so callers can report them.
 */
export function parseScannerSettings(
  scanner: ScannerId,
  raw: unknown,
): { ok: true; settings: Record<string, unknown> } | { ok: false; problems: string[] } {
  const result = SCANNER_SETTINGS_SCHEMAS[scanner].safeParse(raw ?? {});
  if (result.success) return { ok: true, settings: result.data as Record<string, unknown> };
  return {
    ok: false,
    problems: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  };
}
