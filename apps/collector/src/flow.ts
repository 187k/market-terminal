import type { ConnectorHealth, ExchangeId, Logger, TradeEvent } from '@mip/core';
import { MIN_SAMPLES_PER_MINUTE } from './liquidations.js';

const MINUTE = 60_000;
/**
 * The first trade of an instrument older than this at receipt is a replay: Hyperliquid (and other
 * venues) send recent trades again when a subscription starts or a connection reconnects
 * (observed 2026-12-10: 32 old MNT trades landed in the first recorded minute).
 */
export const FLOW_REPLAY_MS = 30_000;
/**
 * A minute counts only while the exchange's measured feed delay (median over the last minute) stays
 * at or below this. An open socket that delivers nothing (seen during a DNS outage on 2026-12-10:
 * Bybit fell from 14,444 trades a minute to 174 with every connection "open"), or a collector that
 * is minutes behind, would otherwise store quiet or shifted minutes.
 */
export const FLOW_MAX_LATENCY_MS = 5_000;

/** One instrument in one minute (`trade_flow_1m`). */
export interface FlowRow {
  exchange: string;
  symbol: string;
  openTime: Date;
  volume: number;
  buyVolume: number;
  trades: number;
  high: number | null;
  low: number | null;
}

/** The slice of the Prisma client the recorder needs. */
export interface FlowStore {
  tradeFlow1m: {
    createMany(args: { data: FlowRow[]; skipDuplicates: boolean }): Promise<unknown>;
  };
}

interface Acc {
  volume: number;
  buy: number;
  trades: number;
  high: number;
  low: number;
}

export interface TradeFlowOptions {
  /** Tracked symbols of an exchange right now (only these get rows). */
  tracked: (exchange: ExchangeId) => readonly string[];
  /** Exchanges whose trades are subscribed (every connector with a trade stream). */
  exchanges: readonly ExchangeId[];
  /** Feed delay above which a sample does not count as connected (default FLOW_MAX_LATENCY_MS). */
  maxLatencyMs?: number;
  maxBuffered?: number;
  now?: () => number;
}

/**
 * Stage 7, Phase 3 (task 3.6): adds up every public trade per instrument and minute before the
 * trade stream's size filter: volume, taker-buy volume, trade count, high and low. Minutes are
 * bucketed by local receive time, so a feed's delay never moves a trade into an already written
 * minute. A sample counts as connected only when the connections are open and the feed delay is at
 * most FLOW_MAX_LATENCY_MS. Trades the exchange sends again on subscribe or reconnect (older than the newest one seen,
 * or older than FLOW_REPLAY_MS for the first one) are skipped. A minute is stored only when the exchange's connections were open at (nearly) every 1 s
 * health sample of it; then an instrument without trades gets a row with zero volume (a quiet
 * minute is data). A minute with a dropped feed, or before the collector started, has no row at
 * all, so sums over it are reported as incomplete instead of looking quiet.
 */
export class TradeFlowRecorder {
  readonly #log: Logger;
  readonly #o: TradeFlowOptions;
  readonly #now: () => number;
  readonly #maxBuffered: number;
  #minute: number | null = null;
  #acc = new Map<string, Acc>();
  #samples = new Map<ExchangeId, { count: number; ok: boolean }>();
  #rows: FlowRow[] = [];
  #flushing: Promise<void> | null = null;
  #failing = false;
  #written = 0;
  #replayed = 0;
  /** Newest exchange trade time seen per instrument: older trades are replays, not new volume. */
  readonly #lastTs = new Map<string, number>();

  constructor(
    private readonly store: FlowStore,
    logger: Logger,
    options: TradeFlowOptions,
  ) {
    this.#log = logger.child({ component: 'trade-flow' });
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#maxBuffered = options.maxBuffered ?? 50_000;
  }

  get written(): number {
    return this.#written;
  }

  /** Trades skipped as replays (sent again on subscribe or reconnect). */
  get replayed(): number {
    return this.#replayed;
  }

  push(t: TradeEvent, receivedAt = this.#now()): void {
    this.#roll(receivedAt);
    if (!(t.size > 0) || !(t.price > 0)) return;
    const key = `${t.exchange}|${t.symbol}`;
    const last = this.#lastTs.get(key);
    if (last === undefined ? receivedAt - t.ts > FLOW_REPLAY_MS : t.ts < last) {
      this.#replayed++;
      return;
    }
    if (last === undefined || t.ts > last) this.#lastTs.set(key, t.ts);
    const a = this.#acc.get(key);
    if (!a) {
      this.#acc.set(key, {
        volume: t.size,
        buy: t.side === 'buy' ? t.size : 0,
        trades: 1,
        high: t.price,
        low: t.price,
      });
      return;
    }
    a.volume += t.size;
    if (t.side === 'buy') a.buy += t.size;
    a.trades++;
    if (t.price > a.high) a.high = t.price;
    if (t.price < a.low) a.low = t.price;
  }

  /** Called on every 1 s publish tick with the connectors' health. */
  sample(health: readonly ConnectorHealth[], now = this.#now()): void {
    this.#roll(now);
    const maxLatency = this.#o.maxLatencyMs ?? FLOW_MAX_LATENCY_MS;
    for (const ex of this.#o.exchanges) {
      const h = health.find((x) => x.exchange === ex);
      const latency = h?.data?.latencyMs;
      // No delay figure (no timestamped messages) or a large one: the feed is not delivering on time.
      const ok = h?.state === 'ok' && typeof latency === 'number' && latency <= maxLatency;
      const s = this.#samples.get(ex) ?? { count: 0, ok: true };
      s.count++;
      s.ok &&= ok;
      this.#samples.set(ex, s);
    }
  }

  /** Closes the minute when `now` is past it: covered exchanges become rows. */
  #roll(now: number): void {
    const minute = Math.floor(now / MINUTE) * MINUTE;
    if (this.#minute === minute) return;
    if (this.#minute !== null) {
      const openTime = new Date(this.#minute);
      for (const [ex, s] of this.#samples) {
        if (!s.ok || s.count < MIN_SAMPLES_PER_MINUTE) continue;
        for (const symbol of this.#o.tracked(ex)) {
          const a = this.#acc.get(`${ex}|${symbol}`);
          this.#rows.push({
            exchange: ex,
            symbol,
            openTime,
            volume: a?.volume ?? 0,
            buyVolume: a?.buy ?? 0,
            trades: a?.trades ?? 0,
            high: a?.high ?? null,
            low: a?.low ?? null,
          });
        }
      }
      if (this.#rows.length > this.#maxBuffered) this.#rows.splice(0, this.#rows.length - this.#maxBuffered);
    }
    this.#minute = minute;
    this.#acc = new Map();
    this.#samples = new Map();
  }

  async flush(): Promise<void> {
    if (this.#flushing) return this.#flushing;
    if (this.#rows.length === 0) return;
    const rows = this.#rows;
    this.#rows = [];
    this.#flushing = (async () => {
      try {
        await this.store.tradeFlow1m.createMany({ data: rows, skipDuplicates: true });
        this.#written += rows.length;
        if (this.#failing) this.#log.info('writing trade flow works again');
        this.#failing = false;
      } catch (err) {
        if (!this.#failing)
          this.#log.error({ err: (err as Error).message, rows: rows.length }, 'writing trade flow failed');
        this.#failing = true;
        this.#rows = [...rows, ...this.#rows].slice(-this.#maxBuffered);
      } finally {
        this.#flushing = null;
      }
    })();
    return this.#flushing;
  }
}
