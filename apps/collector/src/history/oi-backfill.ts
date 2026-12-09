import { hasOiHistory, type OiHistoryExchange, type OiHistoryPoint } from '@mip/connectors';
import type { ExchangeId, InstrumentInfo, Logger } from '@mip/core';
import { Prisma, type PrismaClient } from '@mip/db';
import { instrumentKey, type RequestPacer } from './pacer.js';

const MINUTE = 60_000;

export interface OiHistorySource {
  openInterest(
    ex: OiHistoryExchange,
    symbol: string,
    from: number,
    contractSize: number,
  ): Promise<OiHistoryPoint[]>;
}

export interface OiBackfillStore {
  /** Writes the points into the snapshots, filling only missing open interest / mark. Rows changed. */
  fill(exchange: ExchangeId, symbol: string, points: readonly OiHistoryPoint[]): Promise<number>;
}

export interface OiBackfillOptions {
  source: OiHistorySource;
  store: OiBackfillStore;
  pacer: RequestPacer;
  hours: number;
  logger: Logger;
  /** Called once per exchange run that changed rows (the engine then reloads that exchange). */
  onFilled: (exchange: ExchangeId, rows: number) => void;
  now?: () => number;
}

/**
 * Task 1.12: at start (and for instruments that join the universe later) loads the exchanges'
 * 5-minute open-interest history into the per-minute snapshots, so the 30 m – 4 h OI windows work
 * at once instead of after hours of warming up. Bybit, Binance and Gate only; the others have no
 * documented history endpoint and keep warming up from own snapshots.
 */
export class OiBackfill {
  readonly #done = new Set<string>();
  readonly #log: Logger;
  readonly #now: () => number;

  constructor(private readonly o: OiBackfillOptions) {
    this.#log = o.logger.child({ component: 'oi-backfill' });
    this.#now = o.now ?? Date.now;
  }

  /** Backfills every instrument not done yet. Safe to call whenever the tracked set changes. */
  async run(instruments: readonly InstrumentInfo[]): Promise<void> {
    const byExchange = new Map<OiHistoryExchange, InstrumentInfo[]>();
    for (const i of instruments) {
      const key = instrumentKey(i.exchange, i.symbol);
      if (!hasOiHistory(i.exchange) || this.#done.has(key)) continue;
      this.#done.add(key);
      byExchange.set(i.exchange, [...(byExchange.get(i.exchange) ?? []), i]);
    }
    await Promise.all([...byExchange].map(([ex, list]) => this.#exchange(ex, list)));
  }

  async #exchange(ex: OiHistoryExchange, list: InstrumentInfo[]): Promise<void> {
    const started = this.#now();
    let rows = 0;
    let points = 0;
    const failed: string[] = [];
    let firstError: string | null = null;
    await Promise.all(
      list.map((i) =>
        this.o.pacer
          .run(ex, async () => {
            const now = this.#now();
            const history = await this.o.source.openInterest(
              ex,
              i.symbol,
              now - this.o.hours * 3_600_000,
              i.contractSize,
            );
            // The snapshot writer owns the last minutes: it writes minute M at M + 2 s and skips
            // rows that already exist, so history must not get there first.
            const cutoff = Math.floor(now / MINUTE) * MINUTE - 2 * MINUTE;
            const usable = history.filter((p) => p.ts < cutoff);
            points += usable.length;
            if (usable.length > 0) rows += await this.o.store.fill(ex, i.symbol, usable);
          })
          .catch((err: Error) => {
            failed.push(i.symbol);
            firstError ??= err.message;
            // Let a later universe change try again.
            this.#done.delete(instrumentKey(ex, i.symbol));
          }),
      ),
    );
    const summary = {
      exchange: ex,
      instruments: list.length,
      points,
      rowsFilled: rows,
      failed: failed.length,
      ms: this.#now() - started,
    };
    if (failed.length > 0)
      this.#log.warn({ ...summary, err: firstError }, 'open-interest backfill incomplete');
    else this.#log.info(summary, 'open-interest history backfilled');
    if (rows > 0) this.o.onFilled(ex, rows);
  }
}

/**
 * Inserts history rows into `market_snapshots`. Where the collector already stored the minute, only
 * NULL open interest / mark are filled; live values are never overwritten.
 */
export function prismaOiBackfillStore(prisma: PrismaClient): OiBackfillStore {
  return {
    async fill(exchange, symbol, points) {
      const ts = points.map((p) => new Date(p.ts).toISOString());
      const oi = points.map((p) => p.openInterest);
      const mark = points.map((p) => p.mark);
      return prisma.$executeRaw(Prisma.sql`
        INSERT INTO "market_snapshots" ("ts", "exchange", "symbol", "openInterest", "mark")
        SELECT t, ${exchange}, ${symbol}, o, m
        FROM unnest(${ts}::timestamptz[], ${oi}::float8[], ${mark}::float8[]) AS h(t, o, m)
        ON CONFLICT ("exchange", "symbol", "ts") DO UPDATE SET
          "openInterest" = COALESCE("market_snapshots"."openInterest", EXCLUDED."openInterest"),
          "mark" = COALESCE("market_snapshots"."mark", EXCLUDED."mark")
        WHERE "market_snapshots"."openInterest" IS NULL
           OR ("market_snapshots"."mark" IS NULL AND EXCLUDED."mark" IS NOT NULL)`);
    },
  };
}
