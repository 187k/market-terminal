import type { ExchangeId, Logger, RestScope } from '@mip/core';
import { sharedRateLimiter, type WindowLimit } from './base/rate-limiter.js';
import { RestClient, type BusinessError, type UsedWeightHeader } from './base/rest-client.js';

interface PublicRestConfig {
  baseUrl: string;
  /** IP limit of the public market-data endpoints; the limiter keeps 20 % headroom. */
  limit: WindowLimit;
  headers?: Record<string, string>;
  /** The exchange reports the IP's usage across all our processes (see UsedWeightHeader). */
  usedWeight?: UsedWeightHeader;
}

/**
 * Public market-data REST hosts used for on-demand requests (order books, candles). The limiter
 * names are the connectors' (`<exchange>/rest`), so every request a process sends to one
 * exchange counts against one budget and honours one pause (ban or rate limit). Spot of Bybit and OKX is
 * served by the same hosts and limits; Binance spot has its own (`restScope`).
 */
export const PUBLIC_REST: Readonly<Record<RestScope, PublicRestConfig>> = {
  bybit: { baseUrl: 'https://api.bybit.com', limit: { limit: 600, windowMs: 5_000 } },
  binance: {
    baseUrl: 'https://fapi.binance.com',
    limit: { limit: 2_400, windowMs: 60_000 },
    usedWeight: { header: 'x-mbx-used-weight-1m', limit: 2_400, windowMs: 60_000 },
  },
  'binance-spot': {
    baseUrl: 'https://api.binance.com',
    // REQUEST_WEIGHT of exchangeInfo, 2027-01-01.
    limit: { limit: 6_000, windowMs: 60_000 },
    usedWeight: { header: 'x-mbx-used-weight-1m', limit: 6_000, windowMs: 60_000 },
  },
  mexc: { baseUrl: 'https://api.mexc.com', limit: { limit: 10, windowMs: 2_000 } },
  hyperliquid: { baseUrl: 'https://api.hyperliquid.xyz', limit: { limit: 1_200, windowMs: 60_000 } },
  bitget: { baseUrl: 'https://api.bitget.com', limit: { limit: 20, windowMs: 1_000 } },
  bingx: { baseUrl: 'https://open-api.bingx.com', limit: { limit: 500, windowMs: 10_000 } },
  gate: {
    baseUrl: 'https://api.gateio.ws',
    limit: { limit: 200, windowMs: 10_000 },
    // Fractional contract sizes instead of rounded integers.
    headers: { 'X-Gate-Size-Decimal': '1' },
  },
  // 20 requests / 2 s per endpoint (books, candles, instruments); funding history 10 / 2 s.
  okx: { baseUrl: 'https://www.okx.com', limit: { limit: 10, windowMs: 2_000 } },
};

export interface PublicRestOptions {
  /**
   * Fraction of the exchange's IP limit this process may use (default 1). Limits count per IP while
   * every process has its own limiter, so a process that must stay out of the way takes a small share.
   */
  share?: number | ((exchange: ExchangeId) => number);
  /** Replaces the global fetch (the simulator checks every address against its allow-list). */
  fetch?: typeof fetch;
  /** Recognises an error inside an HTTP 200 body. */
  checkBody?: (body: unknown) => BusinessError | null;
}

/** The exchange a REST budget belongs to. */
export const exchangeOfScope = (scope: RestScope): ExchangeId =>
  scope === 'binance-spot' ? 'binance' : scope;

/** A REST client for one exchange's public endpoints: short timeout, one retry. */
export function createPublicRestClient(
  scope: RestScope,
  logger: Logger,
  baseUrl?: string,
  options: PublicRestOptions = {},
): RestClient {
  const cfg = PUBLIC_REST[scope];
  const exchange = exchangeOfScope(scope);
  const share = typeof options.share === 'function' ? options.share(exchange) : (options.share ?? 1);
  const limit = { ...cfg.limit, limit: cfg.limit.limit * share };
  return new RestClient({
    exchange,
    baseUrl: baseUrl ?? cfg.baseUrl,
    limiter: sharedRateLimiter({ name: `${scope}/rest`, windows: [limit] }),
    logger,
    ...(cfg.headers ? { headers: cfg.headers } : {}),
    ...(options.checkBody ? { checkBody: options.checkBody } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(cfg.usedWeight ? { usedWeight: cfg.usedWeight } : {}),
    timeoutMs: 5_000,
    maxRetries: 1,
    // Bybit answers an IP ban with 403 (10 minutes).
    statusPolicy: exchange === 'bybit' ? { 403: { kind: 'banned', pauseMs: 10 * 60_000 } } : {},
  });
}
