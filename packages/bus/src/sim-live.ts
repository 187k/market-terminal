import type { StoredSimLive } from '@mip/core';
import { KEYS } from './keys.js';
import type { Redis } from './redis.js';

/**
 * Kept for a day after the simulator stops: readers judge by the times inside, and a last known value
 * shown with its age is better than none.
 */
const TTL_MS = 24 * 3_600_000;

export async function writeSimLive(redis: Redis, value: StoredSimLive): Promise<void> {
  await redis.set(KEYS.simLive, JSON.stringify(value), 'PX', TTL_MS);
}

export async function readSimLive(redis: Redis): Promise<StoredSimLive | null> {
  const raw = await redis.get(KEYS.simLive);
  return raw ? (JSON.parse(raw) as StoredSimLive) : null;
}
