import type { PrismaClient } from '@mip/db';

/** One per-minute snapshot of an instrument (fresh values only; null = was not fresh). */
export interface HistoryPoint {
  ts: number;
  mark: number | null;
  last: number | null;
  openInterest: number | null;
  fundingRate: number | null;
  fundingInterval: number | null;
  nextFundingTime: number | null;
}

export interface HistoryRow extends HistoryPoint {
  exchange: string;
  symbol: string;
}

export interface HistorySource {
  /** Rows with ts > `afterTs`, oldest first; only one exchange's when `exchange` is given. */
  since(afterTs: number, exchange?: string): Promise<HistoryRow[]>;
}

export function prismaHistorySource(prisma: PrismaClient): HistorySource {
  return {
    async since(afterTs, exchange) {
      const rows = await prisma.marketSnapshot.findMany({
        where: { ts: { gt: new Date(afterTs) }, ...(exchange ? { exchange } : {}) },
        orderBy: { ts: 'asc' },
        select: {
          ts: true,
          exchange: true,
          symbol: true,
          mark: true,
          last: true,
          openInterest: true,
          fundingRate: true,
          fundingInterval: true,
          nextFundingTime: true,
        },
      });
      return rows.map((r) => ({
        ...r,
        ts: r.ts.getTime(),
        nextFundingTime: r.nextFundingTime?.getTime() ?? null,
      }));
    },
  };
}

const toPoint = (r: HistoryRow): HistoryPoint => ({
  ts: r.ts,
  mark: r.mark,
  last: r.last,
  openInterest: r.openInterest,
  fundingRate: r.fundingRate,
  fundingInterval: r.fundingInterval,
  nextFundingTime: r.nextFundingTime,
});

/**
 * The last `windowMs` of per-minute snapshots, in memory, per instrument. Loaded from the
 * database at start-up (so windows survive restarts) and topped up with new rows. When the
 * collector backfills an exchange's open-interest history (Phase 1C), that exchange is reloaded.
 */
export class SnapshotHistory {
  #series = new Map<string, HistoryPoint[]>();
  #lastTs = 0;
  /** Oldest point per exchange: how far back its history reaches. */
  readonly #firstTs = new Map<string, number>();

  constructor(
    private readonly source: HistorySource,
    private readonly windowMs: number,
  ) {}

  /** Loads (first call) or appends new snapshots; drops points older than the window. */
  async refresh(now: number): Promise<number> {
    const rows = await this.source.since(this.#lastTs || now - this.windowMs);
    for (const r of rows) {
      const key = `${r.exchange}:${r.symbol}`;
      const list = this.#series.get(key) ?? [];
      list.push(toPoint(r));
      this.#series.set(key, list);
      if (r.ts > this.#lastTs) this.#lastTs = r.ts;
      this.#noteFirst(r.exchange, r.ts);
    }
    this.#trim(now);
    return rows.length;
  }

  /**
   * Re-reads one exchange's whole window: backfilled rows are older than the newest row already
   * loaded, so `refresh` would never see them. The series are swapped in one step.
   */
  async reloadExchange(exchange: string, now: number): Promise<number> {
    const rows = await this.source.since(now - this.windowMs, exchange);
    const fresh = new Map<string, HistoryPoint[]>();
    for (const r of rows) {
      if (r.ts > this.#lastTs) continue; // newer rows arrive through refresh()
      const key = `${r.exchange}:${r.symbol}`;
      const list = fresh.get(key) ?? [];
      list.push(toPoint(r));
      fresh.set(key, list);
    }
    const series = new Map([...this.#series].filter(([key]) => !key.startsWith(`${exchange}:`)));
    for (const [key, list] of fresh) series.set(key, list);
    this.#series = series;
    this.#firstTs.delete(exchange);
    for (const list of fresh.values()) if (list.length > 0) this.#noteFirst(exchange, list[0]!.ts);
    this.#trim(now);
    return rows.length;
  }

  series(exchange: string, symbol: string): HistoryPoint[] {
    return this.#series.get(`${exchange}:${symbol}`) ?? [];
  }

  /** How far back the history reaches (0 if empty): for one exchange, or the longest of all. */
  coverageMs(now: number, exchange?: string): number {
    const first =
      exchange === undefined
        ? Math.min(...this.#firstTs.values())
        : (this.#firstTs.get(exchange) ?? Number.POSITIVE_INFINITY);
    return Number.isFinite(first) ? now - first : 0;
  }

  #noteFirst(exchange: string, ts: number): void {
    const cur = this.#firstTs.get(exchange);
    if (cur === undefined || ts < cur) this.#firstTs.set(exchange, ts);
  }

  #trim(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [key, list] of this.#series) {
      const i = list.findIndex((p) => p.ts >= cutoff);
      if (i === -1) this.#series.delete(key);
      else if (i > 0) list.splice(0, i);
    }
    for (const [ex, ts] of this.#firstTs) if (ts < cutoff) this.#firstTs.set(ex, cutoff);
  }
}
