import type { ExchangeId } from './exchanges.js';

/**
 * Liquidations: what the exchanges report (real events) and what the platform estimates
 * (liquidation levels and heatmap). The two are kept apart everywhere: an estimate is never
 * presented as a reported liquidation.
 */

/** Side of the liquidated position (a long liquidation is a forced sell). */
export type LiquidationSide = 'long' | 'short';

/** One liquidation reported by an exchange's public feed, normalised. */
export interface LiquidationEvent {
  exchange: ExchangeId;
  symbol: string;
  /** Exchange time of the liquidation, Unix ms. */
  ts: number;
  side: LiquidationSide;
  /** Price per instrument base unit, as the exchange reports it (see `LiquidationFeedInfo.price`). */
  price: number;
  /** Size in base units. */
  size: number;
  /** Value in the quote currency (price × size; Bitget reports the value itself). */
  notional: number;
}

/**
 * How an exchange publishes liquidations, if it does. `all` = every liquidation; `sampled` =
 * the exchange sends only the largest per symbol (and side) per second, so totals undercount.
 */
export interface LiquidationFeedInfo {
  exchange: ExchangeId;
  coverage: 'all' | 'sampled' | 'none';
  /** Which price the exchange reports with each liquidation. */
  price: string | null;
  /** Shown in the dashboard: source, limits and evidence tags. */
  note: string;
}

export const LIQUIDATION_WINDOWS = ['1h', '4h', '12h', '24h'] as const;
export type LiquidationWindow = (typeof LIQUIDATION_WINDOWS)[number];
export const LIQUIDATION_WINDOW_MS: Readonly<Record<LiquidationWindow, number>> = {
  '1h': 3_600_000,
  '4h': 4 * 3_600_000,
  '12h': 12 * 3_600_000,
  '24h': 24 * 3_600_000,
};

/** Liquidated value (quote currency) and number of liquidations. */
export interface LiquidationTotals {
  long: number;
  short: number;
  count: number;
}

export interface LiquidationExchangeRow {
  exchange: ExchangeId;
  feed: LiquidationFeedInfo;
  windows: Record<LiquidationWindow, LiquidationTotals>;
  /**
   * Share of the minutes in each window in which the feed was connected throughout (0..1).
   * Null when the exchange has no feed. Totals cover only those minutes.
   */
  coverage: Record<LiquidationWindow, number> | null;
  /** Whether the feed's connections are open right now; null without a feed or health data. */
  connected: boolean | null;
}

export interface LiquidationCoinRow {
  asset: string;
  windows: Record<LiquidationWindow, LiquidationTotals>;
  /** Exchanges that reported liquidations of this coin in the last 24 h. */
  exchanges: ExchangeId[];
}

export interface LiquidationEventDto {
  id: string;
  ts: number;
  exchange: ExchangeId;
  symbol: string;
  asset: string;
  side: LiquidationSide;
  /** Price per asset unit (the instrument price divided by its multiplier). */
  price: number;
  /** Size in asset units. */
  size: number;
  notional: number;
  quote: string;
}

/** GET /api/liquidations (realtime topic `liquidations`). */
export interface LiquidationOverviewResponse {
  serverTime: number;
  totals: Record<LiquidationWindow, LiquidationTotals>;
  exchanges: LiquidationExchangeRow[];
  coins: LiquidationCoinRow[];
  largest24h: LiquidationEventDto | null;
  recent: LiquidationEventDto[];
  /** Time of the oldest stored liquidation; null when none is stored. */
  dataSince: number | null;
  notes: string[];
}

export const LIQUIDATION_HISTORY_RANGES = ['12h', '24h', '7d', '30d'] as const;
export type LiquidationHistoryRange = (typeof LIQUIDATION_HISTORY_RANGES)[number];
export function isLiquidationHistoryRange(v: string): v is LiquidationHistoryRange {
  return (LIQUIDATION_HISTORY_RANGES as readonly string[]).includes(v);
}

export interface LiquidationBucket {
  /** Bucket start, Unix ms. */
  ts: number;
  long: number;
  short: number;
  count: number;
  /**
   * Share of feed-minutes in the bucket that were covered (0..1), over the exchanges with a
   * feed. 0 means nothing was recorded: the totals are unknown, not zero.
   */
  coverage: number;
}

/** GET /api/liquidations/history?range=&asset= */
export interface LiquidationHistoryResponse {
  range: LiquidationHistoryRange;
  bucketMs: number;
  asset: string | null;
  buckets: LiquidationBucket[];
  notes: string[];
}

// ------------------------------------------------------------------ estimated liquidation levels

/**
 * Assumed leverage mixes for the estimate. Every new position is split evenly over the tiers
 * (tiers above an instrument's maximum leverage are dropped). These are assumptions, shown as
 * such on the page; no exchange publishes the leverage of open positions.
 */
export const LEVERAGE_PRESETS = {
  low: [5, 10, 20],
  mixed: [10, 25, 50, 100],
  high: [25, 50, 100],
} as const;
export type LeveragePreset = keyof typeof LEVERAGE_PRESETS;
export const LEVERAGE_PRESET_LABELS: Readonly<Record<LeveragePreset, string>> = {
  low: 'Low leverage (5× 10× 20×)',
  mixed: 'Mixed (10× 25× 50× 100×)',
  high: 'High leverage (25× 50× 100×)',
};
export function isLeveragePreset(v: string): v is LeveragePreset {
  return v in LEVERAGE_PRESETS;
}

/** Maintenance margin rate assumed for every position (real rates depend on the exchange and size). */
export const DEFAULT_MAINTENANCE_MARGIN_RATE = 0.005;

export const LIQUIDATION_MODEL_RANGES = ['12h', '24h', '3d', '7d'] as const;
export type LiquidationModelRange = (typeof LIQUIDATION_MODEL_RANGES)[number];
export function isLiquidationModelRange(v: string): v is LiquidationModelRange {
  return (LIQUIDATION_MODEL_RANGES as readonly string[]).includes(v);
}

/** One exchange's part of the estimate. */
export interface LiquidationLevelsExchange {
  exchange: ExchangeId;
  symbol: string;
  quote: string;
  /** Leverage tiers used for this instrument after applying its maximum leverage. */
  leverages: number[];
  /** Instrument maximum leverage when the exchange publishes it. */
  maxLeverage: number | null;
  /** Per-minute snapshots with price and open interest used. */
  points: number;
  /** Estimated value (quote) still open at each price bucket: positions that would be liquidated there. */
  long: number[];
  short: number[];
}

/** GET /api/liquidations/levels?asset=&range=&preset=&exchanges= */
export interface LiquidationLevelsResponse {
  asset: string;
  range: LiquidationModelRange;
  preset: LeveragePreset;
  maintenanceMarginRate: number;
  generatedAt: number;
  from: number;
  to: number;
  /** Latest reference price (median of the included exchanges' last marks, per asset unit). */
  currentPrice: number | null;
  /** Price grid: bucket i spans [priceMin + i × priceStep, priceMin + (i + 1) × priceStep). */
  priceMin: number;
  priceStep: number;
  buckets: number;
  /**
   * Heatmap: estimated open liquidation value per price bucket at the end of each column.
   * `cells` is base64 of `columns.length × buckets` bytes, column after column, each byte the
   * value scaled to 0..255 of `cellMax` (values above `cellMax` are clipped to 255).
   */
  heatmap: {
    /** Start of each column, Unix ms. */
    columns: number[];
    columnMs: number;
    cells: string;
    cellMax: number;
    /** Whether any snapshot fell into each column; columns without one were not observed. */
    observed: boolean[];
  };
  /** Reference price at the end of each heatmap column (null where nothing was observed). */
  price: (number | null)[];
  exchanges: LiquidationLevelsExchange[];
  /** Exchanges listing the coin that are left out, and why. */
  excluded: { exchange: ExchangeId; reason: string }[];
  notes: string[];
}
