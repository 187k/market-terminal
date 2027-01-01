import {
  SPOT_EXCHANGE_IDS,
  unavailable,
  type Field,
  type SpotExchangeId,
  type SpotField,
  type SpotInstrument,
  type SpotRow,
  type SpotSnapshot,
  type StoredSpotInstruments,
} from '@mip/core';
import { KEYS } from './keys.js';
import { SNAPSHOT_MAX_AGE_MS } from './market.js';
import type { Redis } from './redis.js';

/** Snapshots expire when the collector stops publishing; readers also check `ts`. */
const TTL_MS = 60_000;
/** Written again well within this time, so a restarted Redis is filled quickly. */
const INSTRUMENTS_TTL_MS = 10 * 60_000;

export async function writeSpotSnapshots(redis: Redis, snapshots: readonly SpotSnapshot[]): Promise<void> {
  if (snapshots.length === 0) return;
  const pipe = redis.multi();
  for (const s of snapshots) pipe.set(KEYS.spotMarket(s.exchange), JSON.stringify(s), 'PX', TTL_MS);
  await pipe.exec();
}

export async function writeSpotInstruments(redis: Redis, value: StoredSpotInstruments): Promise<void> {
  await redis.set(KEYS.spotInstruments, JSON.stringify(value), 'PX', INSTRUMENTS_TTL_MS);
}

export async function readSpotInstruments(redis: Redis): Promise<StoredSpotInstruments | null> {
  const raw = await redis.get(KEYS.spotInstruments);
  return raw ? (JSON.parse(raw) as StoredSpotInstruments) : null;
}

/** A spot pair with its live values; old values are already marked stale. */
export interface SpotViewRow {
  instrument: SpotInstrument;
  fields: SpotRow['fields'];
}

export interface SpotView {
  ts: number;
  rows: SpotViewRow[];
  /** Exchanges without a current snapshot. */
  staleExchanges: SpotExchangeId[];
}

/** Joins values and pairs, with the same reader-side freshness rule as the perpetuals. */
export function buildSpotView(
  snapshots: readonly SpotSnapshot[],
  stored: StoredSpotInstruments | null,
  now: number,
): SpotView {
  const rows: SpotViewRow[] = [];
  const staleExchanges: SpotExchangeId[] = [];
  const old = unavailable('stale', 'collector stopped publishing');
  for (const exchange of SPOT_EXCHANGE_IDS) {
    const s = snapshots.find((x) => x.exchange === exchange);
    const stale = !s || now - s.ts > SNAPSHOT_MAX_AGE_MS;
    if (stale) staleExchanges.push(exchange);
    const pairs = new Map((stored?.instruments[exchange] ?? []).map((i) => [i.symbol, i]));
    for (const r of s?.rows ?? []) {
      const instrument = pairs.get(r.symbol);
      if (!instrument) continue;
      const fields = stale
        ? (Object.fromEntries(Object.entries(r.fields).map(([k, f]) => [k, f.available ? old : f])) as Record<
            SpotField,
            Field<number>
          >)
        : r.fields;
      rows.push({ instrument, fields });
    }
  }
  return { ts: now, rows, staleExchanges };
}

export async function readSpotView(redis: Redis, now = Date.now()): Promise<SpotView> {
  const [raw, stored] = await Promise.all([
    redis.mget(...SPOT_EXCHANGE_IDS.map((e) => KEYS.spotMarket(e))),
    readSpotInstruments(redis),
  ]);
  return buildSpotView(
    raw.filter((r): r is string => r !== null).map((r) => JSON.parse(r) as SpotSnapshot),
    stored,
    now,
  );
}
