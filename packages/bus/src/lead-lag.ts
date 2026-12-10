import type { StoredLeadLagMoves } from '@mip/core';
import { KEYS } from './keys.js';
import type { Redis } from './redis.js';

/** Expires quickly when the collector stops, so a reader never acts on a frozen move. */
const LEAD_LAG_TTL_MS = 5_000;

export async function writeLeadLagMoves(redis: Redis, value: StoredLeadLagMoves): Promise<void> {
  await redis.set(KEYS.leadLagMoves, JSON.stringify(value), 'PX', LEAD_LAG_TTL_MS);
}

export async function readLeadLagMoves(redis: Redis): Promise<StoredLeadLagMoves | null> {
  const raw = await redis.get(KEYS.leadLagMoves);
  return raw ? (JSON.parse(raw) as StoredLeadLagMoves) : null;
}
