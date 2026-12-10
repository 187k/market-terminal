import type { ExchangeId } from './exchanges.js';

/**
 * USDC price in USDT (Stage 7, Phase 2B): converts Hyperliquid's USDC-quoted prices before they are
 * compared with USDT-quoted contracts. From a public spot ticker; no spot trading is involved.
 */
export interface QuoteRate {
  /** USDT per 1 USDC: mid of the best bid and ask (last trade when the book is empty). */
  rate: number;
  bid: number | null;
  ask: number | null;
  /** When the collector received it. */
  ts: number;
  /** e.g. "Bybit spot USDCUSDT". */
  source: string;
}

/** A quote rate older than this is not used (the collector polls every minute). */
export const QUOTE_RATE_MAX_AGE_MS = 5 * 60_000;

/** One exchange's account fee rates (Stage 7, Phase 2C), fractions (0.00055 = 0.055 %). */
export interface FeeTier {
  exchange: ExchangeId;
  taker: number;
  maker: number | null;
  /** Where the figure came from, e.g. "Bybit /v5/account/fee-rate (read-only key)". */
  source: string;
  fetchedAt: number;
}

/** Fee lookup state per exchange, published by the collector. */
export interface StoredFeeTiers {
  tiers: Partial<Record<ExchangeId, FeeTier>>;
  /** Why an exchange has no fetched tier (no key configured, request failed, not implemented). */
  missing: Partial<Record<ExchangeId, string>>;
  ts: number;
}
