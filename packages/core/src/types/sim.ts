import type { ExchangeId } from './exchanges.js';

/**
 * Stage 8: demo trading of strategies on virtual accounts. Everything here describes simulated
 * positions; nothing is ever sent to an exchange.
 */

/** Entry delays every variant is traded with, seconds. Execution scenarios, not options to pick from. */
export const SIM_DELAYS_SEC = [0, 30, 300] as const;
export type SimDelaySec = (typeof SIM_DELAYS_SEC)[number];
/** The delay shown first and used for the main figures. */
export const SIM_MAIN_DELAY_SEC: SimDelaySec = 30;

/** Account rules of the specification (docs/stage-8-prompt.md §4 and §5). Fixed, not settings. */
export const SIM_RULES = {
  startBalanceUsd: 10_000,
  notionalUsd: 1_000,
  /** Leverage sets margin and liquidation price only; it never raises the notional. */
  leverageSingle: 3,
  leveragePair: 2,
  maxOpenTrades: 5,
  /** Entry is cancelled when the fill is this far from the mid price, percent. */
  maxEntrySlippagePct: 0.3,
  /** An entry this late (after its planned time) was missed, ms. */
  missedAfterMs: 60_000,
  /** An order book must arrive within this time, ms. */
  bookTimeoutMs: 5_000,
  /** An exit without any usable price for this long makes the trade `failed`, ms. */
  exitGiveUpMs: 15 * 60_000,
  /** Longer without a check against fresh prices = a gap that is replayed from candles, ms. */
  gapMs: 60_000,
  /** Candles for a gap must be stored within this time after data is fresh again, ms. */
  gapCandlesTimeoutMs: 60 * 60_000,
} as const;

export type SimSkipReason =
  /** Five trades open, or one on this coin, or no free margin. */
  | 'limit'
  /** No fresh price, or no USDC rate for a USDC leg. */
  | 'stale'
  /** No order book, and the best level does not cover the size. */
  | 'no_book'
  /** The visible book is too thin or the fill is too far from the mid price. */
  | 'too_thin'
  /** The simulator was not running (or the PC slept) at the planned time. */
  | 'missed'
  /** A strategy or execution rule: the signal ended, the price passed the stop or target, … */
  | 'rule';

export type SimSide = 1 | -1;
export type SimFeeSource = 'account' | 'owner' | 'default';
export type SimFillSource = 'book' | 'top_of_book' | 'candle' | 'liquidation';
export type SimExitReason = 'stop' | 'target' | 'time' | 'liquidation' | 'strategy';
export type SimTriggerKind = 'fired' | 'updated' | 'ended';

/** One leg a strategy wants. */
export interface SimLegPlan {
  exchange: ExchangeId;
  symbol: string;
  side: SimSide;
  /** Opening notional, USDT ($1,000; the BTC hedge leg uses $1,000 × beta). */
  notionalUsd: number;
}

/** A price level: a distance from the entry fill, or a fixed price. */
export type SimLevel =
  | { kind: 'pct'; pct: number }
  /** Per asset unit in the first leg's quote currency. */
  | { kind: 'price'; price: number };

/** The same trade on one of several exchanges: levels and the hedge depend on where it is made. */
export interface SimPlanOption {
  legs: SimLegPlan[];
  stop: SimLevel | null;
  target: SimLevel | null;
  refPrice: number | null;
}

/** What a strategy hands to the broker. It says nothing about how the order is executed. */
export interface SimPlan {
  legs: SimLegPlan[];
  /** Belong to the first leg; checked on its last price once a second. */
  stop: SimLevel | null;
  target: SimLevel | null;
  /** Fixed closing time (Unix ms), or a holding time counted from the fill. */
  exitAt: number | null;
  holdMs: number | null;
  /** Last price of the first leg at the decision, per asset unit: "has the price passed the stop?". */
  refPrice: number | null;
  /** Finding whose end cancels an entry that is still waiting. */
  cancelOnEnd: { scanner: string; findingKey: string } | null;
  reason: string;
  /**
   * Exchanges to choose from (execution layer C4). The broker takes the one where entering is cheapest;
   * `legs`, `stop`, `target` and `refPrice` above are then those of the first option.
   */
  options?: SimPlanOption[];
  /** Kept with the trade for the variant's own exit rule and the breakdowns. */
  state?: Record<string, unknown>;
}

/** Notes that qualify a result. */
export type SimFlag =
  | 'feesAssumed'
  | 'top_of_book'
  | 'gap'
  | 'fxAssumed'
  | 'markAssumed'
  | 'fundingMissing'
  | 'lotUnknown'
  | 'late_exit';

// --- Demo page (phase 3) --------------------------------------------------------------------------

export type SimStage = 'exploration' | 'confirmation';
export type SimVerdict = 'insufficient_data' | 'failed' | 'passed';
export type SimCheckId =
  'stage' | 'sample' | 'mean' | 'control' | 'late' | 'thirds' | 'delay' | 'drawdown' | 'failed' | 'fees';

/** Mean per trade, USD, with a 90 % interval over clusters. */
export interface SimMeanDto {
  mean: number;
  low: number | null;
  high: number | null;
  pValue: number | null;
}

/** Closed trades of one account since the stage began. USD. */
export interface SimSummaryDto {
  trades: number;
  clusters: number;
  net: number;
  mean: SimMeanDto | null;
  median: number | null;
  winRate: number | null;
  profitFactor: number | null;
  drawdownPct: number;
  /** price − fees − slippage + funding = net. */
  price: number;
  fees: number;
  slippage: number;
  funding: number;
  medianMfePct: number | null;
  medianMaePct: number | null;
}

export interface SimDelayDto {
  delaySec: number;
  accountId: number;
  balance: number;
  open: number;
  /** Trades without a result: always shown next to it. */
  failed: number;
  /** Closed trades whose funding is not fully booked yet. */
  provisional: number;
  /** Closed trades on assumed (default) fees. */
  assumedFees: number;
  skipped: Partial<Record<SimSkipReason, number>>;
  summary: SimSummaryDto;
}

/** Main delay against its controls, USD per trade on $1,000. Null until a calendar week has closed. */
export interface SimControlDto {
  kind: 'random' | 'carry';
  /** Trades that have the comparison, and closed trades without one yet. */
  compared: number;
  waiting: number;
  replayMean: number | null;
  controlMean: number | null;
  difference: SimMeanDto | null;
  lateMean: number | null;
  flippedMean: number | null;
}

export interface SimVariantDto {
  id: string;
  version: number;
  name: string;
  hypothesis: string;
  description: string[];
  /** Bot whose findings it trades; null = its own schedule. */
  scanner: string | null;
  hedged: boolean;
  wave: number;
  stage: SimStage;
  stageSince: number;
  enabled: boolean;
  params: Record<string, unknown>;
  verdict: SimVerdict;
  checks: { id: SimCheckId; ok: boolean | null }[];
  delays: SimDelayDto[];
  control: SimControlDto;
}

export interface SimOverviewDto {
  ts: number;
  startBalance: number;
  notional: number;
  variants: SimVariantDto[];
  /** Share of time since the first variant in which the simulator ran, and with fresh data. */
  coverage: { since: number | null; runningPct: number | null; freshPct: number | null };
  /** Buy and hold over the same period, percent: BTC, and equal parts of the tier-1 coins. */
  holding: { since: number; btcPct: number | null; basketPct: number | null; coins: number } | null;
}

export interface SimBreakdownRow {
  group: string;
  trades: number;
  clusters: number;
  net: number;
  mean: number | null;
  winRate: number | null;
}

export interface SimVariantDetailDto {
  variant: SimVariantDto;
  delaySec: number;
  /** Closed result over time; `control` adds up the mean random entry of the same trades. */
  curve: { at: number; net: number; control: number | null }[];
  breakdowns: { id: string; label: string; rows: SimBreakdownRow[] }[];
  /** Most frequent reasons for not entering. */
  declined: { reason: SimSkipReason; detail: string; count: number }[];
}

export interface SimTradeDto {
  id: string;
  variantId: string;
  version: number;
  delaySec: number;
  asset: string;
  status: 'open' | 'closed' | 'failed';
  legs: { exchange: ExchangeId; symbol: string; side: SimSide }[];
  openedAt: number;
  closedAt: number | null;
  exitReason: string | null;
  notional: number;
  net: number | null;
  provisional: boolean;
  flags: string[];
}

export interface SimFillDto {
  kind: 'open' | 'close';
  at: number;
  price: number;
  qty: number;
  notional: number;
  feeRate: number;
  feeSource: SimFeeSource;
  fee: number;
  slippagePct: number | null;
  slippage: number;
  source: SimFillSource;
}

export interface SimTradeDetailDto extends SimTradeDto {
  reason: string;
  decidedAt: number;
  plannedAt: number;
  expiresAt: number | null;
  stop: number | null;
  target: number | null;
  exitDetail: string | null;
  gross: number | null;
  fees: number;
  slippage: number;
  funding: number;
  mfePct: number;
  maePct: number;
  btc24hPct: number | null;
  signal: Record<string, unknown> | null;
  legDetails: {
    exchange: ExchangeId;
    symbol: string;
    asset: string;
    quote: string;
    side: SimSide;
    leverage: number;
    margin: number;
    liquidation: number;
    fills: SimFillDto[];
    funding: {
      at: number;
      status: 'pending' | 'done' | 'missing';
      rate: number | null;
      amount: number | null;
    }[];
    /** Exchanges compared for the entry (C4). */
    venues: { exchange: ExchangeId; costPct: number | null; note: string | null }[];
  }[];
  controls: { kind: string; count: number; meanNetPct: number }[];
  controlsNote: string | null;
}

export interface SimTradesResponse {
  trades: SimTradeDto[];
  /** Pass as `before` for the next page; null at the end. */
  next: string | null;
}
