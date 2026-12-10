import type { QuoteRate, StoredFeeTiers } from '@mip/core';
import { KEYS } from './keys.js';
import type { Redis } from './redis.js';

/** Expires on its own when the collector stops, so readers never use a frozen rate. */
const QUOTE_RATE_TTL_MS = 10 * 60_000;
/** Fee tiers change rarely; kept a day after the collector's last write. */
const FEE_TTL_MS = 24 * 3_600_000;

export async function writeQuoteRate(redis: Redis, value: QuoteRate): Promise<void> {
  await redis.set(KEYS.quoteRate, JSON.stringify(value), 'PX', QUOTE_RATE_TTL_MS);
}

export async function readQuoteRate(redis: Redis): Promise<QuoteRate | null> {
  const raw = await redis.get(KEYS.quoteRate);
  return raw ? (JSON.parse(raw) as QuoteRate) : null;
}

export async function writeFeeTiers(redis: Redis, value: StoredFeeTiers): Promise<void> {
  await redis.set(KEYS.feeTiers, JSON.stringify(value), 'PX', FEE_TTL_MS);
}

export async function readFeeTiers(redis: Redis): Promise<StoredFeeTiers | null> {
  const raw = await redis.get(KEYS.feeTiers);
  return raw ? (JSON.parse(raw) as StoredFeeTiers) : null;
}
