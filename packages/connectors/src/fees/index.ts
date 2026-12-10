import { createHmac } from 'node:crypto';
import type { ExchangeId, FeeTier, Logger, StoredFeeTiers } from '@mip/core';
import type { RestClient } from '../base/rest-client.js';
import type { Credentials } from '../base/connector.js';
import { createPublicRestClient } from '../public-rest.js';

const num = (v: unknown): number | null => {
  const x = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
  return Number.isFinite(x) && x >= 0 && x < 0.01 ? x : null;
};

/**
 * Bybit v5 `GET /v5/account/fee-rate` ([D], read-only key): `result.list[].takerFeeRate` /
 * `makerFeeRate`, fractions as strings.
 */
export function parseBybitFeeRate(body: unknown): { taker: number; maker: number | null } | null {
  const row = (body as { result?: { list?: Record<string, unknown>[] } })?.result?.list?.[0];
  const taker = num(row?.takerFeeRate);
  return taker === null ? null : { taker, maker: num(row?.makerFeeRate) };
}

/**
 * Hyperliquid `POST /info {type: "userFees"}` ([D], public, by wallet address): the user's
 * effective perp rates are `userCrossRate` (taker) and `userAddRate` (maker).
 */
export function parseHyperliquidUserFees(body: unknown): { taker: number; maker: number | null } | null {
  const b = body as Record<string, unknown> | null;
  const taker = num(b?.userCrossRate);
  return taker === null ? null : { taker, maker: num(b?.userAddRate) };
}

/** Bybit v5 signature: hex HMAC-SHA256 of timestamp + apiKey + recvWindow + queryString ([D]). */
export function bybitSignature(
  secret: string,
  timestamp: string,
  apiKey: string,
  recvWindow: string,
  query: string,
): string {
  return createHmac('sha256', secret)
    .update(timestamp + apiKey + recvWindow + query)
    .digest('hex');
}

/** Exchanges whose fee lookup is not implemented, with the reason shown to the user. */
const NOT_IMPLEMENTED: Partial<Record<ExchangeId, string>> = {
  binance: 'fee lookup not implemented: the commissionRate response fields are not verified in the docs',
  mexc: 'fee lookup not implemented: the signature encoding is not stated in the docs',
  bitget: 'fee lookup not implemented: endpoint not verified in the docs',
  bingx: 'fee lookup not implemented: endpoint not verified in the docs',
  gate: 'fee lookup not implemented: endpoint not verified in the docs',
};

export interface FeeTierOptions {
  credentials: Partial<Record<ExchangeId, Credentials>>;
  /** Hyperliquid wallet address for userFees (public request, no key). */
  hyperliquidWallet?: string | undefined;
  logger: Logger;
}

/**
 * Stage 7, 2C: the account's own taker/maker fees, so Spread and Funding net figures can use them.
 * Analytics only: these are read-only account endpoints, never trading ones.
 */
export class FeeTierFetcher {
  readonly #bybit: RestClient;
  readonly #hyperliquid: RestClient;
  readonly #opts: FeeTierOptions;

  constructor(opts: FeeTierOptions) {
    this.#opts = opts;
    this.#bybit = createPublicRestClient('bybit', opts.logger);
    this.#hyperliquid = createPublicRestClient('hyperliquid', opts.logger);
  }

  async fetchAll(exchanges: readonly ExchangeId[], now = Date.now()): Promise<StoredFeeTiers> {
    const tiers: StoredFeeTiers['tiers'] = {};
    const missing: StoredFeeTiers['missing'] = {};
    for (const ex of exchanges) {
      try {
        const t = await this.#fetch(ex, now);
        if (typeof t === 'string') missing[ex] = t;
        else tiers[ex] = t;
      } catch (err) {
        missing[ex] = `request failed: ${(err as Error).message}`;
      }
    }
    return { tiers, missing, ts: now };
  }

  async #fetch(ex: ExchangeId, now: number): Promise<FeeTier | string> {
    if (ex === 'hyperliquid') {
      const user = this.#opts.hyperliquidWallet;
      if (!user) return 'no wallet address configured (HYPERLIQUID_WALLET_ADDRESS)';
      const body = await this.#hyperliquid.request({
        method: 'POST',
        path: '/info',
        body: { type: 'userFees', user },
        weight: 20,
        priority: 'low',
      });
      const r = parseHyperliquidUserFees(body);
      if (!r) return 'userFees response without rates';
      return { exchange: ex, ...r, source: 'Hyperliquid userFees (wallet address)', fetchedAt: now };
    }
    if (ex === 'bybit') {
      const c = this.#opts.credentials.bybit;
      if (!c) return 'no read-only key configured';
      // The account tier; BTCUSDT stands for every linear contract.
      const query = new URLSearchParams({ category: 'linear', symbol: 'BTCUSDT' }).toString();
      const ts = String(now);
      const recv = '5000';
      const body = await this.#bybit.get(`/v5/account/fee-rate?${query}`, undefined, {
        headers: {
          'X-BAPI-API-KEY': c.apiKey,
          'X-BAPI-TIMESTAMP': ts,
          'X-BAPI-RECV-WINDOW': recv,
          'X-BAPI-SIGN': bybitSignature(c.apiSecret, ts, c.apiKey, recv, query),
        },
        retry: false,
        priority: 'low',
      });
      const r = parseBybitFeeRate(body);
      if (!r) return 'fee-rate response without rates';
      return { exchange: ex, ...r, source: 'Bybit /v5/account/fee-rate (read-only key)', fetchedAt: now };
    }
    return this.#opts.credentials[ex]
      ? (NOT_IMPLEMENTED[ex] ?? 'not implemented')
      : 'no read-only key configured';
  }
}
