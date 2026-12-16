import { bucketOf, buildPanels, type PanelBucket, type PanelLeg } from '@mip/analytics';
import { readInstruments, readUniverse, type Redis, type StoredInstruments } from '@mip/bus';
import { LIQUIDATION_FEEDS } from '@mip/connectors';
import {
  CANDLE_INTERVAL_MS,
  EXCHANGE_IDS,
  EXCHANGE_NAMES,
  LONG_SHORT_SOURCES,
  OI_SIDES_UNCONFIRMED,
  TERMINAL_CONTEXT_MAX_BUCKETS,
  type CandleInterval,
  type ExchangeId,
  type ScannerId,
  type SignalImportance,
  type SignalStatus,
  type TelegramState,
  type TerminalContextResponse,
  type TerminalLiquidationBucket,
  type TerminalScope,
  type TerminalSignalMarker,
  type UniverseInfo,
} from '@mip/core';
import { Prisma, type PrismaClient } from '@mip/db';
import { assetInstruments } from './assets.js';

/**
 * Chart context for the terminal: data panels (open interest, CVD, funding, long/short) and
 * markers (bot signals, reported liquidations) for the candles on screen. Everything comes
 * from what the collector and engine stored in Postgres; nothing is requested from exchanges.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Minute data changes once a minute: identical requests within this time share one answer. */
const CACHE_MS = 15_000;
const CACHE_MAX = 200;
const INSTRUMENTS_CACHE_MS = 10_000;
export const MAX_SIGNAL_MARKERS = 500;

export interface ContextLeg {
  exchange: ExchangeId;
  symbol: string;
  multiplier: number;
  oiOneSide: boolean;
}

export interface BucketQuery {
  legs: readonly ContextLeg[];
  from: number;
  to: number;
  bucketMs: number;
  origin: number;
}

/** Per instrument and bucket: last stored values and how many minutes they come from. */
export interface StateBucketRow {
  exchange: string;
  symbol: string;
  b: Date;
  oi: number | null;
  fr: number | null;
  fi: number | null;
  /** Minutes (snapshots) with open interest behind `oi`. */
  n: number;
}

export interface FlowBucketRow {
  exchange: string;
  symbol: string;
  b: Date;
  volume: number | null;
  buy: number | null;
  minutes: number;
}

export interface LongShortBucketRow {
  exchange: string;
  symbol: string;
  kind: string;
  b: Date;
  share: number;
}

export interface LiquidationBucketRow {
  b: Date;
  side: string;
  usd: number;
  n: number;
}

/** Storage reads behind the context, so it can be tested without Postgres. */
export interface ContextStore {
  /** From per-minute snapshots. */
  states(q: BucketQuery): Promise<StateBucketRow[]>;
  /** From per-minute trade flow. */
  flow(q: BucketQuery): Promise<FlowBucketRow[]>;
  /** From the daily roll-up (5-minute or hourly bars), for times the minute tables no longer hold. */
  bars(q: BucketQuery, resolution: 5 | 60): Promise<(StateBucketRow & Omit<FlowBucketRow, 'b'>)[]>;
  longShort(q: BucketQuery): Promise<LongShortBucketRow[]>;
  liquidations(
    q: BucketQuery,
    where: { asset: string; exchanges: ExchangeId[]; symbol: string | null },
  ): Promise<LiquidationBucketRow[]>;
  signals(q: {
    asset: string;
    from: number;
    to: number;
    exchange: ExchangeId | null;
  }): Promise<TerminalSignalMarker[]>;
}

export interface ContextRequest {
  exchange: ExchangeId;
  symbol: string;
  interval: CandleInterval;
  scope: TerminalScope;
  from: number;
  to: number;
  origin: number;
}

export interface TerminalContextSource {
  /** Null when the instrument is not tracked. */
  context(req: ContextRequest): Promise<TerminalContextResponse | null>;
}

export interface TerminalContextDeps {
  store: ContextStore;
  instruments(): Promise<StoredInstruments | null>;
  universe(): Promise<UniverseInfo | null>;
  now?: () => number;
}

/** Problem with a context range, or null. */
export function contextRangeProblem(
  interval: CandleInterval,
  from: number,
  to: number,
  origin: number,
): string | null {
  if (![from, to, origin].every((v) => Number.isSafeInteger(v) && v >= 0))
    return 'from, to and origin must be Unix ms';
  if (to <= from) return 'to must be after from';
  if ((to - from) / CANDLE_INTERVAL_MS[interval] > TERMINAL_CONTEXT_MAX_BUCKETS)
    return `at most ${TERMINAL_CONTEXT_MAX_BUCKETS} candles per request`;
  return null;
}

const keyOf = (exchange: string, symbol: string) => `${exchange}:${symbol}`;

export function createTerminalContextSource(deps: TerminalContextDeps): TerminalContextSource {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; value: Promise<TerminalContextResponse | null> }>();
  let meta: { at: number; instruments: StoredInstruments | null; universe: UniverseInfo | null } | null =
    null;

  const load = async (req: ContextRequest, t: number): Promise<TerminalContextResponse | null> => {
    if (!meta || t - meta.at >= INSTRUMENTS_CACHE_MS) {
      const [instruments, universe] = await Promise.all([deps.instruments(), deps.universe()]);
      meta = { at: t, instruments, universe };
    }
    const registry = meta.instruments?.instruments;
    const own = registry?.[req.exchange]?.find((i) => i.symbol === req.symbol);
    if (!own) return null;
    const asset = own.asset;
    const wanted =
      req.scope === 'all'
        ? assetInstruments(asset, meta.instruments, meta.universe)
        : [{ exchange: req.exchange, symbol: req.symbol }];
    const legs: ContextLeg[] = [];
    for (const w of wanted) {
      const inst = registry?.[w.exchange]?.find((i) => i.symbol === w.symbol);
      if (!inst) continue;
      legs.push({
        exchange: w.exchange,
        symbol: w.symbol,
        multiplier: inst.multiplier,
        oiOneSide: !OI_SIDES_UNCONFIRMED.includes(w.exchange),
      });
    }
    legs.sort((a, b) => EXCHANGE_IDS.indexOf(a.exchange) - EXCHANGE_IDS.indexOf(b.exchange));
    const bucketMs = CANDLE_INTERVAL_MS[req.interval];
    const q: BucketQuery = { legs, from: req.from, to: req.to, bucketMs, origin: req.origin };
    const exchanges = [...new Set(legs.map((l) => l.exchange))];
    const liquidationExchanges = exchanges.filter((e) => LIQUIDATION_FEEDS[e].coverage !== 'none');
    // Bars exist only for days the collector already rolled up (before the minute data expires).
    const barResolution = bucketMs >= HOUR ? 60 : bucketMs >= 5 * 60_000 ? 5 : null;
    const wantBars = barResolution !== null && req.from < t - DAY;

    // Open interest one bucket earlier, so the first bucket's change is known too.
    const qState: BucketQuery = { ...q, from: q.from - bucketMs };
    const [states, flow, bars, ratios, liquidations, signals] = await Promise.all([
      deps.store.states(qState),
      deps.store.flow(q),
      wantBars ? deps.store.bars(qState, barResolution) : Promise.resolve([]),
      deps.store.longShort(q),
      liquidationExchanges.length
        ? deps.store.liquidations(q, {
            asset,
            exchanges: liquidationExchanges,
            symbol: req.scope === 'exchange' ? req.symbol : null,
          })
        : Promise.resolve([]),
      deps.store.signals({
        asset,
        from: req.from,
        to: req.to,
        exchange: req.scope === 'exchange' ? req.exchange : null,
      }),
    ]);

    const panelLegs = mergeBuckets(legs, { states, flow, bars, ratios }, req.origin, bucketMs);
    const panels = buildPanels(panelLegs, { from: req.from, to: req.to, bucketMs, origin: req.origin }, t);
    return {
      exchange: req.exchange,
      symbol: req.symbol,
      interval: req.interval,
      scope: req.scope,
      asset,
      from: req.from,
      to: req.to,
      origin: req.origin,
      exchanges,
      sizeUnit: req.scope === 'all' ? asset : own.base,
      panels,
      liquidations: liquidationBuckets(liquidations),
      liquidationExchanges,
      signals,
      notes: contextNotes(req.scope, exchanges, panels.oiExcludedKeys),
      ts: t,
    };
  };

  return {
    context(req) {
      const t = now();
      const key = JSON.stringify(req);
      const hit = cache.get(key);
      if (hit && t - hit.at < CACHE_MS) return hit.value;
      if (cache.size >= CACHE_MAX) cache.clear();
      const value = load(req, t);
      cache.set(key, { at: t, value });
      value.catch(() => cache.delete(key));
      return value;
    },
  };
}

/**
 * Combines the storage reads into one bucket list per leg. Where the minute tables and the
 * roll-up both cover a bucket (the day the minute data expires), the source with more recorded
 * minutes wins, separately for the state values and for the trade flow.
 */
export function mergeBuckets(
  legs: readonly ContextLeg[],
  rows: {
    states: readonly StateBucketRow[];
    flow: readonly FlowBucketRow[];
    bars: readonly (StateBucketRow & Omit<FlowBucketRow, 'b'>)[];
    ratios: readonly LongShortBucketRow[];
  },
  origin: number,
  bucketMs: number,
): PanelLeg[] {
  const byLeg = new Map<string, Map<number, PanelBucket & { n: number }>>();
  for (const l of legs) byLeg.set(keyOf(l.exchange, l.symbol), new Map());
  const slot = (exchange: string, symbol: string, b: Date) => {
    const m = byLeg.get(keyOf(exchange, symbol));
    if (!m) return null;
    // Re-align defensively: the database bins with the same origin and stride.
    const t = bucketOf(b.getTime(), origin, bucketMs);
    let s = m.get(t);
    if (!s) {
      s = {
        t,
        n: 0,
        openInterest: null,
        fundingRate: null,
        fundingIntervalHours: null,
        flowVolume: null,
        flowBuyVolume: null,
        flowMinutes: 0,
        longShare: null,
        topLongShare: null,
      };
      m.set(t, s);
    }
    return s;
  };
  const applyState = (r: StateBucketRow) => {
    const s = slot(r.exchange, r.symbol, r.b);
    if (!s || (s.n > 0 && r.n <= s.n)) return;
    s.n = r.n;
    s.openInterest = r.oi;
    s.fundingRate = r.fr;
    s.fundingIntervalHours = r.fi;
  };
  const applyFlow = (exchange: string, symbol: string, b: Date, f: Omit<FlowBucketRow, 'b'>) => {
    const s = slot(exchange, symbol, b);
    if (!s || f.volume === null || f.buy === null || f.minutes <= s.flowMinutes) return;
    s.flowVolume = f.volume;
    s.flowBuyVolume = f.buy;
    s.flowMinutes = f.minutes;
  };
  for (const r of rows.states) applyState(r);
  for (const r of rows.bars) {
    applyState(r);
    applyFlow(r.exchange, r.symbol, r.b, r);
  }
  for (const r of rows.flow) applyFlow(r.exchange, r.symbol, r.b, r);
  for (const r of rows.ratios) {
    const s = slot(r.exchange, r.symbol, r.b);
    if (!s) continue;
    if (r.kind === 'accounts') s.longShare = r.share;
    else if (r.kind === 'top_positions') s.topLongShare = r.share;
  }
  return legs.map((l) => ({
    key: l.exchange,
    multiplier: l.multiplier,
    oiOneSide: l.oiOneSide,
    buckets: [...byLeg.get(keyOf(l.exchange, l.symbol))!.values()].sort((a, b) => a.t - b.t),
  }));
}

export function liquidationBuckets(rows: readonly LiquidationBucketRow[]): TerminalLiquidationBucket[] {
  const out = new Map<number, TerminalLiquidationBucket>();
  for (const r of rows) {
    const t = r.b.getTime();
    let b = out.get(t);
    if (!b) {
      b = { t, longUsd: 0, shortUsd: 0, longCount: 0, shortCount: 0 };
      out.set(t, b);
    }
    if (r.side === 'long') {
      b.longUsd += r.usd;
      b.longCount += r.n;
    } else if (r.side === 'short') {
      b.shortUsd += r.usd;
      b.shortCount += r.n;
    }
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

const names = (ids: readonly string[]) => ids.map((e) => EXCHANGE_NAMES[e as ExchangeId] ?? e).join(', ');

/** Plain-language caveats for the panels and markers. */
export function contextNotes(
  scope: TerminalScope,
  exchanges: readonly ExchangeId[],
  oiExcluded: readonly string[],
): string[] {
  const notes: string[] = [];
  if (scope === 'all' && oiExcluded.length)
    notes.push(
      `Open interest and its change leave out ${names(oiExcluded)}: whether their figure counts one side is not confirmed.`,
    );
  const noRatio = exchanges.filter((e) => !LONG_SHORT_SOURCES[e]);
  if (noRatio.length)
    notes.push(`${names(noRatio)} ${noRatio.length > 1 ? 'publish' : 'publishes'} no long/short ratio.`);
  const noLiq = exchanges.filter((e) => LIQUIDATION_FEEDS[e].coverage === 'none');
  if (noLiq.length)
    notes.push(`${names(noLiq)} ${noLiq.length > 1 ? 'publish' : 'publishes'} no liquidations.`);
  const sampled = exchanges.filter((e) => LIQUIDATION_FEEDS[e].coverage === 'sampled');
  if (sampled.length)
    notes.push(
      `Liquidations from ${names(sampled)} are sampled by the exchange (at most one per second), so they undercount.`,
    );
  return notes;
}

// --- Postgres ------------------------------------------------------------------------------------

const stride = (ms: number) => `${ms} milliseconds`;

/** Reads the context from Postgres; buckets are formed in SQL with `date_bin` on the candles' origin. */
export function prismaContextStore(prisma: PrismaClient): ContextStore {
  const scope = (q: BucketQuery) => ({
    exchanges: [...new Set(q.legs.map((l) => l.exchange))],
    symbols: [...new Set(q.legs.map((l) => l.symbol))],
    from: new Date(q.from),
    to: new Date(q.to),
    origin: new Date(q.origin),
    stride: stride(q.bucketMs),
  });
  // `exchange = ANY AND symbol = ANY` can match a foreign pair; mergeBuckets ignores those rows.
  return {
    async states(q) {
      if (!q.legs.length) return [];
      const s = scope(q);
      return prisma.$queryRaw<StateBucketRow[]>`
        SELECT "exchange", "symbol", date_bin(${s.stride}::interval, "ts", ${s.origin}) AS b,
          (array_agg("openInterest" ORDER BY "ts" DESC) FILTER (WHERE "openInterest" IS NOT NULL))[1] AS oi,
          (array_agg("fundingRate" ORDER BY "ts" DESC) FILTER (WHERE "fundingRate" IS NOT NULL))[1] AS fr,
          (array_agg("fundingInterval" ORDER BY "ts" DESC) FILTER (WHERE "fundingInterval" IS NOT NULL))[1] AS fi,
          count("openInterest")::int AS n
        FROM "market_snapshots"
        WHERE "exchange" = ANY(${s.exchanges}) AND "symbol" = ANY(${s.symbols})
          AND "ts" >= ${s.from} AND "ts" < ${s.to}
        GROUP BY 1, 2, 3`;
    },
    async flow(q) {
      if (!q.legs.length) return [];
      const s = scope(q);
      return prisma.$queryRaw<FlowBucketRow[]>`
        SELECT "exchange", "symbol", date_bin(${s.stride}::interval, "openTime", ${s.origin}) AS b,
          sum("volume") AS volume, sum("buyVolume") AS buy, count(*)::int AS minutes
        FROM "trade_flow_1m"
        WHERE "exchange" = ANY(${s.exchanges}) AND "symbol" = ANY(${s.symbols})
          AND "openTime" >= ${s.from} AND "openTime" < ${s.to}
        GROUP BY 1, 2, 3`;
    },
    async bars(q, resolution) {
      if (!q.legs.length) return [];
      const s = scope(q);
      return prisma.$queryRaw<(StateBucketRow & Omit<FlowBucketRow, 'b'>)[]>`
        SELECT "exchange", "symbol", date_bin(${s.stride}::interval, "ts", ${s.origin}) AS b,
          (array_agg("openInterest" ORDER BY "ts" DESC) FILTER (WHERE "openInterest" IS NOT NULL))[1] AS oi,
          (array_agg("fundingRate" ORDER BY "ts" DESC) FILTER (WHERE "fundingRate" IS NOT NULL))[1] AS fr,
          (array_agg("fundingInterval" ORDER BY "ts" DESC) FILTER (WHERE "fundingInterval" IS NOT NULL))[1] AS fi,
          coalesce(sum("snapshotMinutes") FILTER (WHERE "openInterest" IS NOT NULL), 0)::int AS n,
          sum("flowVolume") AS volume, sum("flowBuyVolume") AS buy,
          coalesce(sum("flowMinutes") FILTER (WHERE "flowVolume" IS NOT NULL), 0)::int AS minutes
        FROM "market_bars"
        WHERE "exchange" = ANY(${s.exchanges}) AND "symbol" = ANY(${s.symbols})
          AND "resolution" = ${resolution} AND "ts" >= ${s.from} AND "ts" < ${s.to}
        GROUP BY 1, 2, 3`;
    },
    async longShort(q) {
      if (!q.legs.length) return [];
      const s = scope(q);
      return prisma.$queryRaw<LongShortBucketRow[]>`
        SELECT "exchange", "symbol", "kind", date_bin(${s.stride}::interval, "ts", ${s.origin}) AS b,
          (array_agg("longShare" ORDER BY "ts" DESC))[1] AS share
        FROM "long_short_ratios"
        WHERE "exchange" = ANY(${s.exchanges}) AND "symbol" = ANY(${s.symbols})
          AND "kind" IN ('accounts', 'top_positions') AND "ts" >= ${s.from} AND "ts" < ${s.to}
        GROUP BY 1, 2, 3, 4`;
    },
    async liquidations(q, where) {
      const s = scope(q);
      const symbolFilter = where.symbol === null ? Prisma.empty : Prisma.sql`AND "symbol" = ${where.symbol}`;
      return prisma.$queryRaw<LiquidationBucketRow[]>`
        SELECT date_bin(${s.stride}::interval, "ts", ${s.origin}) AS b, "side",
          sum("notional") AS usd, count(*)::int AS n
        FROM "liquidations"
        WHERE "asset" = ${where.asset} AND "exchange" = ANY(${where.exchanges}) ${symbolFilter}
          AND "ts" >= ${s.from} AND "ts" < ${s.to}
        GROUP BY 1, 2`;
    },
    async signals(q) {
      const rows = await prisma.signal.findMany({
        where: {
          asset: q.asset,
          firstSeenAt: { gte: new Date(q.from), lt: new Date(q.to) },
          ...(q.exchange ? { OR: [{ exchange: q.exchange }, { exchange: null }] } : {}),
        },
        orderBy: { firstSeenAt: 'asc' },
        take: MAX_SIGNAL_MARKERS,
        select: {
          id: true,
          scanner: true,
          exchange: true,
          symbol: true,
          direction: true,
          title: true,
          importance: true,
          status: true,
          telegramState: true,
          firstSeenAt: true,
          resolvedAt: true,
        },
      });
      return rows.map((r) => ({
        id: r.id.toString(),
        scanner: r.scanner as ScannerId,
        exchange: (r.exchange as ExchangeId | null) ?? null,
        symbol: r.symbol,
        direction: r.direction,
        title: r.title,
        importance: r.importance as SignalImportance,
        status: r.status as SignalStatus,
        telegram: r.telegramState as TelegramState,
        firstSeenAt: r.firstSeenAt.getTime(),
        resolvedAt: r.resolvedAt?.getTime() ?? null,
      }));
    },
  };
}

export function redisContextReaders(redis: Redis): Pick<TerminalContextDeps, 'instruments' | 'universe'> {
  return { instruments: () => readInstruments(redis), universe: () => readUniverse(redis) };
}
