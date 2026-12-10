import { hasLongShort, longShortRequests, type LongShortFetcher, type LongShortPoint } from '@mip/connectors';
import type { ExchangeId, Logger } from '@mip/core';
import type { PrismaClient } from '@mip/db';
import { instrumentKey, type RequestPacer } from './pacer.js';

const MINUTE = 60_000;
/** Exchanges publish 5-minute periods; a sweep starts this long after each period ends. */
export const LONG_SHORT_SWEEP_MS = 5 * MINUTE;
const SWEEP_OFFSET_MS = 40_000;
/** Rows asked for an instrument with nothing stored yet (each exchange caps it: 500 / 100). */
const FIRST_LIMIT = 500;
/** Rows asked on later sweeps: the newest periods, with a little overlap for a missed sweep. */
const NEXT_LIMIT = 6;
const PURGE_EVERY_MS = 3_600_000;

export interface LongShortRow {
  exchange: string;
  symbol: string;
  kind: string;
  ts: Date;
  ratio: number;
  longShare: number;
}

export interface LongShortStore {
  insert(rows: LongShortRow[]): Promise<number>;
  /** `exchange:symbol` of instruments with ratios stored in the last day (no full page needed). */
  known(since: number): Promise<Set<string>>;
  purge(before: number): Promise<number>;
}

export interface LongShortPollerOptions {
  fetcher: Pick<LongShortFetcher, 'request'>;
  store: LongShortStore;
  pacer: RequestPacer;
  retentionDays: number;
  logger: Logger;
  now?: () => number;
}

interface Instrument {
  exchange: ExchangeId;
  symbol: string;
}

export const toRows = (ex: string, symbol: string, points: readonly LongShortPoint[]): LongShortRow[] =>
  points.map((p) => ({
    exchange: ex,
    symbol,
    kind: p.kind,
    ts: new Date(p.ts),
    ratio: p.ratio,
    longShare: p.longShare,
  }));

/**
 * Task 3.5: polls every tracked instrument's long/short ratios once per 5-minute period on the
 * exchanges that publish them (Binance, Bybit, Gate, OKX) and stores them (`long_short_ratios`).
 * Each request takes its own slot in the per-exchange pacer, so a sweep never bursts; a sweep still
 * running when the next is due is skipped. Failures are logged once per exchange until it works again.
 */
export class LongShortPoller {
  #instruments: Instrument[] = [];
  readonly #seen = new Set<string>();
  readonly #failing = new Set<ExchangeId>();
  readonly #log: Logger;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #lastPurge = 0;
  #stored = 0;
  #loadedKnown = false;

  constructor(private readonly o: LongShortPollerOptions) {
    this.#log = o.logger.child({ component: 'long-short' });
    this.#now = o.now ?? Date.now;
  }

  get stored(): number {
    return this.#stored;
  }

  setInstruments(list: readonly Instrument[]): void {
    this.#instruments = list.filter((i) => hasLongShort(i.exchange));
  }

  start(): void {
    const schedule = () => {
      const now = this.#now();
      const next =
        Math.floor(now / LONG_SHORT_SWEEP_MS) * LONG_SHORT_SWEEP_MS + LONG_SHORT_SWEEP_MS + SWEEP_OFFSET_MS;
      this.#timer = setTimeout(() => void this.sweep().finally(schedule), next - now);
      this.#timer.unref();
    };
    // The first sweep soon after start, then on the period grid.
    this.#timer = setTimeout(() => void this.sweep().finally(schedule), 60_000);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
  }

  async sweep(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      // After a restart, instruments with recent rows need only the newest periods: a full page for
      // every instrument (up to 1,500 rows each on Binance) kept the collector busy for minutes.
      if (!this.#loadedKnown) {
        try {
          for (const k of await this.o.store.known(this.#now() - 86_400_000)) this.#seen.add(k);
          this.#loadedKnown = true;
        } catch (err) {
          this.#log.warn({ err: (err as Error).message }, 'reading stored long/short instruments failed');
        }
      }
      const jobs: Promise<void>[] = [];
      for (const inst of this.#instruments) {
        const key = instrumentKey(inst.exchange, inst.symbol);
        const limit = this.#seen.has(key) ? NEXT_LIMIT : FIRST_LIMIT;
        for (const spec of longShortRequests(inst.exchange, inst.symbol, limit)) {
          jobs.push(
            this.o.pacer
              .run(inst.exchange, () => this.o.fetcher.request(inst.exchange, spec))
              .then(async (points) => {
                this.#stored += await this.o.store.insert(toRows(inst.exchange, inst.symbol, points));
                this.#seen.add(key);
                if (this.#failing.delete(inst.exchange))
                  this.#log.info({ exchange: inst.exchange }, 'long/short ratios work again');
              })
              .catch((err: Error) => {
                if (this.#failing.has(inst.exchange)) return;
                this.#failing.add(inst.exchange);
                this.#log.warn(
                  { exchange: inst.exchange, err: err.message },
                  'long/short ratio request failed',
                );
              }),
          );
        }
      }
      await Promise.all(jobs);
      await this.#maybePurge();
    } finally {
      this.#running = false;
    }
  }

  async #maybePurge(): Promise<void> {
    const now = this.#now();
    if (now - this.#lastPurge < PURGE_EVERY_MS) return;
    this.#lastPurge = now;
    try {
      const n = await this.o.store.purge(now - this.o.retentionDays * 86_400_000);
      if (n > 0) this.#log.info({ deleted: n }, 'old long/short ratios deleted');
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'deleting old long/short ratios failed');
    }
  }
}

export function prismaLongShortStore(prisma: PrismaClient): LongShortStore {
  return {
    async insert(rows) {
      if (rows.length === 0) return 0;
      const r = await prisma.longShortRatio.createMany({ data: rows, skipDuplicates: true });
      return r.count;
    },
    async purge(before) {
      const r = await prisma.longShortRatio.deleteMany({ where: { ts: { lt: new Date(before) } } });
      return r.count;
    },
    async known(since) {
      const rows = await prisma.longShortRatio.findMany({
        where: { ts: { gte: new Date(since) } },
        distinct: ['exchange', 'symbol'],
        select: { exchange: true, symbol: true },
      });
      return new Set(rows.map((r) => instrumentKey(r.exchange, r.symbol)));
    },
  };
}
