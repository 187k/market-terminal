import type { Logger, QuoteRate } from '@mip/core';
import type { RestClient } from '../base/rest-client.js';
import { createPublicRestClient } from '../public-rest.js';

const SOURCE = 'Bybit spot USDCUSDT';

/**
 * Parses Bybit's v5 spot ticker (`/v5/market/tickers?category=spot&symbol=USDCUSDT`, [D]) into
 * USDT per USDC: the mid of the best bid and ask, or the last trade when the book side is missing.
 */
export function parseUsdcUsdtTicker(body: unknown, ts: number): QuoteRate | null {
  const row = (body as { result?: { list?: Record<string, unknown>[] } })?.result?.list?.[0];
  if (!row || row.symbol !== 'USDCUSDT') return null;
  const n = (v: unknown) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : null;
  };
  const bid = n(row.bid1Price);
  const ask = n(row.ask1Price);
  const last = n(row.lastPrice);
  const rate = bid !== null && ask !== null && ask >= bid ? (bid + ask) / 2 : last;
  // USDC trades within a fraction of a percent of USDT; anything far off is a bad payload.
  if (rate === null || rate < 0.9 || rate > 1.1) return null;
  return { rate, bid, ask, ts, source: SOURCE };
}

/** Fetches the USDC/USDT rate through Bybit's shared public REST limiter (one weight-1 request). */
export class QuoteRateFetcher {
  readonly #rest: RestClient;

  constructor(logger: Logger, baseUrl?: string) {
    this.#rest = createPublicRestClient('bybit', logger, baseUrl);
  }

  async fetch(now = Date.now()): Promise<QuoteRate> {
    const body = await this.#rest.get<unknown>(
      '/v5/market/tickers',
      { category: 'spot', symbol: 'USDCUSDT' },
      { priority: 'low' },
    );
    const rate = parseUsdcUsdtTicker(body, now);
    if (!rate) throw new Error('USDCUSDT ticker missing or implausible');
    return rate;
  }
}
