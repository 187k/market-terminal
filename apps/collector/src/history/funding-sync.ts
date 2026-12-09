import type { FundingSettlementPoint } from '@mip/connectors';
import type { ExchangeId, Logger } from '@mip/core';
import type { PrismaClient } from '@mip/db';
import { instrumentKey, type RequestPacer } from './pacer.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
/** How often instruments are checked for a new settlement. */
export const FUNDING_SWEEP_MS = 5 * MINUTE;
/** A settlement is requested this long after it is due (exchanges publish within seconds). */
const SETTLE_DELAY_MS = 2 * MINUTE;
/** After an attempt that found nothing new (or failed), wait this long before asking again. */
const RETRY_MS = 30 * MINUTE;

export interface FundingSource {
  funding(ex: ExchangeId, symbol: string, since: number): Promise<FundingSettlementPoint[]>;
}

export interface FundingStore {
  /** Newest stored settlement per instrument key (`exchange:symbol`). */
  latest(): Promise<Map<string, number>>;
  insert(exchange: ExchangeId, symbol: string, points: readonly FundingSettlementPoint[]): Promise<number>;
  purge(before: number): Promise<number>;
}

export interface FundingSyncOptions {
  source: FundingSource;
  store: FundingStore;
  pacer: RequestPacer;
  /** Days loaded for an instrument without stored history. */
  historyDays: number;
  /** 0 = keep forever. */
  retentionDays: number;
  /** Live funding interval per instrument key, in hours (from the collector's market state). */
  intervals: () => Map<string, number>;
  logger: Logger;
  now?: () => number;
}

interface Instrument {
  exchange: ExchangeId;
  symbol: string;
}

/**
 * When an instrument needs a funding-history request: no history yet, or a settlement is due since
 * the newest stored one (interval from the live data, else 1 h so nothing is missed), and the last
 * attempt was not recent.
 */
export function fundingDue(
  latest: number | undefined,
  intervalHours: number | undefined,
  lastAttempt: number | undefined,
  now: number,
): boolean {
  if (lastAttempt !== undefined && now - lastAttempt < RETRY_MS) return false;
  if (latest === undefined) return true;
  return now >= latest + (intervalHours ?? 1) * HOUR + SETTLE_DELAY_MS;
}

/**
 * Task 1.13: stores every settled funding rate per tracked instrument (`funding_settlements`) from
 * the exchanges' history endpoints: `historyDays` once per new instrument, then each settlement a
 * few minutes after it happens.
 */
export class FundingSync {
  #instruments: Instrument[] = [];
  #latest = new Map<string, number>();
  readonly #attempts = new Map<string, number>();
  readonly #inFlight = new Set<string>();
  readonly #log: Logger;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | null = null;
  #loaded = false;
  #lastPurge = 0;
  readonly #failures = new Map<ExchangeId, number>();

  constructor(private readonly o: FundingSyncOptions) {
    this.#log = o.logger.child({ component: 'funding-history' });
    this.#now = o.now ?? Date.now;
  }

  setInstruments(list: readonly Instrument[]): void {
    this.#instruments = list.map((i) => ({ exchange: i.exchange, symbol: i.symbol }));
    if (this.#loaded) void this.sweep();
  }

  start(): void {
    void this.sweep();
    this.#timer = setInterval(() => void this.sweep(), FUNDING_SWEEP_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  /** Requests history for every due instrument (queued per exchange). Resolves when all are done. */
  async sweep(): Promise<void> {
    const now = this.#now();
    try {
      if (!this.#loaded) {
        this.#latest = await this.o.store.latest();
        this.#loaded = true;
      }
      if (this.o.retentionDays > 0 && now - this.#lastPurge > HOUR) {
        this.#lastPurge = now;
        const deleted = await this.o.store.purge(now - this.o.retentionDays * 86_400_000);
        if (deleted > 0) this.#log.info({ deleted }, 'old funding settlements deleted');
      }
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'funding history store unavailable');
      return;
    }
    const intervals = this.o.intervals();
    const tasks: Promise<void>[] = [];
    for (const i of this.#instruments) {
      const key = instrumentKey(i.exchange, i.symbol);
      if (this.#inFlight.has(key)) continue;
      if (!fundingDue(this.#latest.get(key), intervals.get(key), this.#attempts.get(key), now)) continue;
      this.#inFlight.add(key);
      tasks.push(
        this.o.pacer
          .run(i.exchange, () => this.#fetch(i, key))
          .catch((err: Error) => this.#failed(i.exchange, err))
          .finally(() => this.#inFlight.delete(key)),
      );
    }
    await Promise.all(tasks);
  }

  async #fetch(i: Instrument, key: string): Promise<void> {
    const now = this.#now();
    this.#attempts.set(key, now);
    const since = Math.max(this.#latest.get(key) ?? 0, now - this.o.historyDays * 86_400_000);
    const points = await this.o.source.funding(i.exchange, i.symbol, since);
    if (points.length > 0) {
      await this.o.store.insert(i.exchange, i.symbol, points);
      this.#latest.set(key, points[points.length - 1]!.ts);
      // Found what was due: the next check waits for the next settlement, not for RETRY_MS.
      this.#attempts.delete(key);
    }
    if (this.#failures.delete(i.exchange))
      this.#log.info({ exchange: i.exchange }, 'funding history requests work again');
  }

  #failed(exchange: ExchangeId, err: Error): void {
    const n = (this.#failures.get(exchange) ?? 0) + 1;
    this.#failures.set(exchange, n);
    // Once per outage, not once per instrument.
    if (n === 1) this.#log.warn({ exchange, err: err.message }, 'funding history request failed');
  }
}

export function prismaFundingStore(prisma: PrismaClient): FundingStore {
  return {
    async latest() {
      const rows = await prisma.fundingSettlement.groupBy({ by: ['exchange', 'symbol'], _max: { ts: true } });
      return new Map(
        rows
          .filter((r) => r._max.ts !== null)
          .map((r) => [instrumentKey(r.exchange, r.symbol), r._max.ts!.getTime()] as const),
      );
    },
    async insert(exchange, symbol, points) {
      const { count } = await prisma.fundingSettlement.createMany({
        data: points.map((p) => ({ exchange, symbol, ts: new Date(p.ts), rate: p.rate, mark: p.mark })),
        skipDuplicates: true,
      });
      return count;
    },
    async purge(before) {
      const { count } = await prisma.fundingSettlement.deleteMany({
        where: { ts: { lt: new Date(before) } },
      });
      return count;
    },
  };
}
