import { lagChangesPct, medianMad, stdevFromMoments, type Baseline, type Moments } from '@mip/analytics';
import type { Logger } from '@mip/core';
import { Prisma, type PrismaClient } from '@mip/db';

/** Baselines are built from 5-minute buckets: the resolution of the stored bars. */
export const BUCKET_MS = 300_000;
const DAY = 86_400_000;
/** A bucket is read once its last minute snapshot is surely written (at minute + ~2 s). */
const SETTLE_MS = 60_000;

/** Stored per-minute values the baselines can use. */
export type BucketField = 'openInterest' | 'mark' | 'bid' | 'ask' | 'bidSize' | 'askSize';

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

  /** The last `days` of one field, oldest first, NaN where a bucket is missing. */
  series(field: BucketField, exchange: string, symbol: string): Float64Array {
    const ring = this.#rings.get(`${field}|${exchange}:${symbol}`);
    const n = ring?.capacity ?? 0;
    const out = new Float64Array(n).fill(Number.NaN);
    if (!ring || this.#loadedTo === 0) return out;
    const last = this.#loadedTo / BUCKET_MS - 1;
    for (let i = 0; i < n; i++) out[i] = ring.get(last - n + 1 + i);
    return out;
  }

  /**
   * Median and MAD of the instrument's open-interest change over `windowMs` (percent), from every
   * pair of buckets that far apart in the baseline period. Cached until the next bucket arrives.
   */
  oiChange(exchange: string, symbol: string, windowMs: number): Baseline | null {
    const lag = Math.round(windowMs / BUCKET_MS);
    const key = `oi|${exchange}:${symbol}|${lag}`;
    const hit = this.#cache.get(key);
    if (hit && hit.generation === this.#generation) return hit.baseline;
    const baseline = medianMad(lagChangesPct(this.series('openInterest', exchange, symbol), lag));
    this.#cache.set(key, { generation: this.#generation, baseline });
    return baseline;
  }
}

const COLUMNS: Record<BucketField, string> = {
  openInterest: '"openInterest"',
  mark: '"mark"',
  bid: '"bid"',
  ask: '"ask"',
  bidSize: '"bidSize"',
  askSize: '"askSize"',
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
