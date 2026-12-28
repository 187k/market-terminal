import type { Logger } from '@mip/core';
import type { PrismaClient } from './generated/prisma/client.js';

/** Settled funding rates per instrument, oldest first. */
export interface SettlementSource {
  recent(
    perInstrument: number,
    since: number,
  ): Promise<{ exchange: string; symbol: string; at: number; rate: number }[]>;
}

/** Enough for 24 settlements at the slowest (8 h) interval. */
const LOOKBACK_MS = 9 * 86_400_000;
export const SETTLEMENTS_KEPT = 24;

/**
 * Stage 7, 2C: the last settled funding rates of every instrument, from funding_settlements (the
 * collector's settlement history), for the Funding scanner's persistence score. Refreshed every
 * few minutes; the scanner never waits for it.
 */
export class SettlementBook {
  #byInstrument = new Map<string, { at: number; rate: number }[]>();
  #loadedAt = 0;
  readonly #log: Logger | undefined;

  constructor(
    private readonly source: SettlementSource,
    logger?: Logger,
  ) {
    this.#log = logger?.child({ component: 'settlements' });
  }

  async refresh(now: number): Promise<number> {
    const rows = await this.source.recent(SETTLEMENTS_KEPT, now - LOOKBACK_MS);
    const next = new Map<string, { at: number; rate: number }[]>();
    for (const r of rows) {
      const k = `${r.exchange}:${r.symbol}`;
      const list = next.get(k) ?? [];
      list.push({ at: r.at, rate: r.rate });
      next.set(k, list);
    }
    for (const list of next.values()) list.sort((a, b) => a.at - b.at);
    this.#byInstrument = next;
    this.#loadedAt = now;
    this.#log?.debug({ instruments: next.size, rows: rows.length }, 'settlements refreshed');
    return rows.length;
  }

  /** Settled rates of one instrument, oldest first; null before the first load. */
  settled(exchange: string, symbol: string): { at: number; rate: number }[] | null {
    if (this.#loadedAt === 0) return null;
    return this.#byInstrument.get(`${exchange}:${symbol}`) ?? [];
  }
}

export function prismaSettlementSource(prisma: PrismaClient): SettlementSource {
  return {
    async recent(perInstrument, since) {
      const rows = await prisma.$queryRaw<{ exchange: string; symbol: string; ts: Date; rate: number }[]>`
        SELECT "exchange", "symbol", "ts", "rate" FROM (
          SELECT *, row_number() OVER (PARTITION BY "exchange", "symbol" ORDER BY "ts" DESC) AS rn
          FROM "funding_settlements" WHERE "ts" >= ${new Date(since)}
        ) t WHERE rn <= ${perInstrument}`;
      return rows.map((r) => ({ exchange: r.exchange, symbol: r.symbol, at: r.ts.getTime(), rate: r.rate }));
    },
  };
}
