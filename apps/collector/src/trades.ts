import { appendTrades, writeTradeFilter, type Redis, type StoredTradeFilter } from '@mip/bus';
import type { ExchangeId, Logger, TradeEvent } from '@mip/core';
import { tradeNotionalFilter } from '@mip/analytics';
import { isZeroHash } from '@mip/connectors';

const FLUSH_MS = 250;
const MAX_BUFFERED = 20_000;
/** Thresholds follow the 24 h turnover, which moves slowly: recomputed once a minute. */
const THRESHOLD_TTL_MS = 60_000;

export interface TradeFilterOptions {
  floorUsd: number;
  turnoverShare: number;
  capUsd: number;
}

/**
 * Forwards public trades to the engine through a Redis Stream in small batches. Each instrument
 * has its own size filter (Stage 7, 2D): a share of its 24 h turnover between a floor and a cap,
 * so small coins keep their small trades and large coins do not flood the stream. Hyperliquid
 * TWAP slices (zero hash) are always kept because they identify exchange-confirmed TWAP orders.
 */
export class TradeForwarder {
  #buffer: TradeEvent[] = [];
  #timer: NodeJS.Timeout | null = null;
  #forwarded = 0;
  #dropped = 0;
  readonly #thresholds = new Map<string, { usd: number; at: number }>();
  readonly #log: Logger;

  constructor(
    private readonly redis: Redis,
    private readonly filter: TradeFilterOptions,
    private readonly turnover: (exchange: ExchangeId, symbol: string) => number | null,
    logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.#log = logger.child({ component: 'trades' });
  }

  /** The instrument's current threshold, USD. */
  threshold(exchange: ExchangeId, symbol: string): number {
    const key = `${exchange}:${symbol}`;
    const now = this.now();
    const hit = this.#thresholds.get(key);
    if (hit && now - hit.at < THRESHOLD_TTL_MS) return hit.usd;
    const usd = tradeNotionalFilter(this.turnover(exchange, symbol), this.filter);
    this.#thresholds.set(key, { usd, at: now });
    return usd;
  }

  push(t: TradeEvent): void {
    if (t.price * t.size < this.threshold(t.exchange, t.symbol) && !isZeroHash(t.hash)) {
      this.#dropped++;
      return;
    }
    this.#buffer.push(t);
    if (this.#buffer.length > MAX_BUFFERED) this.#buffer.splice(0, this.#buffer.length - MAX_BUFFERED);
  }

  start(): void {
    this.#timer = setInterval(() => void this.flush(), FLUSH_MS);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    await this.flush();
  }

  async flush(): Promise<void> {
    if (this.#buffer.length === 0) return;
    const batch = this.#buffer;
    this.#buffer = [];
    try {
      await appendTrades(this.redis, batch);
      this.#forwarded += batch.length;
    } catch (err) {
      this.#buffer = [...batch, ...this.#buffer].slice(-MAX_BUFFERED);
      this.#log.warn(
        { err: (err as Error).message, buffered: this.#buffer.length },
        'forwarding trades failed',
      );
    }
  }

  /** Publishes the thresholds of the given instruments, so the engine and API can name them. */
  async publishFilter(
    instruments: readonly { exchange: ExchangeId; symbol: string }[],
  ): Promise<StoredTradeFilter> {
    const value: StoredTradeFilter = {
      floorUsd: this.filter.floorUsd,
      capUsd: this.filter.capUsd,
      turnoverShare: this.filter.turnoverShare,
      thresholds: Object.fromEntries(
        instruments.map((i) => [`${i.exchange}:${i.symbol}`, this.threshold(i.exchange, i.symbol)]),
      ),
      ts: this.now(),
    };
    await writeTradeFilter(this.redis, value);
    return value;
  }

  stats(): { forwarded: number; dropped: number } {
    return { forwarded: this.#forwarded, dropped: this.#dropped };
  }
}
