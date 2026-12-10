import type { Logger } from '@mip/core';
import { Prisma, type PrismaClient } from '@mip/db';
import { dayStart } from './partitions.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Bar lengths in minutes. */
export const BAR_RESOLUTIONS = [5, 60] as const;

export interface RollupStore {
  /** Day start → when it was last rolled up. */
  doneDays(): Promise<Map<number, number>>;
  /** Rolls one UTC day of minute data into bars of `resolution` minutes; returns bars written. */
  rollDay(day: number, resolution: number): Promise<number>;
  markDone(day: number, at: number): Promise<void>;
  purgeBars(resolution: number, before: number): Promise<number>;
}

/**
 * Days to roll up now: every complete day whose minute data is still fully kept and that is not
 * done yet, plus one final pass per day once `finalPassMs` after its end has passed (backfills of
 * open interest and candles may still add rows to it until then).
 */
export function daysToRoll(
  done: ReadonlyMap<number, number>,
  now: number,
  minuteRetentionDays: number,
  finalPassMs: number,
): number[] {
  const out: number[] = [];
  // The oldest day not yet (even partly) expired.
  const first = dayStart(now - minuteRetentionDays * DAY) + DAY;
  for (let d = first; d + DAY <= now; d += DAY) {
    const rolledAt = done.get(d);
    const finalAt = d + DAY + finalPassMs;
    if (rolledAt === undefined || (rolledAt < finalAt && now >= finalAt)) out.push(d);
  }
  return out;
}

/**
 * When the final pass of a day runs: after the backfill horizon + 1 h, but while the day's minute
 * data is still kept (a longer backfill than the retention would otherwise never get its pass).
 */
export function finalPassMs(backfillHours: number, minuteRetentionDays: number): number {
  return Math.max(0, Math.min((backfillHours + 1) * HOUR, (minuteRetentionDays - 1) * DAY - HOUR));
}

export interface HistoryRollupOptions {
  store: RollupStore;
  logger: Logger;
  /** The shorter of the snapshot and candle retention: days older than that are incomplete. */
  minuteRetentionDays: number;
  /** Longest backfill (OI, candles), in hours: a day is rolled again once that has passed. */
  backfillHours: number;
  bar5mRetentionDays: number;
  /** 0 = keep forever. */
  bar1hRetentionDays: number;
  now?: () => number;
}

/**
 * Task 1.15: the daily job that rolls the minute data (snapshots and candles) up into 5-minute and
 * hourly bars before it expires, and deletes bars past their retention. Runs hourly; a day is
 * rolled once after it ends and once more after the backfill horizon. Idempotent (upserts).
 */
export class HistoryRollup {
  readonly #log: Logger;
  readonly #now: () => number;
  #running = false;

  constructor(private readonly o: HistoryRollupOptions) {
    this.#log = o.logger.child({ component: 'rollup' });
    this.#now = o.now ?? Date.now;
  }

  async run(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const now = this.#now();
      const days = daysToRoll(
        await this.o.store.doneDays(),
        now,
        this.o.minuteRetentionDays,
        finalPassMs(this.o.backfillHours, this.o.minuteRetentionDays),
      );
      for (const day of days) {
        const started = this.#now();
        const bars: Record<string, number> = {};
        for (const r of BAR_RESOLUTIONS) bars[`${r}m`] = await this.o.store.rollDay(day, r);
        await this.o.store.markDone(day, this.#now());
        this.#log.info(
          { day: new Date(day).toISOString().slice(0, 10), bars, ms: this.#now() - started },
          'minute data rolled up',
        );
      }
      const purged5 = await this.o.store.purgeBars(5, now - this.o.bar5mRetentionDays * DAY);
      const purged60 =
        this.o.bar1hRetentionDays > 0
          ? await this.o.store.purgeBars(60, now - this.o.bar1hRetentionDays * DAY)
          : 0;
      if (purged5 + purged60 > 0)
        this.#log.info({ purged5m: purged5, purged1h: purged60 }, 'old bars deleted');
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'roll-up failed');
    } finally {
      this.#running = false;
    }
  }
}

/**
 * One SQL statement per day and resolution: candles give OHLCV (first open, max high, min low,
 * last close, summed volume and turnover); snapshots give the last non-NULL value of each field in
 * the bar; trade flow (Phase 3) gives summed volume, taker buys and trades, max high and min low.
 * Any side may be missing (FULL JOIN); the minute counts say how complete a bar is.
 */
export function prismaRollupStore(prisma: PrismaClient): RollupStore {
  const last = (col: string) =>
    Prisma.raw(`(array_agg("${col}" ORDER BY "ts" DESC) FILTER (WHERE "${col}" IS NOT NULL))[1]`);
  return {
    async doneDays() {
      const rows = await prisma.rollupDay.findMany();
      return new Map(rows.map((r) => [r.day.getTime(), r.rolledAt.getTime()] as const));
    },
    async rollDay(day, resolution) {
      const from = new Date(day);
      const to = new Date(day + DAY);
      const step = `${resolution} minutes`;
      const origin = Prisma.raw(`TIMESTAMPTZ '2000-01-01 00:00:00+00'`);
      return prisma.$executeRaw(Prisma.sql`
        INSERT INTO "market_bars" ("exchange", "symbol", "resolution", "ts", "open", "high", "low", "close",
          "volume", "turnover", "candleMinutes", "mark", "last", "openInterest", "fundingRate",
          "fundingInterval", "turnover24h", "bid", "ask", "bidSize", "askSize", "snapshotMinutes",
          "flowVolume", "flowBuyVolume", "flowTrades", "flowHigh", "flowLow", "flowMinutes")
        SELECT COALESCE(c.exchange, s.exchange, f.exchange), COALESCE(c.symbol, s.symbol, f.symbol), ${resolution},
          COALESCE(c.bucket, s.bucket, f.bucket), c.open, c.high, c.low, c.close, c.volume, c.turnover,
          COALESCE(c.n, 0), s.mark, s.last, s.oi, s.fr, s.fi, s.t24, s.bid, s.ask, s.bsz, s.asz, COALESCE(s.n, 0),
          f.volume, f.buy, f.trades, f.high, f.low, COALESCE(f.n, 0)
        FROM (
          SELECT "exchange" AS exchange, "symbol" AS symbol,
            date_bin(${step}::interval, "openTime", ${origin}) AS bucket,
            (array_agg("open" ORDER BY "openTime"))[1] AS open, max("high") AS high, min("low") AS low,
            (array_agg("close" ORDER BY "openTime" DESC))[1] AS close,
            sum("volume") AS volume, sum("turnover") AS turnover, count(*)::int AS n
          FROM "candles_1m" WHERE "openTime" >= ${from} AND "openTime" < ${to}
          GROUP BY 1, 2, 3
        ) c
        FULL JOIN (
          SELECT "exchange" AS exchange, "symbol" AS symbol,
            date_bin(${step}::interval, "ts", ${origin}) AS bucket,
            ${last('mark')} AS mark, ${last('last')} AS last, ${last('openInterest')} AS oi,
            ${last('fundingRate')} AS fr, ${last('fundingInterval')} AS fi, ${last('turnover24h')} AS t24,
            ${last('bid')} AS bid, ${last('ask')} AS ask, ${last('bidSize')} AS bsz, ${last('askSize')} AS asz,
            count(*)::int AS n
          FROM "market_snapshots" WHERE "ts" >= ${from} AND "ts" < ${to}
          GROUP BY 1, 2, 3
        ) s ON s.exchange = c.exchange AND s.symbol = c.symbol AND s.bucket = c.bucket
        FULL JOIN (
          SELECT "exchange" AS exchange, "symbol" AS symbol,
            date_bin(${step}::interval, "openTime", ${origin}) AS bucket,
            sum("volume") AS volume, sum("buyVolume") AS buy, sum("trades")::int AS trades,
            max("high") AS high, min("low") AS low, count(*)::int AS n
          FROM "trade_flow_1m" WHERE "openTime" >= ${from} AND "openTime" < ${to}
          GROUP BY 1, 2, 3
        ) f ON f.exchange = COALESCE(c.exchange, s.exchange) AND f.symbol = COALESCE(c.symbol, s.symbol)
          AND f.bucket = COALESCE(c.bucket, s.bucket)
        ON CONFLICT ("exchange", "symbol", "resolution", "ts") DO UPDATE SET
          "open" = EXCLUDED."open", "high" = EXCLUDED."high", "low" = EXCLUDED."low",
          "close" = EXCLUDED."close", "volume" = EXCLUDED."volume", "turnover" = EXCLUDED."turnover",
          "candleMinutes" = EXCLUDED."candleMinutes", "mark" = EXCLUDED."mark", "last" = EXCLUDED."last",
          "openInterest" = EXCLUDED."openInterest", "fundingRate" = EXCLUDED."fundingRate",
          "fundingInterval" = EXCLUDED."fundingInterval", "turnover24h" = EXCLUDED."turnover24h",
          "bid" = EXCLUDED."bid", "ask" = EXCLUDED."ask", "bidSize" = EXCLUDED."bidSize",
          "askSize" = EXCLUDED."askSize",
          "snapshotMinutes" = EXCLUDED."snapshotMinutes", "flowVolume" = EXCLUDED."flowVolume",
          "flowBuyVolume" = EXCLUDED."flowBuyVolume", "flowTrades" = EXCLUDED."flowTrades",
          "flowHigh" = EXCLUDED."flowHigh", "flowLow" = EXCLUDED."flowLow",
          "flowMinutes" = EXCLUDED."flowMinutes"`);
    },
    async markDone(day, at) {
      await prisma.rollupDay.upsert({
        where: { day: new Date(day) },
        create: { day: new Date(day), rolledAt: new Date(at) },
        update: { rolledAt: new Date(at) },
      });
    },
    async purgeBars(resolution, before) {
      const { count } = await prisma.marketBar.deleteMany({
        where: { resolution, ts: { lt: new Date(before) } },
      });
      return count;
    },
  };
}
