import type { ExchangeId, StoredFeeTiers } from '@mip/core';

/** A taker fee with where it came from. */
export interface TakerFee {
  rate: number;
  source: 'account' | 'default';
}

/** Taker fees for scanners: account tiers fetched with read-only keys (Stage 7, 2C), else the default. */
export interface FeeLookup {
  taker(exchange: ExchangeId, fallback: number): TakerFee;
}

/** Fee tiers older than this are not used (the collector refreshes them every 6 hours). */
export const FEE_TIER_MAX_AGE_MS = 26 * 3_600_000;

export function feeLookup(tiers: () => StoredFeeTiers | null, now: () => number = Date.now): FeeLookup {
  return {
    taker(exchange, fallback) {
      const t = tiers()?.tiers[exchange];
      if (t && now() - t.fetchedAt <= FEE_TIER_MAX_AGE_MS && t.taker >= 0 && t.taker < 0.01)
        return { rate: t.taker, source: 'account' };
      return { rate: fallback, source: 'default' };
    },
  };
}

export const DEFAULT_FEES_ONLY: FeeLookup = {
  taker: (_e, fallback) => ({ rate: fallback, source: 'default' }),
};
