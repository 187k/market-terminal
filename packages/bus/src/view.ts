import {
  readInstruments,
  readMarketSnapshots,
  readUniverse,
  withReaderFreshness,
  type StoredInstruments,
} from './market.js';
import type { Redis } from './redis.js';
import {
  EXCHANGE_IDS,
  type ExchangeId,
  type ExchangeMarketSnapshot,
  type Field,
  type InstrumentInfo,
  type MarketField,
  type UniverseAsset,
  type UniverseInfo,
  type UniverseTier,
  tierOf,
  UNIVERSE_TIERS,
} from '@mip/core';

/** One instrument as the scanners see it. */
export interface ViewRow {
  exchange: ExchangeId;
  symbol: string;
  instrument: InstrumentInfo | null;
  /** The universe asset this instrument represents (null if not mapped). */
  asset: UniverseAsset | null;
  fields: Record<MarketField, Field<number>>;
}

/** Everything the scanners need for one evaluation, read in one go. */
export interface MarketView {
  ts: number;
  rows: ViewRow[];
  /** Universe asset id -> its instruments on every exchange. */
  byAsset: Map<string, ViewRow[]>;
  universe: UniverseInfo | null;
  /** Exchanges whose snapshot is missing or older than the freshness limit. */
  staleExchanges: ExchangeId[];
  /**
   * Why scanners must not run on this view: without the universe, rows are not grouped by coin
   * (signals would be keyed by exchange symbols and announced again); without the instrument list,
   * contract multipliers are unknown. Absent or null = usable.
   */
  unusable?: string | null;
}

/** Value of an available field, else null. */
export const val = (f: Field<number> | undefined): number | null => (f && f.available ? f.value : null);

export function buildView(
  snapshots: ExchangeMarketSnapshot[],
  instruments: StoredInstruments | null,
  universe: UniverseInfo | null,
  now: number,
): MarketView {
  const assetOf = new Map<string, UniverseAsset>();
  for (const a of universe?.assets ?? [])
    for (const i of a.instruments) assetOf.set(`${i.exchange}:${i.symbol}`, a);
  const rows: ViewRow[] = [];
  const byAsset = new Map<string, ViewRow[]>();
  const staleExchanges: ExchangeId[] = [];
  for (const raw of snapshots) {
    const { snapshot, stale } = withReaderFreshness(raw, now);
    if (stale) staleExchanges.push(raw.exchange);
    const meta = new Map((instruments?.instruments[raw.exchange] ?? []).map((i) => [i.symbol, i]));
    for (const r of snapshot.rows) {
      const asset = assetOf.get(`${raw.exchange}:${r.symbol}`) ?? null;
      const row: ViewRow = {
        exchange: raw.exchange,
        symbol: r.symbol,
        instrument: meta.get(r.symbol) ?? null,
        asset,
        fields: r.fields,
      };
      rows.push(row);
      if (asset) byAsset.set(asset.id, [...(byAsset.get(asset.id) ?? []), row]);
    }
  }
  const unusable = !universe
    ? 'the collector has not published the instrument universe (Redis restarted, or the collector is starting)'
    : !instruments
      ? 'the collector has not published the instrument list (contract multipliers unknown)'
      : null;
  return { ts: now, rows, byAsset, universe, staleExchanges, unusable };
}

/**
 * The view restricted to universe tiers (a scanner's `tiers` setting, Stage 7 Phase 4.1). Rows not
 * mapped to an asset count as tier 1. The full view is returned as is when every tier is wanted.
 */
export function viewForTiers(view: MarketView, tiers: readonly UniverseTier[]): MarketView {
  if (UNIVERSE_TIERS.every((t) => tiers.includes(t))) return view;
  const keep = (r: ViewRow) => tiers.includes(tierOf(r.asset));
  const byAsset = new Map<string, ViewRow[]>();
  for (const [id, rows] of view.byAsset) if (rows[0] && keep(rows[0])) byAsset.set(id, rows);
  return { ...view, rows: view.rows.filter(keep), byAsset };
}

export async function readView(redis: Redis, now = Date.now()): Promise<MarketView> {
  const [snapshots, instruments, universe] = await Promise.all([
    readMarketSnapshots(redis, EXCHANGE_IDS),
    readInstruments(redis),
    readUniverse(redis),
  ]);
  return buildView(snapshots, instruments, universe, now);
}
