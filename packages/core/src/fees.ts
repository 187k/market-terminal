import { DEFAULT_TAKER_FEES } from './scanner-settings.js';
import type { ExchangeId } from './types/exchanges.js';
import type { StoredFeeTiers } from './types/rates.js';
import { DEFAULT_SPOT_TAKER_FEES, isSpotExchange } from './types/spot.js';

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

/**
 * Taker fee of a virtual trade (Stage 8): the fetched account tier, else the rate the owner read from
 * the exchange's fee page (SIM_TAKER_FEES), else the published default, which marks the trade as
 * `feesAssumed`.
 */
export function simTakerFee(
  exchange: ExchangeId,
  tiers: StoredFeeTiers | null,
  owner: Partial<Record<ExchangeId, number>>,
  now: number,
): { rate: number; source: 'account' | 'owner' | 'default' } {
  const t = feeLookup(
    () => tiers,
    () => now,
  ).taker(exchange, DEFAULT_TAKER_FEES[exchange]);
  if (t.source === 'account') return t;
  const own = owner[exchange];
  return own === undefined ? t : { rate: own, source: 'owner' };
}

/**
 * Spot taker fee of a virtual trade (Stage 8, phase 5): the owner's own rate (SIM_SPOT_TAKER_FEES), else
 * the published base rate. Spot rates have nothing to do with the perpetuals' tiers, so those are not used.
 */
export function simSpotTakerFee(
  exchange: ExchangeId,
  owner: Partial<Record<ExchangeId, number>>,
): { rate: number; source: 'owner' | 'default' } {
  const own = owner[exchange];
  if (own !== undefined) return { rate: own, source: 'owner' };
  if (!isSpotExchange(exchange)) throw new Error(`no spot market is supported on ${exchange}`);
  return { rate: DEFAULT_SPOT_TAKER_FEES[exchange], source: 'default' };
}
