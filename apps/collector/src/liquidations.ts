import type {
  ConnectorHealth,
  ExchangeId,
  InstrumentInfo,
  LiquidationEvent,
  Logger,
  UniverseInfo,
} from '@mip/core';

const MINUTE = 60_000;
const PURGE_EVERY_MS = 3_600_000;
/**
 * A minute counts as covered only if the feed was connected at (nearly) every 1 s sample of it.
 * A collector that started or stopped mid-minute, or a connection that dropped, leaves it out.
 */
export const MIN_SAMPLES_PER_MINUTE = 50;

export interface LiquidationRow {
  ts: Date;
  exchange: string;
  symbol: string;
  asset: string;
  side: string;
  price: number;
  size: number;
  notional: number;
  quote: string;
}

/** The slice of the Prisma client the recorder needs; keeps it testable without a database. */
export interface LiquidationStore {
  liquidation: {
    createMany(args: { data: LiquidationRow[] }): Promise<unknown>;
    deleteMany(args: { where: { ts: { lt: Date } } }): Promise<{ count: number }>;
  };
  liquidationFeedMinute: {
    createMany(args: { data: { exchange: string; ts: Date }[]; skipDuplicates: boolean }): Promise<unknown>;
    deleteMany(args: { where: { ts: { lt: Date } } }): Promise<{ count: number }>;
  };
}

/** Universe asset and unit conversion for one tracked instrument. */
export interface InstrumentRef {
  asset: string;
  multiplier: number;
  quote: string;
}

/** `exchange:symbol` → universe asset, multiplier and quote, for the tracked instruments. */
export function instrumentRefs(
  universe: UniverseInfo,
  instruments: Map<ExchangeId, InstrumentInfo[]>,
): Map<string, InstrumentRef> {
  const info = new Map<string, InstrumentInfo>();
  for (const [ex, list] of instruments) for (const i of list) info.set(`${ex}:${i.symbol}`, i);
  const out = new Map<string, InstrumentRef>();
  for (const a of universe.assets)
    for (const inst of a.instruments) {
      const key = `${inst.exchange}:${inst.symbol}`;
      const i = info.get(key);
      if (i) out.set(key, { asset: a.symbol, multiplier: i.multiplier, quote: i.quote });
    }
  return out;
}

/** A reported liquidation as a database row: price and size per asset unit (multiplier applied). */
export function liquidationRow(e: LiquidationEvent, ref: InstrumentRef): LiquidationRow {
  return {
    ts: new Date(e.ts),
    exchange: e.exchange,
    symbol: e.symbol,
    asset: ref.asset,
    side: e.side,
    price: e.price / ref.multiplier,
    size: e.size * ref.multiplier,
    notional: e.notional,
    quote: ref.quote,
  };
}

export interface LiquidationRecorderOptions {
  /** Exchanges that publish liquidations and are enabled; only these get coverage minutes. */
  feeds: readonly ExchangeId[];
  retentionDays: number;
  flushIntervalMs?: number;
  /** Rows kept in memory while the database is unreachable; the oldest are dropped beyond this. */
  maxBuffered?: number;
  now?: () => number;
}

/**
 * Stores reported liquidations of tracked instruments in batches, and records per exchange the
 * minutes in which its feed was connected throughout (from the 1 s health samples), so totals
 * can say how much of a window they cover.
 */
export class LiquidationRecorder {
  readonly #store: LiquidationStore;
  readonly #log: Logger;
  readonly #feeds: readonly ExchangeId[];
  readonly #retentionMs: number;
  readonly #maxBuffered: number;
  readonly #now: () => number;
  readonly #flushMs: number;
  #refs = new Map<string, InstrumentRef>();
  #rows: LiquidationRow[] = [];
  #minutes: { exchange: string; ts: Date }[] = [];
  #minute: number | null = null;
  #samples = new Map<ExchangeId, { count: number; ok: boolean }>();
  #timer: NodeJS.Timeout | null = null;
  #flushing: Promise<void> | null = null;
  #lastPurge = 0;
  #failing = false;
  #dropped = 0;
  #recorded = 0;
  #unmapped = 0;

  constructor(store: LiquidationStore, logger: Logger, options: LiquidationRecorderOptions) {
    this.#store = store;
    this.#log = logger.child({ component: 'liquidations' });
    this.#feeds = options.feeds;
    this.#retentionMs = options.retentionDays * 86_400_000;
    this.#maxBuffered = options.maxBuffered ?? 20_000;
    this.#now = options.now ?? Date.now;
    this.#flushMs = options.flushIntervalMs ?? 2_000;
  }

  start(): void {
    this.#timer = setInterval(() => void this.flush(), this.#flushMs);
  }

  setInstruments(refs: Map<string, InstrumentRef>): void {
    this.#refs = refs;
  }

  /** A liquidation from a connector. Instruments outside the universe mapping are ignored. */
  push(e: LiquidationEvent): void {
    const ref = this.#refs.get(`${e.exchange}:${e.symbol}`);
    if (!ref) {
      this.#unmapped++;
      return;
    }
    this.#rows.push(liquidationRow(e, ref));
    this.#trim();
  }

  /** Called on every 1 s publish tick with the connectors' health. */
  sample(health: readonly ConnectorHealth[], now = this.#now()): void {
    const minute = Math.floor(now / MINUTE) * MINUTE;
    if (this.#minute !== minute) {
      if (this.#minute !== null) {
        for (const [exchange, s] of this.#samples)
          if (s.ok && s.count >= MIN_SAMPLES_PER_MINUTE)
            this.#minutes.push({ exchange, ts: new Date(this.#minute) });
      }
      this.#minute = minute;
      this.#samples = new Map();
    }
    for (const ex of this.#feeds) {
      const ok = health.find((h) => h.exchange === ex)?.state === 'ok';
      const s = this.#samples.get(ex) ?? { count: 0, ok: true };
      s.count++;
      s.ok &&= ok;
      this.#samples.set(ex, s);
    }
  }

  async flush(): Promise<void> {
    if (this.#flushing) return this.#flushing;
    if (this.#rows.length === 0 && this.#minutes.length === 0) return this.#maybePurge();
    const rows = this.#rows;
    const minutes = this.#minutes;
    this.#rows = [];
    this.#minutes = [];
    this.#flushing = (async () => {
      try {
        if (rows.length > 0) await this.#store.liquidation.createMany({ data: rows });
        if (minutes.length > 0)
          await this.#store.liquidationFeedMinute.createMany({ data: minutes, skipDuplicates: true });
        this.#recorded += rows.length;
        if (this.#failing) {
          this.#failing = false;
          this.#log.info({ dropped: this.#dropped }, 'writing liquidations works again');
          this.#dropped = 0;
        }
      } catch (err) {
        // Log once per outage, keep the batch for the next attempt.
        if (!this.#failing)
          this.#log.error(
            { err: (err as Error).message, rows: rows.length },
            'writing liquidations failed; will retry',
          );
        this.#failing = true;
        this.#rows = [...rows, ...this.#rows];
        this.#minutes = [...minutes, ...this.#minutes];
        this.#trim();
      } finally {
        this.#flushing = null;
      }
      await this.#maybePurge();
    })();
    return this.#flushing;
  }

  async #maybePurge(): Promise<void> {
    const now = this.#now();
    if (now - this.#lastPurge < PURGE_EVERY_MS) return;
    this.#lastPurge = now;
    const where = { ts: { lt: new Date(now - this.#retentionMs) } };
    try {
      const { count } = await this.#store.liquidation.deleteMany({ where });
      await this.#store.liquidationFeedMinute.deleteMany({ where });
      if (count > 0) this.#log.info({ deleted: count }, 'old liquidations deleted');
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'deleting old liquidations failed');
    }
  }

  #trim(): void {
    const overflow = this.#rows.length - this.#maxBuffered;
    if (overflow > 0) {
      this.#rows.splice(0, overflow);
      this.#dropped += overflow;
    }
  }

  stats(): { recorded: number; pending: number; unmapped: number; dropped: number } {
    return {
      recorded: this.#recorded,
      pending: this.#rows.length,
      unmapped: this.#unmapped,
      dropped: this.#dropped,
    };
  }

  async close(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    await this.flush();
  }
}
