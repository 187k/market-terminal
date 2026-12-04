import {
  readExchangeHealth,
  readInstruments,
  readUniverse,
  type Redis,
  type StoredInstruments,
} from '@mip/bus';
import {
  allowedLeverages,
  estimateLiquidationMap,
  liquidationGrid,
  median,
  quantizeHeat,
  type LiquidationSeries,
} from '@mip/analytics';
import { LIQUIDATION_FEEDS } from '@mip/connectors';
import {
  DEFAULT_MAINTENANCE_MARGIN_RATE,
  EXCHANGE_IDS,
  EXCHANGE_NAMES,
  LEVERAGE_PRESETS,
  LIQUIDATION_WINDOW_MS,
  LIQUIDATION_WINDOWS,
  type ConnectorHealth,
  type ExchangeId,
  type LeveragePreset,
  type LiquidationBucket,
  type LiquidationCoinRow,
  type LiquidationEventDto,
  type LiquidationExchangeRow,
  type LiquidationHistoryRange,
  type LiquidationHistoryResponse,
  type LiquidationLevelsExchange,
  type LiquidationLevelsResponse,
  type LiquidationModelRange,
  type LiquidationOverviewResponse,
  type LiquidationSide,
  type LiquidationTotals,
  type LiquidationWindow,
  type UniverseInfo,
} from '@mip/core';
import type { PrismaClient } from '@mip/db';

const MINUTE = 60_000;
const HOUR = 3_600_000;
/** Feed-minute rows are written a couple of seconds after each minute ends. */
const MINUTE_WRITE_LAG_MS = 5_000;
export const RECENT_LIQUIDATIONS = 100;

export const HISTORY_BUCKET_MS: Readonly<Record<LiquidationHistoryRange, number>> = {
  '12h': 15 * MINUTE,
  '24h': 30 * MINUTE,
  '7d': 4 * HOUR,
  '30d': 24 * HOUR,
};
const HISTORY_RANGE_MS: Readonly<Record<LiquidationHistoryRange, number>> = {
  '12h': 12 * HOUR,
  '24h': 24 * HOUR,
  '7d': 7 * 24 * HOUR,
  '30d': 30 * 24 * HOUR,
};

export const MODEL_RANGE_MS: Readonly<Record<LiquidationModelRange, number>> = {
  '12h': 12 * HOUR,
  '24h': 24 * HOUR,
  '3d': 3 * 24 * HOUR,
  '7d': 7 * 24 * HOUR,
};
export const MODEL_COLUMN_MS: Readonly<Record<LiquidationModelRange, number>> = {
  '12h': 3 * MINUTE,
  '24h': 5 * MINUTE,
  '3d': 15 * MINUTE,
  '7d': 30 * MINUTE,
};
/** Price buckets of the estimate. */
export const MODEL_BUCKETS = 200;
/** Open interest changes across a longer gap between two snapshots are not attributed. */
const MODEL_MAX_GAP_MS = 3 * MINUTE;
/** Snapshots change once a minute; the estimate is recomputed at most this often. */
const MODEL_CACHE_MS = 60_000;

/** Exchanges whose liquidation feeds are recorded. */
export const FEED_EXCHANGES: readonly ExchangeId[] = EXCHANGE_IDS.filter(
  (e) => LIQUIDATION_FEEDS[e].coverage !== 'none',
);

export interface LiquidationLevelsQuery {
  asset: string;
  range: LiquidationModelRange;
  preset: LeveragePreset;
  /** Null = every exchange that lists the coin. */
  exchanges: ExchangeId[] | null;
}

export interface LiquidationSource {
  overview(): Promise<LiquidationOverviewResponse>;
  history(range: LiquidationHistoryRange, asset: string | null): Promise<LiquidationHistoryResponse>;
  /** Null when the coin is not in the monitored universe. */
  levels(query: LiquidationLevelsQuery): Promise<LiquidationLevelsResponse | null>;
}

// ------------------------------------------------------------------------------ overview

/** One aggregate row: liquidations of one coin, exchange and side over each window. */
export interface LiquidationAggregate {
  asset: string;
  exchange: string;
  side: string;
  notional: Record<LiquidationWindow, number>;
  count: Record<LiquidationWindow, number>;
}

const zeroTotals = (): LiquidationTotals => ({ long: 0, short: 0, count: 0 });
const zeroWindows = (): Record<LiquidationWindow, LiquidationTotals> =>
  Object.fromEntries(LIQUIDATION_WINDOWS.map((w) => [w, zeroTotals()])) as Record<
    LiquidationWindow,
    LiquidationTotals
  >;

function addTo(target: Record<LiquidationWindow, LiquidationTotals>, row: LiquidationAggregate): void {
  const side: LiquidationSide = row.side === 'long' ? 'long' : 'short';
  for (const w of LIQUIDATION_WINDOWS) {
    target[w][side] += row.notional[w];
    target[w].count += row.count[w];
  }
}

/** Complete minutes in [start, now) whose feed-minute row should have been written by now. */
export function expectedMinutes(start: number, now: number): number {
  return Math.max(0, Math.floor((now - MINUTE_WRITE_LAG_MS) / MINUTE) - Math.ceil(start / MINUTE));
}

export interface OverviewInput {
  aggregates: LiquidationAggregate[];
  /** Covered feed minutes per exchange and window. */
  coveredMinutes: Map<string, Record<LiquidationWindow, number>>;
  health: ConnectorHealth[] | null;
  largest: LiquidationEventDto | null;
  recent: LiquidationEventDto[];
  dataSince: number | null;
  now: number;
}

export function buildLiquidationOverview(input: OverviewInput): LiquidationOverviewResponse {
  const { now } = input;
  const totals = zeroWindows();
  const byExchange = new Map<string, Record<LiquidationWindow, LiquidationTotals>>();
  const byCoin = new Map<
    string,
    { windows: Record<LiquidationWindow, LiquidationTotals>; ex: Set<ExchangeId> }
  >();
  for (const row of input.aggregates) {
    addTo(totals, row);
    const ex = byExchange.get(row.exchange) ?? zeroWindows();
    addTo(ex, row);
    byExchange.set(row.exchange, ex);
    const coin = byCoin.get(row.asset) ?? { windows: zeroWindows(), ex: new Set<ExchangeId>() };
    addTo(coin.windows, row);
    if (row.count['24h'] > 0) coin.ex.add(row.exchange as ExchangeId);
    byCoin.set(row.asset, coin);
  }

  const exchanges: LiquidationExchangeRow[] = EXCHANGE_IDS.map((exchange) => {
    const feed = LIQUIDATION_FEEDS[exchange];
    const hasFeed = feed.coverage !== 'none';
    const covered = input.coveredMinutes.get(exchange);
    const state = input.health?.find((h) => h.exchange === exchange)?.state;
    return {
      exchange,
      feed,
      windows: byExchange.get(exchange) ?? zeroWindows(),
      coverage: hasFeed
        ? (Object.fromEntries(
            LIQUIDATION_WINDOWS.map((w) => {
              const expected = expectedMinutes(now - LIQUIDATION_WINDOW_MS[w], now);
              return [w, expected > 0 ? Math.min(1, (covered?.[w] ?? 0) / expected) : 0];
            }),
          ) as Record<LiquidationWindow, number>)
        : null,
      connected: hasFeed && state !== undefined ? state === 'ok' : null,
    };
  });

  const coins: LiquidationCoinRow[] = [...byCoin.entries()]
    .map(([asset, c]) => ({ asset, windows: c.windows, exchanges: EXCHANGE_IDS.filter((e) => c.ex.has(e)) }))
    .sort(
      (a, b) =>
        b.windows['24h'].long + b.windows['24h'].short - (a.windows['24h'].long + a.windows['24h'].short),
    );

  const notes: string[] = [];
  if (input.dataSince === null)
    notes.push(
      'No liquidations are stored yet. The collector records them from the moment it runs with this version.',
    );
  else if (input.dataSince > now - LIQUIDATION_WINDOW_MS['24h'])
    notes.push(
      'Liquidations have been stored for less than 24 hours, so the longer windows cover only part of their time (see the Recorded column).',
    );
  if (input.health === null)
    notes.push(
      'No connection state from the collector right now: it may not be running, so nothing is being recorded.',
    );
  const down = exchanges.filter((e) => e.connected === false).map((e) => EXCHANGE_NAMES[e.exchange]);
  if (down.length > 0) notes.push(`Liquidation feed not fully connected right now: ${down.join(', ')}.`);
  const sampled = exchanges
    .filter((e) => e.feed.coverage === 'sampled')
    .map((e) => EXCHANGE_NAMES[e.exchange]);
  if (sampled.length > 0)
    notes.push(
      `${sampled.join(' and ')} publish only part of their liquidations (at most one per symbol and side each second), so their figures undercount.`,
    );
  const none = exchanges.filter((e) => e.feed.coverage === 'none').map((e) => EXCHANGE_NAMES[e.exchange]);
  if (none.length > 0) notes.push(`${none.join(', ')} publish no liquidations, so they are not included.`);

  return {
    serverTime: now,
    totals,
    exchanges,
    coins,
    largest24h: input.largest,
    recent: input.recent,
    dataSince: input.dataSince,
    notes,
  };
}

// ------------------------------------------------------------------------------ history

export interface HistoryRow {
  bucket: number;
  side: string;
  notional: number;
  count: number;
}

/** First bucket start of a range: aligned to the bucket size (UTC), covering the whole range. */
export function historyStart(range: LiquidationHistoryRange, now: number): number {
  const size = HISTORY_BUCKET_MS[range];
  return Math.floor((now - HISTORY_RANGE_MS[range]) / size) * size + size;
}

export function buildLiquidationHistory(
  range: LiquidationHistoryRange,
  asset: string | null,
  rows: HistoryRow[],
  coveredByBucket: Map<number, number>,
  now: number,
): LiquidationHistoryResponse {
  const size = HISTORY_BUCKET_MS[range];
  const start = historyStart(range, now);
  const buckets: LiquidationBucket[] = [];
  const index = new Map<number, LiquidationBucket>();
  for (let ts = start; ts <= now; ts += size) {
    const expected =
      expectedMinutes(ts, Math.min(ts + size + MINUTE_WRITE_LAG_MS, now)) * FEED_EXCHANGES.length;
    const covered = coveredByBucket.get(ts) ?? 0;
    const b: LiquidationBucket = {
      ts,
      long: 0,
      short: 0,
      count: 0,
      coverage: expected > 0 ? Math.min(1, covered / expected) : 0,
    };
    buckets.push(b);
    index.set(ts, b);
  }
  for (const r of rows) {
    const b = index.get(r.bucket);
    if (!b) continue;
    if (r.side === 'long') b.long += r.notional;
    else b.short += r.notional;
    b.count += r.count;
  }
  const notes: string[] = [];
  const unrecorded = buckets.filter((b) => b.coverage === 0 && b.ts + size <= now).length;
  if (unrecorded > 0)
    notes.push(
      `${unrecorded} of ${buckets.length} periods have no recording (collector not running or feeds disconnected); their totals are unknown, not zero.`,
    );
  return { range, bucketMs: size, asset, buckets, notes };
}

// ------------------------------------------------------------------------------ levels

export interface SnapshotRow {
  ts: number;
  exchange: string;
  symbol: string;
  mark: number | null;
  openInterest: number | null;
}

const fmtTime = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const round = (v: number) => Math.round(v);

/** Inferred, not documented open-interest units (docs/stage-3-exchanges.md). */
const INFERRED_OI: readonly ExchangeId[] = ['bitget', 'bingx'];

export function buildLiquidationLevels(
  query: LiquidationLevelsQuery,
  universe: UniverseInfo | null,
  instruments: StoredInstruments | null,
  rows: SnapshotRow[],
  now: number,
  mmr = DEFAULT_MAINTENANCE_MARGIN_RATE,
): LiquidationLevelsResponse | null {
  const asset = universe?.assets.find((a) => a.symbol === query.asset);
  if (!asset) return null;
  const range = MODEL_RANGE_MS[query.range];
  const columnMs = MODEL_COLUMN_MS[query.range];
  const from = Math.floor((now - range) / columnMs) * columnMs;
  const tiers = LEVERAGE_PRESETS[query.preset];

  const excluded: { exchange: ExchangeId; reason: string }[] = [];
  const legs: {
    exchange: ExchangeId;
    symbol: string;
    quote: string;
    multiplier: number;
    maxLeverage: number | null;
    leverages: number[];
  }[] = [];
  for (const inst of asset.instruments) {
    if (query.exchanges && !query.exchanges.includes(inst.exchange)) {
      excluded.push({ exchange: inst.exchange, reason: 'left out by the exchange filter' });
      continue;
    }
    const info = instruments?.instruments[inst.exchange]?.find((i) => i.symbol === inst.symbol);
    if (!info) {
      excluded.push({ exchange: inst.exchange, reason: 'instrument details not available' });
      continue;
    }
    const maxLeverage = info.maxLeverage.available ? info.maxLeverage.value : null;
    legs.push({
      exchange: inst.exchange,
      symbol: inst.symbol,
      quote: info.quote,
      multiplier: info.multiplier,
      maxLeverage,
      leverages: allowedLeverages(tiers, maxLeverage),
    });
  }

  const byKey = new Map<string, SnapshotRow[]>();
  for (const r of rows) {
    const k = `${r.exchange}:${r.symbol}`;
    const list = byKey.get(k) ?? [];
    list.push(r);
    byKey.set(k, list);
  }
  const series: (LiquidationSeries & { leg: (typeof legs)[number] })[] = [];
  const prices: number[] = [];
  for (const leg of legs) {
    const points = (byKey.get(`${leg.exchange}:${leg.symbol}`) ?? [])
      .filter((r) => r.mark !== null && r.mark > 0 && r.openInterest !== null && r.openInterest >= 0)
      .sort((a, b) => a.ts - b.ts)
      .map((r) => ({ ts: r.ts, price: r.mark! / leg.multiplier, oi: r.openInterest! * leg.multiplier }));
    if (points.length < 2) {
      excluded.push({
        exchange: leg.exchange,
        reason: 'not enough stored snapshots with price and open interest',
      });
      continue;
    }
    for (const p of points) prices.push(p.price);
    series.push({ key: leg.exchange, points, leverages: leg.leverages, leg });
  }

  const allLeverages = series.flatMap((s) => s.leverages);
  const grid = liquidationGrid(
    prices,
    allLeverages.length > 0 ? allLeverages : [...tiers],
    mmr,
    MODEL_BUCKETS,
  );
  const notes: string[] = [
    `Estimate, not exchange data. Built from per-minute open interest and mark price: each rise in open interest is treated as new long and short positions at that minute's price, spread evenly over ${tiers.join('×, ')}× leverage (isolated margin, ${(mmr * 100).toFixed(1)} % maintenance margin); falls in open interest close positions proportionally.`,
    `Positions opened before ${fmtTime(from)} are not included. Levels are cleared when a per-minute mark price reaches them; a short wick between samples is not seen.`,
  ];
  if (!grid || series.length === 0) {
    notes.push('No stored snapshots with price and open interest for this coin in the chosen range.');
    return {
      asset: query.asset,
      range: query.range,
      preset: query.preset,
      maintenanceMarginRate: mmr,
      generatedAt: now,
      from,
      to: now,
      currentPrice: null,
      priceMin: 0,
      priceStep: 0,
      buckets: 0,
      heatmap: { columns: [], columnMs, cells: '', cellMax: 0, observed: [] },
      price: [],
      exchanges: [],
      excluded,
      notes,
    };
  }

  const map = estimateLiquidationMap(series, {
    from,
    to: now,
    columnMs,
    grid,
    mmr,
    maxGapMs: MODEL_MAX_GAP_MS,
  });
  const { bytes, max } = quantizeHeat(map.heat);
  const unobserved = map.observed.filter((o) => !o).length;
  if (unobserved > 0)
    notes.push(
      `No snapshots for ${unobserved} of ${map.observed.length} columns (collector not running); positions opened during those gaps are unknown.`,
    );
  const capped = series.filter((s) => s.leg.maxLeverage !== null && s.leverages.length < tiers.length);
  if (capped.length > 0)
    notes.push(
      `Tiers above an instrument's maximum leverage are dropped: ${capped.map((s) => `${EXCHANGE_NAMES[s.leg.exchange]} ${s.leg.maxLeverage}×`).join(', ')}.`,
    );
  const unknownMax = series
    .filter((s) => s.leg.maxLeverage === null)
    .map((s) => EXCHANGE_NAMES[s.leg.exchange]);
  if (unknownMax.length > 0)
    notes.push(
      `Maximum leverage unknown for ${unknownMax.join(', ')} (not public or needs an API key); all tiers used.`,
    );
  const inferred = series
    .filter((s) => INFERRED_OI.includes(s.leg.exchange))
    .map((s) => EXCHANGE_NAMES[s.leg.exchange]);
  if (inferred.length > 0)
    notes.push(`Open interest units of ${inferred.join(' and ')} are inferred, not documented.`);
  const quotes = new Set(series.map((s) => s.leg.quote));
  if (quotes.size > 1)
    notes.push(
      `Values are in each exchange's quote currency (${[...quotes].join(', ')}) and are added as they are.`,
    );
  const outside = map.series.reduce((sum, s) => sum + s.outside, 0);
  if (outside > 0) notes.push('Some levels fell outside the price range shown and are left out.');

  const exchanges: LiquidationLevelsExchange[] = map.series.map((r, i) => {
    const leg = series[i]!.leg;
    return {
      exchange: leg.exchange,
      symbol: leg.symbol,
      quote: leg.quote,
      leverages: [...series[i]!.leverages],
      maxLeverage: leg.maxLeverage,
      points: r.points,
      long: Array.from(r.long, round),
      short: Array.from(r.short, round),
    };
  });
  const last = map.series.map((s) => s.lastPrice).filter((p): p is number => p !== null);

  return {
    asset: query.asset,
    range: query.range,
    preset: query.preset,
    maintenanceMarginRate: mmr,
    generatedAt: now,
    from,
    to: now,
    currentPrice: median(last),
    priceMin: grid.min,
    priceStep: grid.step,
    buckets: grid.size,
    heatmap: {
      columns: map.columns,
      columnMs,
      cells: Buffer.from(bytes).toString('base64'),
      cellMax: max,
      observed: map.observed,
    },
    price: map.price,
    exchanges,
    excluded,
    notes,
  };
}

// ------------------------------------------------------------------------------ source

interface DbLiquidation {
  id: bigint;
  ts: Date;
  exchange: string;
  symbol: string;
  asset: string;
  side: string;
  price: number;
  size: number;
  notional: number;
  quote: string;
}

export function liquidationRowToDto(r: DbLiquidation): LiquidationEventDto {
  return {
    id: r.id.toString(),
    ts: r.ts.getTime(),
    exchange: r.exchange as ExchangeId,
    symbol: r.symbol,
    asset: r.asset,
    side: r.side === 'long' ? 'long' : 'short',
    price: r.price,
    size: r.size,
    notional: r.notional,
    quote: r.quote,
  };
}

/** Keeps one promise per key for `ttlMs`, so concurrent and repeated reads share one query. */
function cached<T>(ttlMs: number) {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    const hit = entries.get(key);
    if (hit && now - hit.at < ttlMs) return hit.value;
    const value = load();
    entries.set(key, { at: now, value });
    value.catch(() => entries.delete(key));
    for (const [k, e] of entries) if (now - e.at > ttlMs * 4) entries.delete(k);
    return value;
  };
}

export function createLiquidationSource(redis: Redis, prisma: PrismaClient): LiquidationSource {
  const overviewCache = cached<LiquidationOverviewResponse>(1_500);
  const historyCache = cached<LiquidationHistoryResponse>(15_000);
  const levelsCache = cached<LiquidationLevelsResponse | null>(MODEL_CACHE_MS);
  const snapshotCache = cached<SnapshotRow[]>(MODEL_CACHE_MS);

  const loadOverview = async (): Promise<LiquidationOverviewResponse> => {
    const now = Date.now();
    const at = (w: LiquidationWindow) => new Date(now - LIQUIDATION_WINDOW_MS[w]);
    const [agg, cov, largest, recent, since, health] = await Promise.all([
      prisma.$queryRaw<
        {
          asset: string;
          exchange: string;
          side: string;
          n1h: number;
          n4h: number;
          n12h: number;
          n24h: number;
          c1h: number;
          c4h: number;
          c12h: number;
          c24h: number;
        }[]
      >`SELECT asset, exchange, side,
          COALESCE(SUM(notional) FILTER (WHERE ts >= ${at('1h')}), 0)::float8 AS n1h,
          COALESCE(SUM(notional) FILTER (WHERE ts >= ${at('4h')}), 0)::float8 AS n4h,
          COALESCE(SUM(notional) FILTER (WHERE ts >= ${at('12h')}), 0)::float8 AS n12h,
          COALESCE(SUM(notional), 0)::float8 AS n24h,
          (COUNT(*) FILTER (WHERE ts >= ${at('1h')}))::int AS c1h,
          (COUNT(*) FILTER (WHERE ts >= ${at('4h')}))::int AS c4h,
          (COUNT(*) FILTER (WHERE ts >= ${at('12h')}))::int AS c12h,
          COUNT(*)::int AS c24h
        FROM liquidations WHERE ts >= ${at('24h')}
        GROUP BY asset, exchange, side`,
      prisma.$queryRaw<{ exchange: string; c1h: number; c4h: number; c12h: number; c24h: number }[]>`
        SELECT exchange,
          (COUNT(*) FILTER (WHERE ts >= ${at('1h')}))::int AS c1h,
          (COUNT(*) FILTER (WHERE ts >= ${at('4h')}))::int AS c4h,
          (COUNT(*) FILTER (WHERE ts >= ${at('12h')}))::int AS c12h,
          COUNT(*)::int AS c24h
        FROM liquidation_feed_minutes WHERE ts >= ${at('24h')}
        GROUP BY exchange`,
      prisma.liquidation.findFirst({ where: { ts: { gte: at('24h') } }, orderBy: { notional: 'desc' } }),
      prisma.liquidation.findMany({ orderBy: { ts: 'desc' }, take: RECENT_LIQUIDATIONS }),
      prisma.liquidation.aggregate({ _min: { ts: true } }),
      readExchangeHealth(redis),
    ]);
    return buildLiquidationOverview({
      aggregates: agg.map((r) => ({
        asset: r.asset,
        exchange: r.exchange,
        side: r.side,
        notional: { '1h': r.n1h, '4h': r.n4h, '12h': r.n12h, '24h': r.n24h },
        count: { '1h': r.c1h, '4h': r.c4h, '12h': r.c12h, '24h': r.c24h },
      })),
      coveredMinutes: new Map(
        cov.map((r) => [r.exchange, { '1h': r.c1h, '4h': r.c4h, '12h': r.c12h, '24h': r.c24h }]),
      ),
      health: health?.exchanges ?? null,
      largest: largest ? liquidationRowToDto(largest) : null,
      recent: recent.map(liquidationRowToDto),
      dataSince: since._min.ts?.getTime() ?? null,
      now,
    });
  };

  const loadHistory = async (range: LiquidationHistoryRange, asset: string | null) => {
    const now = Date.now();
    const from = new Date(historyStart(range, now));
    const interval = `${HISTORY_BUCKET_MS[range]} milliseconds`;
    const [rows, cov] = await Promise.all([
      prisma.$queryRaw<{ b: Date; side: string; n: number; c: number }[]>`
        SELECT date_bin(${interval}::interval, ts, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS b, side,
          SUM(notional)::float8 AS n, COUNT(*)::int AS c
        FROM liquidations
        WHERE ts >= ${from} AND (${asset}::text IS NULL OR asset = ${asset})
        GROUP BY b, side`,
      prisma.$queryRaw<{ b: Date; c: number }[]>`
        SELECT date_bin(${interval}::interval, ts, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS b, COUNT(*)::int AS c
        FROM liquidation_feed_minutes
        WHERE ts >= ${from}
        GROUP BY b`,
    ]);
    return buildLiquidationHistory(
      range,
      asset,
      rows.map((r) => ({ bucket: r.b.getTime(), side: r.side, notional: r.n, count: r.c })),
      new Map(cov.map((r) => [r.b.getTime(), r.c])),
      now,
    );
  };

  const loadSnapshots = async (keys: { exchange: string; symbol: string }[], since: number) => {
    if (keys.length === 0) return [];
    const rows = await prisma.marketSnapshot.findMany({
      where: { OR: keys, ts: { gte: new Date(since) } },
      select: { ts: true, exchange: true, symbol: true, mark: true, openInterest: true },
      orderBy: { ts: 'asc' },
    });
    return rows.map((r) => ({ ...r, ts: r.ts.getTime() }));
  };

  const loadLevels = async (query: LiquidationLevelsQuery) => {
    const now = Date.now();
    const [universe, instruments] = await Promise.all([readUniverse(redis), readInstruments(redis)]);
    const asset = universe?.assets.find((a) => a.symbol === query.asset);
    if (!asset) return null;
    // One snapshot read per coin and range serves every preset and exchange filter.
    const since = Math.floor((now - MODEL_RANGE_MS[query.range]) / MINUTE) * MINUTE - MINUTE;
    const rows = await snapshotCache(`${query.asset}:${query.range}`, () =>
      loadSnapshots(
        asset.instruments.map((i) => ({ exchange: i.exchange, symbol: i.symbol })),
        since,
      ),
    );
    return buildLiquidationLevels(query, universe, instruments, rows, now);
  };

  return {
    overview: () => overviewCache('overview', loadOverview),
    history: (range, asset) => historyCache(`${range}:${asset ?? '*'}`, () => loadHistory(range, asset)),
    levels: (query) =>
      levelsCache(`${query.asset}:${query.range}:${query.preset}:${query.exchanges?.join(',') ?? '*'}`, () =>
        loadLevels(query),
      ),
  };
}
