import type { FlowMinute } from '@mip/analytics';
import type { PrismaClient } from '@mip/db';

/** Rows of `trade_flow_1m` with openTime > `after`, oldest first. */
export interface FlowSource {
  since(after: number): Promise<({ exchange: string; symbol: string } & FlowMinute)[]>;
}

/**
 * Stage 7, Phase 3: the recent per-minute trade flow of every instrument (the collector's
 * `trade_flow_1m`), in memory for window sums and CVD. Loaded at start, topped up every few
 * seconds; a minute appears about a minute after it ends. Missing minutes stay missing.
 */
export class FlowBook {
  #by = new Map<string, FlowMinute[]>();
  #last = 0;
  #loaded = false;

  constructor(
    private readonly source: FlowSource,
    private readonly keepMs: number,
  ) {}

  get loaded(): boolean {
    return this.#loaded;
  }

  async refresh(now: number): Promise<number> {
    // Re-read the last minute too: a retried write may land late; duplicates are skipped below.
    const after = this.#last ? this.#last - 60_000 : now - this.keepMs;
    const rows = await this.source.since(after);
    for (const r of rows) {
      const key = `${r.exchange}:${r.symbol}`;
      const list = this.#by.get(key) ?? [];
      const prev = list[list.length - 1];
      if (prev && r.openTime <= prev.openTime) {
        if (!list.some((m) => m.openTime === r.openTime)) {
          list.push(r);
          list.sort((a, b) => a.openTime - b.openTime);
        }
      } else
        list.push({
          openTime: r.openTime,
          volume: r.volume,
          buyVolume: r.buyVolume,
          trades: r.trades,
          high: r.high,
          low: r.low,
        });
      this.#by.set(key, list);
      if (r.openTime > this.#last) this.#last = r.openTime;
    }
    const cutoff = now - this.keepMs;
    for (const [key, list] of this.#by) {
      const i = list.findIndex((m) => m.openTime >= cutoff);
      if (i === -1) this.#by.delete(key);
      else if (i > 0) list.splice(0, i);
    }
    this.#loaded = true;
    return rows.length;
  }

  minutes(exchange: string, symbol: string): readonly FlowMinute[] {
    return this.#by.get(`${exchange}:${symbol}`) ?? [];
  }

  /** Newest minute stored for any instrument (0 = none): how current the flow is. */
  get newest(): number {
    return this.#last;
  }
}

export function prismaFlowSource(prisma: PrismaClient): FlowSource {
  return {
    async since(after) {
      const rows = await prisma.tradeFlow1m.findMany({
        where: { openTime: { gt: new Date(after) } },
        orderBy: { openTime: 'asc' },
      });
      return rows.map((r) => ({
        exchange: r.exchange,
        symbol: r.symbol,
        openTime: r.openTime.getTime(),
        volume: r.volume,
        buyVolume: r.buyVolume,
        trades: r.trades,
        high: r.high,
        low: r.low,
      }));
    },
  };
}
