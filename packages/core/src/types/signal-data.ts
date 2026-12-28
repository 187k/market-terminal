import type { ExchangeId } from './exchanges.js';
import type { UniverseTier } from './market.js';
import type { OiWindow } from './scanners.js';

/**
 * Scanner-specific details stored in `SignalDto.data`. The engine builds them, the Telegram
 * formatter and the dashboard render them. Signals stored before a field was added may lack it,
 * so readers must tolerate missing optional data.
 */

/** Heuristic risk level: 0–1 reasons = low, 2 = medium, 3+ = high. */
export interface RiskAssessment {
  level: 'low' | 'medium' | 'high';
  reasons: string[];
}

export interface FairPriceData extends Record<string, unknown> {
  exchange: string;
  symbol: string;
  asset: string;
  url: string | null;
  last: number;
  mark: number;
  index: number | null;
  indexKind: 'index' | 'oracle';
  bid: number | null;
  ask: number | null;
  deviationPct: number;
  executableEdgePct: number | null;
  fairVsIndexPct: number | null;
  fairIndexWarning: boolean;
  spreadPct: number | null;
  topOfBookUsd: number | null;
  turnover24h: number | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  nextFundingTime: number | null;
  maxLeverage: number | null;
  maxLeverageNote: string | null;
  quote: string;
  risk: RiskAssessment;
  // Stage 7, Phase 2B (absent in older signals).
  /** What the signal fired on: the deviation from its own mark, from the other venues, or both. */
  basis?: 'mark' | 'consensus' | 'both';
  /** Direction of this finding (the mark deviation may point the other way when basis = consensus). */
  direction?: 'LONG' | 'SHORT';
  thresholdBasis?: ThresholdBasis | null;
  zThreshold?: number;
  /** Executable premium vs the mark on the side taken (ask for LONG, bid for SHORT). */
  premium?: FairPricePremium;
  consensus?: FairPriceConsensus | null;
  /** Funding per 24 h, percent; null when the rate or interval is unknown. */
  funding24hPct?: number | null;
  /** LONG while funding is negative or SHORT while it is positive: kept at normal importance. */
  fundingAligned?: boolean;
  /** Thresholds used for this venue (Hyperliquid has its own). */
  thresholds?: { minDeviationPct: number; minExecutableEdgePct: number; minConsensusEdgePct: number };
}

/** A value's robust z-score against the instrument's own history (null with a note when unavailable). */
export interface BaselineScore {
  z: number | null;
  /** `warming_up` (too little history), `no_variation` (MAD 0) or `no_book` (no quote now). */
  zNote: 'warming_up' | 'no_variation' | 'no_book' | null;
  /** Median of the history, same unit as the value. */
  medianPct: number | null;
  /** 1.4826 × MAD: one robust standard deviation. */
  typicalPct: number | null;
}

export interface FairPricePremium extends BaselineScore {
  side: 'ask' | 'bid';
  /** (ask − mark) / mark × 100 or (bid − mark) / mark × 100. */
  pct: number | null;
}

export interface FairPriceConsensus extends BaselineScore {
  /** Depth-weighted median mid of the other venues, per asset unit, in USDT terms. */
  price: number;
  /** Other venues in it. */
  venues: number;
  /** This venue's executable price vs the consensus: positive = cheaper ask (LONG) / dearer bid (SHORT). */
  edgePct: number;
  /** This venue's best bid and ask on the same basis as `price` (per asset unit, USDT terms). */
  bid: number;
  ask: number;
  /** Per-venue mids used (per asset unit, USDT terms) with their best-level depth. */
  legs: { exchange: string; mid: number; depthUsd: number; converted: boolean }[];
  /** USDC → USDT conversion applied to Hyperliquid, e.g. "1 USDC = 1.00025 USDT (Bybit spot USDCUSDT)". */
  conversion: string | null;
}

/**
 * The four market scenarios of the OI scanner (price × OI direction):
 * 1 = price ↑ OI ↑, 2 = price ↓ OI ↑, 3 = price ↑ OI ↓, 4 = price ↓ OI ↓.
 */
export type OiScenarioId = 1 | 2 | 3 | 4;

export type OiWindowResult =
  | {
      available: true;
      changePct: number;
      changeBase: number;
      changeUsd: number;
      previous: number;
      previousTs: number;
      priceChangePct: number | null;
      scenario: OiScenarioId | null;
      /**
       * Stage 7 (Phase 2.0): robust z-score of this change against the instrument's own changes over
       * the same window length; null with `zNote` when it cannot be computed. Absent in older signals.
       */
      z?: number | null;
      zNote?: 'warming_up' | 'no_variation' | null;
      /** Typical size of such a change for this instrument (1.4826 × MAD), percent. */
      typicalPct?: number | null;
      /** The price change in units of the coin's own volatility (σ of 1-minute returns × √minutes). */
      priceSigma?: number | null;
    }
  | { available: false; reason: 'warming_up' | 'no_snapshot' };

/** How a signal's strength was reached (Stage 7, `thresholdMode`). */
export type ThresholdBasis = 'absolute' | 'zscore' | 'both' | 'absolute_warming_up';

/** ΔOI ÷ traded volume over (most of) the window: position building (high) vs churn (low). */
export type OiVolumeRatio =
  | {
      available: true;
      window: OiWindow;
      /** |ΔOI| ÷ volume, both in base units, over the span the candles cover. */
      ratio: number;
      oiChangeBase: number;
      volumeBase: number;
      /** Minutes covered (the candles are synced every few minutes, so the newest ones may be missing). */
      spanMinutes: number;
    }
  | { available: false; reason: string };

/** Cumulative volume delta from the trade stream: aggressive buys minus aggressive sells. */
export type OiCvd =
  | {
      available: true;
      window: string;
      buyUsd: number;
      sellUsd: number;
      netUsd: number;
      trades: number;
      /** Trades below this value are not in the stream (collector filter). */
      minTradeUsd: number;
    }
  | { available: false; reason: string };

/** Liquidations reported by the exchange for this instrument in the window. */
export type OiLiquidations =
  | {
      available: true;
      window: string;
      /** Liquidated long positions, quote currency. */
      longUsd: number;
      shortUsd: number;
      count: number;
      /** Share of the window in which the feed was connected. */
      coveragePct: number;
      /** `sampled`: the exchange sends at most one liquidation per symbol and second. */
      feed: 'all' | 'sampled';
    }
  | { available: false; reason: string };

/** The asset's OI change in the same window on every exchange (percentages only; units differ). */
export interface OiAggregate {
  window: OiWindow;
  exchanges: number;
  medianPct: number;
  rising: number;
  falling: number;
  legs: { exchange: string; changePct: number }[];
}

export interface OpenInterestData extends Record<string, unknown> {
  exchange: string;
  symbol: string;
  asset: string;
  url: string | null;
  direction: 'UP' | 'DOWN';
  primaryWindow: OiWindow;
  windows: Record<OiWindow, OiWindowResult>;
  openInterest: number;
  openInterestUsd: number;
  price: number;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  turnover24h: number | null;
  /** Not collected in this version; available from REST on Bybit, Binance, Bitget and Gate only. */
  longShortRatio: null;
  oiNote: string | null;
  // Stage 7, Phase 2A (absent in older signals) ------------------------------------------------
  thresholdBasis?: ThresholdBasis;
  zThreshold?: number;
  /** σ of 1-minute returns over 24 h, percent (stored candles). */
  volatility1mPct?: number | null;
  oiVolume?: OiVolumeRatio;
  cvd?: OiCvd;
  liquidations?: OiLiquidations;
  aggregate?: OiAggregate | null;
}

export interface FundingSettlement {
  /** Settlement time (the nextFundingTime that passed). */
  at: number;
  /** Last live rate observed before that settlement (minute snapshots). */
  rate: number;
}

export interface FundingLegData {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  quote: string;
  rate: number;
  intervalHours: number;
  rate24h: number;
  nextFundingTime: number | null;
  lastSettled: FundingSettlement | null;
  mark: number | null;
  turnover24h: number | null;
  // Stage 7, Phase 2C (absent in older signals).
  /** Best bid / ask per asset unit (multiplier applied), for the arbitrage entry. */
  bid?: number | null;
  ask?: number | null;
  /** Persistence of the current sign over the last settled rates (funding_settlements). */
  persistence?: FundingPersistenceData | null;
  /** Why persistence is missing: settlements not loaded yet or none stored. */
  persistenceNote?: string | null;
}

export interface FundingPersistenceData {
  n: number;
  sameSign: number;
  share: number;
  extreme: number;
  median24h: number | null;
}

/** Funding arbitrage at the current book (Stage 7, 2C). Percentages of notional. */
export interface FundingCarry {
  entrySpreadPct: number;
  roundTripFeesPct: number;
  fundingPct: number;
  netPct: number;
  breakevenHours: number | null;
  holdingHours: number;
  notionalUsd: number;
  longFee: number;
  shortFee: number;
  /** "account" when both legs use fee tiers fetched with read-only keys, else "default". */
  feeSource: 'account' | 'default';
}

export interface FundingData extends Record<string, unknown> {
  kind: 'extreme' | 'arbitrage' | 'interval';
  /** interval: the change observed in the live data. */
  interval?: { from: number; to: number; at: number };
  /** arbitrage: entry at the current book, fees and net (absent when a book is missing). */
  carry?: FundingCarry | null;
  /** What makes the arbitrage figures preliminary. */
  preliminary?: string[];
  asset: string;
  /** Every exchange with fresh funding for this asset, highest 24 h first. */
  legs: FundingLegData[];
  /** extreme: the leg concerned. */
  leg?: FundingLegData;
  /** arbitrage: long the lowest, short the highest 24 h funding. */
  long?: FundingLegData;
  short?: FundingLegData;
  difference24h?: number;
  mixedQuotes?: boolean;
}

/** One exchange's view of the asset, prices per asset unit (multiplier applied). */
export interface SpreadLeg {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  quote: string;
  multiplier: number;
  contractSize: number;
  bid: number;
  ask: number;
  /** Raw contract prices (per base unit). */
  rawBid: number;
  rawAsk: number;
  bidSizeAsset: number | null;
  askSizeAsset: number | null;
  mark: number | null;
  index: number | null;
  indexKind: 'index' | 'oracle';
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  funding24h: number | null;
  turnover24h: number | null;
  quoteTs: number;
  // Stage 7, Phase 2C (absent in older signals).
  /** USDT per USDC applied to `bid`/`ask` (Hyperliquid); null = prices as quoted. */
  fx?: number | null;
  /** The exchange's measured feed delay (median, ms), used to correct the quote time. */
  latencyMs?: number | null;
  latencyP95Ms?: number | null;
  /** Delay p95 above the setting, or unknown: the quote may be older than it looks. */
  lowReliability?: boolean;
}

export interface SpreadExecution {
  /** VWAP prices per asset unit for the position; null when the book could not be fetched. */
  buyVwap: number | null;
  sellVwap: number | null;
  buyComplete: boolean;
  sellComplete: boolean;
  /** Slippage vs best price, percent. */
  buySlippagePct: number | null;
  sellSlippagePct: number | null;
  error: string | null;
}

/** Same shape as `ProfitBreakdown` in `@mip/analytics` (which computes it). */
export interface SpreadProfit {
  purchaseCost: number;
  saleProceeds: number;
  grossProfit: number;
  fees: number;
  fundingCost: number;
  netProfit: number;
  /** Net profit as percent of the purchase cost. */
  netPct: number;
}

export interface SpreadData extends Record<string, unknown> {
  asset: string;
  buy: SpreadLeg;
  sell: SpreadLeg;
  legs: SpreadLeg[];
  grossPct: number;
  netPct: number;
  positionUsd: number;
  qty: number;
  breakdown: SpreadProfit;
  buyFeeRate: number;
  sellFeeRate: number;
  holdingHours: number;
  execution: SpreadExecution;
  averagePrice: number;
  /** Each leg's mid vs the average of all mids, percent. */
  deviations: { exchange: ExchangeId; pct: number }[];
  /** Why the result is only an estimate (empty = full calculation). */
  preliminary: string[];
  compatibility: string[];
  risk: RiskAssessment;
  // Stage 7, Phase 2C (absent in older signals).
  /** Time between the two quotes after removing each exchange's measured delay, ms. */
  correctedSkewMs?: number;
  /** Stage 7, 4.4: one leg usually trails the other on this coin (lead-lag statistics); null if not. */
  leadLagNote?: string | null;
  thresholdBasis?: ThresholdBasis | null;
  zThreshold?: number;
  /** This pair's gross gap (before any USDC conversion) against its own history. */
  pairBaseline?: (BaselineScore & { gapPct: number }) | null;
  /** "account" when the fee came from a read-only key / wallet lookup, else "default". */
  feeSources?: { buy: 'account' | 'default'; sell: 'account' | 'default' };
  /** USDC → USDT conversion applied, e.g. "1 USDC = 1.00025 USDT (Bybit spot USDCUSDT)". */
  conversion?: string | null;
}

export interface TwapData extends Record<string, unknown> {
  kind: 'heuristic' | 'confirmed';
  label: string;
  exchange: ExchangeId;
  symbol: string;
  asset: string;
  url: string | null;
  side: 'BUY' | 'SELL';
  status: 'active' | 'completed' | 'cancelled' | 'unknown';
  slices: number;
  firstTs: number;
  lastTs: number;
  executedNotional: number;
  executedQty: number;
  vwap: number;
  priceNow: number | null;
  priceChangePct: number | null;
  /** Heuristic: executed so far (a lower bound). Confirmed: the TWAP order's total size × price. */
  orderNotional: number | null;
  /** Executed share reported by the exchange; only known once the order finished or was stopped. */
  executedPct: number | null;
  /** Active confirmed TWAP: share of its scheduled duration that has elapsed (time-based, not fills). */
  elapsedPct: number | null;
  /**
   * Where executedNotional comes from: the exchange's final figure, its TWAP fill history
   * (`fills`, Stage 7 2D), or slices we observed.
   */
  executedSource: 'exchange' | 'observed' | 'fills';
  confidence: number | null;
  wallet: string | null;
  twap: { minutes: number; randomize: boolean; reduceOnly: boolean; startedAt: number } | null;
  /** Confirmed only: how many TWAP orders this wallet has in its history. */
  walletTwapCount: number | null;
  marketCapUsd: number | null;
  turnover24h: number | null;
  metrics: {
    cvInterval: number | null;
    cvSize: number | null;
    medianIntervalMs: number | null;
    oneSided: number | null;
  };
  note: string | null;
  // Stage 7, Phase 2D (absent in older signals).
  /** Price move since the first execution in the order's direction (BUY: up = positive), percent. */
  impactPct?: number | null;
  /** What is left of a confirmed order; null for heuristic patterns (their total size is unknown). */
  remaining?: {
    qty: number | null;
    notional: number | null;
    minutes: number | null;
    /** `exchange`: order size − executed reported by Hyperliquid; `upper_bound`: − executed seen so far. */
    basis: 'exchange' | 'upper_bound';
  } | null;
}

// --- Stage 7, Phase 3 bots ----------------------------------------------------------------------

/** One exchange's part of a liquidation window. */
export interface LiquidationsExchangeData {
  exchange: ExchangeId;
  longUsd: number;
  shortUsd: number;
  count: number;
  /** `sampled`: the exchange sends at most one liquidation per symbol per second (a lower bound). */
  coverage: 'all' | 'sampled';
  /** Completed minutes of the window the feed was connected throughout (feed minutes). */
  coveredMinutes: number;
  windowMinutes: number;
}

export interface LiquidationsData extends Record<string, unknown> {
  kind: 'cascade' | 'exhausting';
  /** When the cascade began: start of the window that first reached the threshold (Stage 8; absent before). */
  startedAt?: number;
  asset: string;
  /** The liquidated side. */
  side: 'long' | 'short';
  windowMinutes: number;
  /** Reference instrument for the price and outcome tracking (largest liquidations, else most turnover). */
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  longUsd: number;
  shortUsd: number;
  /** The liquidated side's total in the window. */
  sideUsd: number;
  byExchange: LiquidationsExchangeData[];
  /**
   * Coverage notes per exchange listing the coin: no liquidation feed (not included), feed not
   * connected the whole window (total is a lower bound), or stale market data (price / OI context).
   */
  missing: { exchange: ExchangeId; reason: string }[];
  /** z-score of the side's window total (log10(1 + USD)) against the coin's 5-minute totals. */
  score: BaselineScore & { medianUsd: number | null };
  thresholdBasis: ThresholdBasis;
  /** Median price change over the window across the coin's exchanges, percent. */
  priceChangePct: number | null;
  /** Price on the reference instrument at the window's start (stored snapshot), if stored. */
  priceBefore: number | null;
  priceNow: number | null;
  /** Median OI change over the window (each exchange's own base units), percent; exchanges behind it. */
  oiChangePct: number | null;
  oiExchanges: number;
  /** Median funding per 24 h across the coin's exchanges, percent. */
  funding24hPct: number | null;
  /** Taker buys minus sells over the window from the full trade flow, USD; null with a note. */
  cvdUsd: number | null;
  cvdNote: string | null;
  /** Largest one-minute total of the side in the cascade and the recent minutes (exhausting). */
  peakPerMinuteUsd: number | null;
  recentPerMinuteUsd: number[] | null;
  turnover24h: number | null;
}

export interface CarryLegData {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  quote: string;
  rate: number;
  intervalHours: number;
  rate24h: number;
  nextFundingTime: number;
  persistence: { n: number; sameSign: number; share: number } | null;
  /** VWAP for the position on the side taken at entry (ask on the long leg, bid on the short leg). */
  entryPrice: number;
  /** VWAP on the exit side with today's book (bid on the long leg, ask on the short leg). */
  exitPrice: number;
  /** The visible book held the whole position on both sides. */
  bookComplete: boolean;
  turnover24h: number | null;
}

export interface CarryHorizonData {
  /** Settlements of the slower leg. */
  k: number;
  endsAt: number;
  hours: number;
  settlementsLong: number;
  settlementsShort: number;
  ifHeldPct: number;
  expectedPct: number;
  netPct: number;
  netUsd: number;
}

export interface CarryData extends Record<string, unknown> {
  asset: string;
  long: CarryLegData;
  short: CarryLegData;
  positionUsd: number;
  horizons: CarryHorizonData[];
  /** Index into `horizons` of the best expected net. */
  best: number;
  costs: {
    entryPct: number;
    exitPct: number;
    feesPct: number;
    longFee: number;
    shortFee: number;
    feeMode: 'taker' | 'maker';
    feeSource: 'account' | 'default';
  };
  persistenceKnown: boolean;
  /** USDC/USDT conversion applied to a Hyperliquid leg. */
  conversion: string | null;
  preliminary: string[];
}

export type ActivityMetric = 'volume' | 'trades' | 'range' | 'openInterest';

export interface ActivityMetricData {
  /** Window value: base units, trades, range %, |OI change| %. */
  value: number | null;
  /** Same-time-of-day median. */
  normal: number | null;
  timesNormal: number | null;
  z: number | null;
  /** Why the metric could not be judged. */
  note: string | null;
  anomalous: boolean;
}

export interface ActivityExchangeData {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  volumeUsd: number | null;
  metrics: Record<ActivityMetric, ActivityMetricData>;
  anomalous: boolean;
  /** First minute of the window at `firstMoverFactor` × normal per-minute volume. */
  firstAt: number | null;
  cvdUsd: number | null;
  priceChangePct: number | null;
}

export interface ActivityData extends Record<string, unknown> {
  asset: string;
  window: '5m' | '15m';
  /** Reference instrument (the first exchange that moved, else the most anomalous). */
  exchange: ExchangeId;
  symbol: string;
  exchanges: ActivityExchangeData[];
  anomalousCount: number;
  firstMover: { exchange: ExchangeId; at: number } | null;
  /** Taker buys minus sells over the window on the anomalous exchanges, USD. */
  cvdUsd: number | null;
  priceChangePct: number | null;
  turnover24h: number | null;
}

export interface CrowdShareData {
  longShare: number;
  ratio: number;
  ts: number;
  z: number | null;
  zNote: 'warming_up' | 'no_variation' | null;
  /** Median long share of the history. */
  median: number | null;
}

export interface CrowdExchangeData {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  accounts: CrowdShareData | null;
  topAccounts: CrowdShareData | null;
  topPositions: CrowdShareData | null;
  /** Top traders' (positions) long share minus all accounts', with its z-score. */
  divergence: { value: number; z: number | null; zNote: 'warming_up' | 'no_variation' | null } | null;
  funding24hPct: number | null;
  oiChangePct: number | null;
  /** This exchange supports the signal's reading. */
  agrees: boolean;
}

export interface CrowdData extends Record<string, unknown> {
  kind: 'crowded' | 'divergence';
  asset: string;
  /** Crowded side, or the side the top traders lean to (divergence). */
  side: 'long' | 'short';
  exchange: ExchangeId;
  symbol: string;
  exchanges: CrowdExchangeData[];
  oiWindowHours: number;
  turnover24h: number | null;
}

// --- Stage 7, Phase 4 ------------------------------------------------------------------------

/** Another monitored venue of a newly listed coin. */
export interface ListingVenueData {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  /** Mid price per asset unit (multiplier applied); null without a fresh book. */
  mid: number | null;
  funding24hPct: number | null;
  turnover24h: number | null;
}

/** Bot 9: a new perpetual on an exchange, or one that left the tradable list. */
export interface ListingsData extends Record<string, unknown> {
  kind: 'listing' | 'delisting';
  asset: string;
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  /** When the collector first saw it in the exchange's instrument list (re-synced every 15 min). */
  firstSeenAt: number;
  /** The exchange's own listing time, when published. */
  launchTime: number | null;
  delistedAt: number | null;
  /** Streamed as part of the monitored universe, and its tier; null with a reason otherwise. */
  tier: UniverseTier | null;
  notMonitoredReason: string | null;
  /** Live values of the new instrument (per asset unit); null while not fresh. */
  mid: number | null;
  last: number | null;
  spreadPct: number | null;
  funding: { rate: number; intervalHours: number; rate24hPct: number; nextFundingTime: number | null } | null;
  /** Open interest in asset units and USD, and its change since the first snapshot after listing. */
  oi: {
    value: number;
    usd: number | null;
    changeSinceFirstPct: number | null;
    firstAt: number | null;
  } | null;
  turnover24h: number | null;
  /** Other monitored venues of the coin (or, see `match`, of the same ticker). */
  others: ListingVenueData[];
  /**
   * How the other venues were tied to it: `universe` (a universe instrument, price-checked by the
   * collector), `price` (same ticker, mid within `maxPriceMatchPct` of theirs), `unverified` (same
   * ticker, no price to compare yet) or `mismatch` (same ticker, prices too far apart: probably a
   * different coin). Null without other venues.
   */
  match: 'universe' | 'price' | 'unverified' | 'mismatch' | null;
  /** New instrument's mid vs the median mid of the other venues, percent; null without both. */
  premiumPct: number | null;
}

/** One Hyperliquid position of a wallet. */
export interface WhalePositionData {
  side: 'long' | 'short';
  /** Signed size in asset units is `side` × size. */
  size: number;
  notionalUsd: number;
  entryPx: number | null;
  liquidationPx: number | null;
  leverage: number | null;
  leverageType: string | null;
  unrealizedPnlUsd: number | null;
}

/** Bot 10: a large position change of a public Hyperliquid wallet. */
export interface WhalesData extends Record<string, unknown> {
  kind: 'open' | 'increase' | 'reduce' | 'close' | 'near_liquidation';
  /** Public on-chain address (never linked to a person). */
  wallet: string;
  asset: string;
  exchange: 'hyperliquid';
  symbol: string;
  url: string | null;
  /** Side of the position (before it, for a close). */
  side: 'long' | 'short';
  before: WhalePositionData | null;
  now: WhalePositionData | null;
  /** Change of notional between the two polls, USD (positive = larger). */
  changeUsd: number;
  mark: number | null;
  /** Distance from mark to the liquidation price in the losing direction, percent. */
  liquidationDistancePct: number | null;
  accountValueUsd: number | null;
  polledAt: number;
  previousPollAt: number | null;
  discoveredBy: 'trade' | 'twap';
  walletsWatched: number;
}

/** One venue in a lead-lag move. */
export interface LeadLagVenueData {
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  /** Move of the mid over the window, percent. */
  movePct: number | null;
  /** First update showing it moved half the detection threshold (exchange event time, else corrected receive time). */
  firstMoveAt: number | null;
  /** Newest update that still showed it unmoved (before firstMoveAt, or the newest when it has not moved). */
  notMovedAt: number | null;
  /** firstMoveAt − leader's, ms (an upper bound); null when it has not moved yet. */
  delayMs: number | null;
  feedDelayMs: number | null;
  /** Value at the best level on the side one would take (ask when the move is up), USD. */
  depthUsd: number | null;
  lagging: boolean;
}

export interface LeadLagStatsVenue {
  exchange: ExchangeId;
  /** Moves of the coin this venue took part in. */
  moves: number;
  /** Moves it provably moved first in (before every other venue's last unmoved update), followed by others. */
  led: number;
  /** Moves it followed provably later than the first venue. */
  behind: number;
  /** Median of how much later it at least moved, over the `behind` moves, ms. */
  medianDelayMs: number | null;
}

/** Per-coin lead-lag statistics over the last `hours`. */
export interface LeadLagStats {
  asset: string;
  hours: number;
  moves: number;
  /** Moves with a provable first venue that others followed. */
  clear: number;
  /** Moves others followed, but which venue was first is within the feeds' update intervals. */
  unclear: number;
  /** Moves of one venue that no other venue followed. */
  solo: number;
  venues: LeadLagStatsVenue[];
}

/** Bot 11: the first exchange has moved and another has not caught up yet. */
export interface LeadLagData extends Record<string, unknown> {
  asset: string;
  leader: ExchangeId;
  leaderSymbol: string;
  /** The lagging venue (the signal's instrument). */
  exchange: ExchangeId;
  symbol: string;
  url: string | null;
  move: 'up' | 'down';
  leaderMovePct: number;
  laggardMovePct: number | null;
  windowSec: number;
  movedAt: number;
  /** The leader provably moved first (see LeadLagMove.clearLead). */
  clearLead: boolean;
  venues: LeadLagVenueData[];
  stats: LeadLagStats | null;
}
