import { writeFeeTiers, writeQuoteRate, type Redis } from '@mip/bus';
import type { ExchangeId, Logger, QuoteRate, StoredFeeTiers } from '@mip/core';

/** One public request a minute: the rate moves by basis points, and readers allow 5 minutes. */
export const QUOTE_RATE_POLL_MS = 60_000;

export interface QuoteRateSource {
  fetch(now?: number): Promise<QuoteRate>;
}

/**
 * Stage 7, Phase 2B: polls the USDC/USDT rate and publishes it to Redis, where the engine reads
 * it to convert Hyperliquid's USDC prices. A failed poll leaves the key to expire; it is logged
 * once per outage, not per attempt.
 */
export class QuoteRatePoller {
  readonly #log: Logger;
  #timer: NodeJS.Timeout | null = null;
  #failing = false;

  constructor(
    private readonly source: QuoteRateSource,
    private readonly redis: Redis,
    logger: Logger,
  ) {
    this.#log = logger.child({ component: 'quote-rate' });
  }

  start(): void {
    void this.poll();
    this.#timer = setInterval(() => void this.poll(), QUOTE_RATE_POLL_MS);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  async poll(): Promise<QuoteRate | null> {
    try {
      const rate = await this.source.fetch(Date.now());
      await writeQuoteRate(this.redis, rate);
      if (this.#failing) this.#log.info({ rate: rate.rate }, 'USDC/USDT rate available again');
      this.#failing = false;
      return rate;
    } catch (err) {
      if (!this.#failing) this.#log.warn({ err: (err as Error).message }, 'USDC/USDT rate unavailable');
      this.#failing = true;
      return null;
    }
  }
}

/** Fee tiers change with monthly volume; every 6 hours is plenty (a handful of requests). */
export const FEE_TIER_POLL_MS = 6 * 3_600_000;

export interface FeeTierSource {
  fetchAll(exchanges: readonly ExchangeId[], now?: number): Promise<StoredFeeTiers>;
}

/**
 * Stage 7, Phase 2C: fetches the account fee tiers (read-only keys, Hyperliquid wallet address)
 * and publishes them to Redis for the engine's Spread and Funding net figures.
 */
export class FeeTierPoller {
  readonly #log: Logger;
  #timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly source: FeeTierSource,
    private readonly redis: Redis,
    private readonly exchanges: readonly ExchangeId[],
    logger: Logger,
  ) {
    this.#log = logger.child({ component: 'fee-tiers' });
  }

  start(): void {
    void this.poll();
    this.#timer = setInterval(() => void this.poll(), FEE_TIER_POLL_MS);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  async poll(): Promise<StoredFeeTiers | null> {
    try {
      const tiers = await this.source.fetchAll(this.exchanges, Date.now());
      await writeFeeTiers(this.redis, tiers);
      // Rates and reasons only; never the keys.
      this.#log.info(
        {
          fetched: Object.fromEntries(Object.entries(tiers.tiers).map(([ex, t]) => [ex, t?.taker])),
          missing: tiers.missing,
        },
        'account fee tiers',
      );
      return tiers;
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'fee tiers unavailable');
      return null;
    }
  }
}
