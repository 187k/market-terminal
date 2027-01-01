import {
  MARKET_FIELDS,
  SPOT_FIELDS,
  unavailable,
  type ExchangeCapabilities,
  type FieldCapability,
  type InstrumentInfo,
  type SpotExchangeId,
} from '@mip/core';
import { num, splitBase } from './symbols.js';

/** Pairs rarely appear, and Binance's spot list is 2.6 MB: every six hours is enough. */
export const SPOT_REFRESH_MS = 6 * 3_600_000;

/** Capabilities of a spot feed: the six fields a spot pair has, everything else does not exist there. */
export function spotCapabilities(field: FieldCapability): ExchangeCapabilities {
  const has = new Set<string>(SPOT_FIELDS);
  return Object.fromEntries(
    MARKET_FIELDS.map((f) => [
      f,
      has.has(f) ? field : { source: 'none', reason: 'not_provided', note: 'a spot pair has none' },
    ]),
  ) as ExchangeCapabilities;
}

/** A spot pair in the common form. Sizes are base units on all three exchanges. */
export function spotInstrument(x: {
  exchange: SpotExchangeId;
  symbol: string;
  base: string;
  quote: string;
  tickSize: unknown;
  qtyStep: unknown;
  minQty: unknown;
  minNotional: unknown;
  launchTime?: unknown;
  url: string;
}): InstrumentInfo {
  return {
    exchange: x.exchange,
    symbol: x.symbol,
    base: x.base,
    ...splitBase(x.base),
    quote: x.quote,
    contractSize: 1,
    tickSize: num(x.tickSize) ?? null,
    qtyStep: num(x.qtyStep) ?? null,
    minQty: num(x.minQty) ?? null,
    minNotional: num(x.minNotional) ?? null,
    maxLeverage: unavailable('not_provided', 'spot is bought without leverage'),
    indexKind: 'index',
    launchTime: num(x.launchTime) ?? null,
    url: x.url,
  };
}

/**
 * A side of the book as sent. An empty side becomes 0, which validation rejects, so the last price of
 * that side does not live on as if it were still offered.
 */
export const sideOrNone = (v: unknown): number => num(v) ?? 0;
