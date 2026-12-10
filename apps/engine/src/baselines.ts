import {
  consensusEdge,
  consensusPrice,
  lagChangesPct,
  medianMad,
  stdevFromMoments,
  type Baseline,
  type ConsensusQuote,
  type Moments,
} from '@mip/analytics';
import type { Logger } from '@mip/core';
import { Prisma, type PrismaClient } from '@mip/db';

/** Baselines are built from 5-minute buckets: the resolution of the stored bars. */
export const BUCKET_MS = 300_000;
const DAY = 86_400_000;
/** A bucket is read once its last minute snapshot is surely written (at minute + ~2 s). */
const SETTLE_MS = 60_000;

/** Stored per-minute values the baselines can use. */
export type BucketField =
  | 'openInterest'
  | 'mark'
  | 'bid'
  | 'ask'
  | 'bidSize'
  | 'askSize'
  // Phase 3: complete 5-minute sums of the trade flow (prismaFlowBucketSource).
  | 'flowVolume'
  | 'flowTrades'
  | 'flowHigh'
  | 'flowLow';

/** One instrument in one 5-minute bucket: the last non-null value of each field in it. */
export interface BucketRow {
  exchange: string;
  symbol: string;
  /** Bucket start. */
  ts: number;
  values: Partial<Record<BucketField, number | null>>;
}

export interface BucketSource {
  /** Buckets with start in [from, to), oldest first; `from` and `to` lie within one UTC day. */
  buckets(from: number, to: number, fields: readonly BucketField[]): Promise<BucketRow[]>;
}

/** Fixed-size ring indexed by bucket number; a slot is valid only for the bucket it was written for. */
class Ring {
  readonly #bucket: Int32Array;
  readonly #value: Float32Array;

  constructor(readonly capacity: number) {
    this.#bucket = new Int32Array(capacity).fill(-1);
    this.#value = new Float32Array(capacity);
  }

  set(bucket: number, value: number): void {
    const slot = bucket % this.capacity;
    this.#bucket[slot] = bucket;
    this.#value[slot] = value;
  }

  get(bucket: number): number {
    const slot = bucket % this.capacity;
    return this.#bucket[slot] === bucket ? this.#value[slot]! : Number.NaN;
  }
}

const floorBucket = (ts: number) => Math.floor(ts / BUCKET_MS) * BUCKET_MS;
const dayStart = (ts: number) => Math.floor(ts / DAY) * DAY;

/**
 * Stage 7, Phase 2.0: each instrument's own recent history in 5-minute buckets, for robust
 * baselines (median and MAD). Loaded from stored history at start (5-minute bars for rolled-up
 * days, minute snapshots after that) and topped up with every newly completed bucket, so the
 * baselines survive restarts and move forward incrementally. Memory: 8 bytes per field, instrument
 * and bucket (7 days × 700 instruments ≈ 11 MB per field).
 */
export class BaselineBook {
  #days: number;
  #rings = new Map<string, Ring>();
  /** End (exclusive) of the newest bucket loaded; 0 = nothing loaded yet. */
  #loadedTo = 0;
  /** First bucket start the book has data from (how far back it reaches). */
  #firstTs = 0;
  #generation = 0;
  #cache = new Map<string, { generation: number; baseline: Baseline | null }>();
  #busy: Promise<void> | null = null;
  readonly #log: Logger | null;

  constructor(
    private readonly source: BucketSource,
    private readonly fields: readonly BucketField[],
    days: number,
    logger?: Logger,
  ) {
    this.#days = days;
    this.#log = logger?.child({ component: 'baselines' }) ?? null;
  }

  get days(): number {
    return this.#days;
  }

  /** End (exclusive) of the newest bucket loaded: series() end at the bucket before it (0 = not loaded). */
  get loadedTo(): number {
    return this.#loadedTo;
  }

  /** How much history the book holds (0 before the first load). */
  coverageMs(): number {
    if (this.#loadedTo === 0 || this.#firstTs === 0) return 0;
    return this.#loadedTo - Math.max(this.#firstTs, this.#loadedTo - this.#days * DAY);
  }

  /** Loads (first call) or tops up the book; concurrent calls share one run. */
  refresh(now: number): Promise<void> {
    this.#busy ??= this.#refresh(now).finally(() => (this.#busy = null));
    return this.#busy;
  }

  /** Changes the baseline length (re-reads the history, see `reload`). */
  async setDays(days: number, now: number): Promise<void> {
    if (days !== this.#days) await this.reload(now, days);
  }

  /**
   * Re-reads the whole baseline period (after a backfill added older rows, or a new length) into
   * a fresh book and swaps it in at the end, so the current baselines stay in use meanwhile.
   */
  async reload(now: number, days = this.#days): Promise<void> {
    await this.#busy;
    const next = new BaselineBook(this.source, this.fields, days);
    await next.refresh(now);
    this.#days = days;
    this.#rings = next.#rings;
    this.#loadedTo = next.#loadedTo;
    this.#firstTs = next.#firstTs;
    this.#generation++;
  }

  async #refresh(now: number): Promise<void> {
    const to = floorBucket(now - SETTLE_MS);
    const from = this.#loadedTo || floorBucket(now - this.#days * DAY);
    if (to <= from) return;
    const started = Date.now();
    let rows = 0;
    // One UTC day per query keeps the memory of a start-up load small.
    for (let a = from; a < to; a = dayStart(a) + DAY) {
      const b = Math.min(to, dayStart(a) + DAY);
      const batch = await this.source.buckets(a, b, this.fields);
      for (const r of batch) this.#add(r);
      rows += batch.length;
      this.#loadedTo = b;
    }
    this.#generation++;
    if (this.#log && rows > 0 && Date.now() - started > 1_000)
      this.#log.info(
        { buckets: rows, ms: Date.now() - started, days: this.#days },
        'baseline history loaded',
      );
  }

  #add(r: BucketRow): void {
    const bucket = Math.floor(r.ts / BUCKET_MS);
    if (this.#firstTs === 0 || r.ts < this.#firstTs) this.#firstTs = r.ts;
    for (const f of this.fields) {
      const v = r.values[f];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      const key = `${f}|${r.exchange}:${r.symbol}`;
      let ring = this.#rings.get(key);
      if (!ring)
        this.#rings.set(key, (ring = new Ring(Math.max(1, Math.round((this.#days * DAY) / BUCKET_MS)))));
      ring.set(bucket, v);
    }
  }

  /**
   * One field over the book's period (or its last `days`), oldest first, NaN where a bucket is
   * missing. Every series of the book has the same length and ends at the same bucket.
   */
  series(field: BucketField, exchange: string, symbol: string, days?: number): Float64Array {
    const full = Math.max(1, Math.round((this.#days * DAY) / BUCKET_MS));
    const n = days === undefined ? full : Math.min(full, Math.max(1, Math.round((days * DAY) / BUCKET_MS)));
    const out = new Float64Array(n).fill(Number.NaN);
    const ring = this.#rings.get(`${field}|${exchange}:${symbol}`);
    if (!ring || this.#loadedTo === 0) return out;
    const last = this.#loadedTo / BUCKET_MS - 1;
    for (let i = 0; i < n; i++) out[i] = ring.get(last - n + 1 + i);
    return out;
  }

  #cached(key: string, compute: () => Baseline | null): Baseline | null {
    const hit = this.#cache.get(key);
    if (hit && hit.generation === this.#generation) return hit.baseline;
    const baseline = compute();
    this.#cache.set(key, { generation: this.#generation, baseline });
    return baseline;
  }

  /**
   * Median and MAD of the instrument's executable premium vs its mark, percent (Fair Price, 2B):
   * `ask` → (ask − mark) / mark × 100 (LONG side), `bid` → (bid − mark) / mark × 100 (SHORT side).
   */
  premium(exchange: string, symbol: string, side: 'ask' | 'bid', days: number): Baseline | null {
    return this.#cached(`prem|${exchange}:${symbol}|${side}|${days}`, () => {
      const px = this.series(side, exchange, symbol, days);
      const mark = this.series('mark', exchange, symbol, days);
      const xs = new Float64Array(px.length);
      for (let i = 0; i < px.length; i++)
        xs[i] = mark[i]! > 0 ? ((px[i]! - mark[i]!) / mark[i]!) * 100 : Number.NaN;
      return medianMad(xs);
    });
  }

  /**
   * Median and MAD of a venue's executable edge vs the consensus of the other venues of its asset
   * (Fair Price, 2B), percent: `long` = how far its ask was below the consensus, `short` = how far
   * its bid was above it, per bucket. Prices are divided by the contract multiplier and NOT
   * converted between quote currencies (no historical USDC/USDT rate is stored), so a steady
   * USDC basis is part of Hyperliquid's normal range. Computed for the whole asset at once.
   */
  consensus(
    legs: readonly { exchange: string; symbol: string; multiplier: number }[],
    target: { exchange: string; symbol: string },
    side: 'long' | 'short',
    days: number,
    minVenues: number,
  ): Baseline | null {
    const group = legs
      .map((l) => `${l.exchange}:${l.symbol}`)
      .sort()
      .join(',');
    const keyOf = (ex: string, sym: string, sd: string) =>
      `cons|${group}|${ex}:${sym}|${sd}|${days}|${minVenues}`;
    const want = keyOf(target.exchange, target.symbol, side);
    const hit = this.#cache.get(want);
    if (hit && hit.generation === this.#generation) return hit.baseline;
    const data = legs.map((l) => ({
      key: `${l.exchange}:${l.symbol}`,
      leg: l,
      bid: this.series('bid', l.exchange, l.symbol, days),
      ask: this.series('ask', l.exchange, l.symbol, days),
      bidSize: this.series('bidSize', l.exchange, l.symbol, days),
      askSize: this.series('askSize', l.exchange, l.symbol, days),
    }));
    const n = data[0]?.bid.length ?? 0;
    const edges = new Map(data.map((d) => [d.key, { long: [] as number[], short: [] as number[] }]));
    for (let i = 0; i < n; i++) {
      const quotes: ConsensusQuote[] = [];
      for (const d of data) {
        const m = d.leg.multiplier || 1;
        const bid = d.bid[i]! / m;
        const ask = d.ask[i]! / m;
        // Depth in quote currency is unchanged by the multiplier: price × size.
        const depth = (d.bid[i]! * d.bidSize[i]! + d.ask[i]! * d.askSize[i]!) / 2;
        if (bid > 0 && ask >= bid && depth > 0) quotes.push({ key: d.key, bid, ask, depthUsd: depth });
      }
      for (const q of quotes) {
        const c = consensusPrice(quotes, minVenues, q.key);
        if (!c) continue;
        const e = consensusEdge(q.bid, q.ask, c.price);
        const list = edges.get(q.key)!;
        list.long.push(e.longPct);
        list.short.push(e.shortPct);
      }
    }
    let result: Baseline | null = null;
    for (const d of data)
      for (const sd of ['long', 'short'] as const) {
        const b = medianMad(edges.get(d.key)![sd]);
        this.#cache.set(keyOf(d.leg.exchange, d.leg.symbol, sd), {
          generation: this.#generation,
          baseline: b,
        });
        if (d.leg.exchange === target.exchange && d.leg.symbol === target.symbol && sd === side) result = b;
      }
    return result;
  }

  /**
   * Median and MAD of the instrument's open-interest change over `windowMs` (percent), from every
   * pair of buckets that far apart in the baseline period. Cached until the next bucket arrives.
   */
  /**
   * Median and MAD of a venue pair's gross gap, percent (Spread, 2C): per bucket, selling at the
   * sell venue's bid vs buying at the buy venue's ask, (bid − ask) / ask × 100, prices divided by
   * each contract's multiplier and not converted between quote currencies.
   */
  pairGap(
    buy: { exchange: string; symbol: string; multiplier: number },
    sell: { exchange: string; symbol: string; multiplier: number },
    days: number,
  ): Baseline | null {
    return this.#cached(`pair|${buy.exchange}:${buy.symbol}|${sell.exchange}:${sell.symbol}|${days}`, () => {
      const ask = this.series('ask', buy.exchange, buy.symbol, days);
      const bid = this.series('bid', sell.exchange, sell.symbol, days);
      const mb = buy.multiplier || 1;
      const ms = sell.multiplier || 1;
      const xs = new Float64Array(ask.length);
      for (let i = 0; i < ask.length; i++) {
        const a = ask[i]! / mb;
        const b = bid[i]! / ms;
        xs[i] = a > 0 && b > 0 ? ((b - a) / a) * 100 : Number.NaN;
      }
      return medianMad(xs);
    });
  }

  oiChange(exchange: string, symbol: string, windowMs: number): Baseline | null {
    const lag = Math.round(windowMs / BUCKET_MS);
    return this.#cached(`oi|${exchange}:${symbol}|${lag}`, () =>
      medianMad(lagChangesPct(this.series('openInterest', exchange, symbol), lag)),
    );
  }
}

const COLUMNS: Record<BucketField, string> = {
  openInterest: '"openInterest"',
  mark: '"mark"',
  bid: '"bid"',
  ask: '"ask"',
  bidSize: '"bidSize"',
  askSize: '"askSize"',
  flowVolume: '"flowVolume"',
  flowTrades: '"flowTrades"',
  flowHigh: '"flowHigh"',
  flowLow: '"flowLow"',
};

type RawBucket = { exchange: string; symbol: string; ts: Date } & Partial<Record<BucketField, number | null>>;

/**
 * Buckets from PostgreSQL: from `market_snapshots` for every day they still hold (aggregated the
 * same way as the roll-up: last non-null value per field), from `market_bars` (5-minute
 * resolution) for older days. Snapshots come first because OI backfills may add rows to a day
 * after it was rolled up.
 */
export function prismaBucketSource(prisma: PrismaClient): BucketSource {
  let oldest: { at: number; day: number } | null = null;
  const oldestSnapshotDay = async () => {
    if (oldest && Date.now() - oldest.at < 10 * 60_000) return oldest.day;
    const [r] = await prisma.$queryRaw<{ ts: Date | null }[]>`SELECT min("ts") AS ts FROM "market_snapshots"`;
    oldest = { at: Date.now(), day: r?.ts ? dayStart(r.ts.getTime()) : Number.POSITIVE_INFINITY };
    return oldest.day;
  };
  const toRow = (r: RawBucket, fields: readonly BucketField[]): BucketRow => ({
    exchange: r.exchange,
    symbol: r.symbol,
    ts: r.ts.getTime(),
    values: Object.fromEntries(fields.map((f) => [f, r[f] ?? null])),
  });
  return {
    async buckets(from, to, fields) {
      const fromD = new Date(from);
      const toD = new Date(to);
      if (dayStart(from) < (await oldestSnapshotDay())) {
        const cols = Prisma.raw(fields.map((f) => `${COLUMNS[f]} AS "${f}"`).join(', '));
        const rows = await prisma.$queryRaw<RawBucket[]>(Prisma.sql`
          SELECT "exchange", "symbol", "ts", ${cols} FROM "market_bars"
          WHERE "resolution" = 5 AND "ts" >= ${fromD} AND "ts" < ${toD} ORDER BY "ts"`);
        return rows.map((r) => toRow(r, fields));
      }
      const cols = Prisma.raw(
        fields
          .map(
            (f) =>
              `(array_agg(${COLUMNS[f]} ORDER BY "ts" DESC) FILTER (WHERE ${COLUMNS[f]} IS NOT NULL))[1] AS "${f}"`,
          )
          .join(', '),
      );
      const rows = await prisma.$queryRaw<RawBucket[]>(Prisma.sql`
        SELECT "exchange", "symbol",
          date_bin('5 minutes'::interval, "ts", TIMESTAMPTZ '2000-01-01 00:00:00+00') AS "ts", ${cols}
        FROM "market_snapshots" WHERE "ts" >= ${fromD} AND "ts" < ${toD}
        GROUP BY 1, 2, 3 ORDER BY 3`);
      return rows.map((r) => toRow(r, fields));
    },
  };
}

/**
 * Stage 7, Phase 3: 5-minute trade-flow buckets for the activity baselines. Only complete buckets
 * (all five minutes recorded) are returned, so a partly recorded bucket never looks quiet: from
 * `trade_flow_1m` for the days it still holds, from `market_bars` (flowMinutes = 5) for older days.
 */
export function prismaFlowBucketSource(prisma: PrismaClient): BucketSource {
  let oldest: { at: number; day: number } | null = null;
  const oldestFlowDay = async () => {
    if (oldest && Date.now() - oldest.at < 10 * 60_000) return oldest.day;
    const [r] = await prisma.$queryRaw<
      { ts: Date | null }[]
    >`SELECT min("openTime") AS ts FROM "trade_flow_1m"`;
    oldest = { at: Date.now(), day: r?.ts ? dayStart(r.ts.getTime()) : Number.POSITIVE_INFINITY };
    return oldest.day;
  };
  type Raw = {
    exchange: string;
    symbol: string;
    ts: Date;
    v: number;
    t: number;
    h: number | null;
    l: number | null;
  };
  return {
    async buckets(from, to, fields) {
      const fromD = new Date(from);
      const toD = new Date(to);
      const rows =
        dayStart(from) < (await oldestFlowDay())
          ? await prisma.$queryRaw<Raw[]>`
              SELECT "exchange", "symbol", "ts", "flowVolume" AS v, "flowTrades" AS t, "flowHigh" AS h, "flowLow" AS l
              FROM "market_bars" WHERE "resolution" = 5 AND "flowMinutes" = 5 AND "ts" >= ${fromD} AND "ts" < ${toD}
              ORDER BY "ts"`
          : await prisma.$queryRaw<Raw[]>`
              SELECT "exchange", "symbol",
                date_bin('5 minutes'::interval, "openTime", TIMESTAMPTZ '2000-01-01 00:00:00+00') AS "ts",
                sum("volume") AS v, sum("trades")::int AS t, max("high") AS h, min("low") AS l
              FROM "trade_flow_1m" WHERE "openTime" >= ${fromD} AND "openTime" < ${toD}
              GROUP BY 1, 2, 3 HAVING count(*) = 5 ORDER BY 3`;
      const pick: Record<string, (r: Raw) => number | null> = {
        flowVolume: (r) => (r.v === null ? null : Number(r.v)),
        flowTrades: (r) => (r.t === null ? null : Number(r.t)),
        flowHigh: (r) => r.h,
        flowLow: (r) => r.l,
      };
      return rows.map((r) => ({
        exchange: r.exchange,
        symbol: r.symbol,
        ts: r.ts.getTime(),
        values: Object.fromEntries(fields.map((f) => [f, pick[f]?.(r) ?? null])),
      }));
    },
  };
}

/** σ of 1-minute log returns, percent, over the last 24 h. */
export interface Volatility {
  sigmaPct: number;
  /** Consecutive-minute returns behind it. */
  minutes: number;
}

export interface VolatilitySource {
  /** 1-minute log-return moments (percent) per instrument since `from`, consecutive minutes only. */
  moments(from: number): Promise<({ exchange: string; symbol: string } & Moments)[]>;
}

/** Below this many returns in the 24 h, σ is not reported (half a day of candles). */
export const MIN_VOLATILITY_MINUTES = 720;
const VOL_WINDOW_MS = DAY;

/**
 * Stage 7, Phase 2.0: each instrument's volatility (σ of 1-minute returns over 24 h) from the
 * stored candles (Phase 1C), refreshed hourly. Used to express price moves in the coin's own units.
 */
export class VolatilityBook {
  #by = new Map<string, Volatility>();
  #at = 0;

  constructor(private readonly source: VolatilitySource) {}

  get refreshedAt(): number {
    return this.#at;
  }

  async refresh(now: number): Promise<number> {
    const rows = await this.source.moments(now - VOL_WINDOW_MS);
    const next = new Map<string, Volatility>();
    for (const r of rows) {
      const sigma = stdevFromMoments(r);
      if (sigma !== null && sigma > 0 && r.n >= MIN_VOLATILITY_MINUTES)
        next.set(`${r.exchange}:${r.symbol}`, { sigmaPct: sigma, minutes: r.n });
    }
    this.#by = next;
    this.#at = now;
    return next.size;
  }

  sigma(exchange: string, symbol: string): Volatility | null {
    return this.#by.get(`${exchange}:${symbol}`) ?? null;
  }
}

export function prismaVolatilitySource(prisma: PrismaClient): VolatilitySource {
  return {
    async moments(from) {
      const rows = await prisma.$queryRaw<
        { exchange: string; symbol: string; n: number; sum: number; sumSq: number }[]
      >(Prisma.sql`
        SELECT "exchange", "symbol", count(*)::int AS n, sum(r) AS sum, sum(r * r) AS "sumSq"
        FROM (
          SELECT "exchange", "symbol", ln("close" / lag("close") OVER w) * 100 AS r,
            "openTime" - lag("openTime") OVER w AS gap
          FROM "candles_1m" WHERE "openTime" >= ${new Date(from)} AND "close" > 0
          WINDOW w AS (PARTITION BY "exchange", "symbol" ORDER BY "openTime")
        ) x
        WHERE gap = interval '1 minute'
        GROUP BY 1, 2`);
      return rows.map((r) => ({ ...r, n: Number(r.n), sum: Number(r.sum), sumSq: Number(r.sumSq) }));
    },
  };
}
