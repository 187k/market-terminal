import { MAX_KLINES_PER_REQUEST, type KlineQuery } from '@mip/connectors';
import type { Candle, CandleInterval, ExchangeId, InstrumentInfo, Logger, MarketKind } from '@mip/core';
import type { PrismaClient } from '@mip/db';
import { instrumentKey, type RequestPacer } from './pacer.js';

const MINUTE = 60_000;
/** A candle is stored once it closed this long ago (exchanges may still amend it right at close). */
const CLOSE_MARGIN_MS = 10_000;
/** OKX returns at most this many candles per request, whatever is asked; the others 500. */
const SMALLEST_PAGE = 300;

export interface CandleSource {
  fetch(ex: ExchangeId, symbol: string, interval: CandleInterval, q: KlineQuery): Promise<Candle[]>;
}

/** One stored one-minute candle; volume null where its unit is unknown (BingX). */
export interface StoredCandle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  turnover: number | null;
}

export interface CandleStore {
  /** Newest stored candle open time per instrument key. */
  latest(): Promise<Map<string, number>>;
  insert(exchange: ExchangeId, symbol: string, candles: readonly StoredCandle[]): Promise<number>;
}

export interface CandleSyncOptions {
  source: CandleSource;
  store: CandleStore;
  pacer: RequestPacer;
  syncMinutes: number;
  backfillHours: number;
  logger: Logger;
  now?: () => number;
}

/**
 * BingX does not document its candle volume unit and it is not base units for every symbol
 * (docs/terminal.md, [O]); storing it as base units would pass a guess off as data.
 */
export function toStored(ex: ExchangeId, c: Candle): StoredCandle {
  return { ...c, volume: ex === 'bingx' ? null : c.volume, turnover: c.turnover };
}

/** Open time from which candles are wanted (exclusive of `latest`) and the end (exclusive). */
export function candleRange(
  latest: number | undefined,
  now: number,
  backfillHours: number,
  syncMinutes: number,
): { from: number; before: number } {
  const before = Math.floor((now - CLOSE_MARGIN_MS) / MINUTE) * MINUTE;
  const oldest = before - Math.max(backfillHours * 60, syncMinutes + 1) * MINUTE;
  return { from: Math.max(latest === undefined ? oldest : latest + MINUTE, oldest), before };
}

/**
 * Task 1.14: the exchanges' own one-minute candles for every tracked instrument (`candles_1m`).
 * Exchange candles rather than candles built from the trade stream: the stream drops trades below
 * TRADES_MIN_NOTIONAL_USD and has gaps while a socket reconnects, so its OHLCV would be wrong, while
 * REST candles are complete and refill any gap after a restart. One request per instrument per sync.
 */
export class CandleSync {
  #instruments: InstrumentInfo[] = [];
  #latest = new Map<string, number>();
  readonly #inFlight = new Set<string>();
  readonly #failures = new Map<ExchangeId, number>();
  readonly #log: Logger;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | null = null;
  #loaded = false;

  constructor(private readonly o: CandleSyncOptions) {
    this.#log = o.logger.child({ component: 'candles' });
    this.#now = o.now ?? Date.now;
  }

  setInstruments(list: readonly InstrumentInfo[]): void {
    this.#instruments = [...list];
    if (this.#loaded) void this.sweep();
  }

  start(): void {
    void this.sweep();
    this.#timer = setInterval(() => void this.sweep(), this.o.syncMinutes * MINUTE);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  async sweep(): Promise<void> {
    try {
      if (!this.#loaded) {
        this.#latest = await this.o.store.latest();
        this.#loaded = true;
      }
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'candle store unavailable');
      return;
    }
    const tasks: Promise<void>[] = [];
    for (const i of this.#instruments) {
      const key = instrumentKey(i.exchange, i.symbol);
      if (this.#inFlight.has(key)) continue;
      this.#inFlight.add(key);
      tasks.push(
        this.o.pacer
          .run(i.exchange, () => this.#sync(i, key))
          .catch((err: Error) => this.#failed(i.exchange, err))
          .finally(() => this.#inFlight.delete(key)),
      );
    }
    await Promise.all(tasks);
  }

  async #sync(i: InstrumentInfo, key: string): Promise<void> {
    const { from, before } = candleRange(
      this.#latest.get(key),
      this.#now(),
      this.o.backfillHours,
      this.o.syncMinutes,
    );
    const need = Math.ceil((before - from) / MINUTE);
    if (need <= 0) return;
    const byTime = new Map<number, Candle>();
    let end = before;
    // Newest page first, then older pages until `from` is reached.
    for (let page = 0; page < Math.ceil(need / SMALLEST_PAGE) + 1; page++) {
      const limit = Math.min(MAX_KLINES_PER_REQUEST, Math.ceil((end - from) / MINUTE));
      if (limit <= 0) break;
      const got = await this.o.source.fetch(i.exchange, i.symbol, '1m', {
        limit,
        before: end,
        contractSize: i.contractSize,
      });
      for (const c of got) if (c.openTime >= from && c.openTime < before) byTime.set(c.openTime, c);
      if (got.length === 0 || got[0]!.openTime <= from) break;
      end = got[0]!.openTime;
    }
    const candles = [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
    if (candles.length > 0) {
      await this.o.store.insert(
        i.exchange,
        i.symbol,
        candles.map((c) => toStored(i.exchange, c)),
      );
      this.#latest.set(key, candles[candles.length - 1]!.openTime);
    }
    if (this.#failures.delete(i.exchange))
      this.#log.info({ exchange: i.exchange }, 'candle requests work again');
  }

  #failed(exchange: ExchangeId, err: Error): void {
    const n = (this.#failures.get(exchange) ?? 0) + 1;
    this.#failures.set(exchange, n);
    if (n === 1) this.#log.warn({ exchange, err: err.message }, 'candle request failed');
  }
}

/** `market` picks the table: spot candles are stored apart (same symbols as the perpetuals). */
export function prismaCandleStore(prisma: PrismaClient, market: MarketKind = 'perp'): CandleStore {
  // Both models have the same columns, but Prisma types each delegate on its own.
  const table =
    market === 'spot' ? (prisma.spotCandle1m as unknown as typeof prisma.candle1m) : prisma.candle1m;
  return {
    async latest() {
      // Only recent partitions matter: older instruments refill at most CANDLE_BACKFILL_HOURS.
      const rows = await table.groupBy({
        by: ['exchange', 'symbol'],
        where: { openTime: { gte: new Date(Date.now() - 7 * 86_400_000) } },
        _max: { openTime: true },
      });
      return new Map(
        rows
          .filter((r) => r._max.openTime !== null)
          .map((r) => [instrumentKey(r.exchange, r.symbol), r._max.openTime!.getTime()] as const),
      );
    },
    async insert(exchange, symbol, candles) {
      const { count } = await table.createMany({
        data: candles.map((c) => ({ exchange, symbol, ...c, openTime: new Date(c.openTime) })),
        skipDuplicates: true,
      });
      return count;
    },
  };
}
