import type { LongShortKind } from '@mip/core';
import type { PrismaClient } from '@mip/db';

export interface LongShortPointRow {
  exchange: string;
  symbol: string;
  kind: LongShortKind;
  ts: number;
  ratio: number;
  longShare: number;
}

export interface LongShortSource {
  /** One point per instrument, kind and hour since `since` (the last of the hour), plus every point since `recentSince`. */
  load(since: number, recentSince: number): Promise<LongShortPointRow[]>;
}

/**
 * Stage 7, Phase 3 (Bot 12): stored long/short ratios per instrument and kind: hourly points over
 * the baseline period (5-minute points are strongly autocorrelated, so hourly ones carry the same
 * information at a twelfth of the memory) and the newest point. Re-read every few minutes.
 */
export class LongShortBook {
  #by = new Map<string, LongShortPointRow[]>();
  #loadedAt = 0;

  constructor(private readonly source: LongShortSource) {}

  get loadedAt(): number {
    return this.#loadedAt;
  }

  async refresh(now: number, days: number): Promise<number> {
    const rows = await this.source.load(now - days * 86_400_000, now - 2 * 3_600_000);
    const next = new Map<string, LongShortPointRow[]>();
    for (const r of rows) {
      const k = `${r.exchange}:${r.symbol}:${r.kind}`;
      const list = next.get(k) ?? [];
      list.push(r);
      next.set(k, list);
    }
    for (const list of next.values()) {
      list.sort((a, b) => a.ts - b.ts);
      // Hourly history and the recent points overlap; keep one point per hour except the newest.
      const out: LongShortPointRow[] = [];
      for (let i = 0; i < list.length; i++) {
        const p = list[i]!;
        const isLast = i === list.length - 1;
        const prev = out[out.length - 1];
        if (!isLast && prev && Math.floor(prev.ts / 3_600_000) === Math.floor(p.ts / 3_600_000))
          out[out.length - 1] = p;
        else if (!prev || p.ts > prev.ts) out.push(p);
      }
      list.splice(0, list.length, ...out);
    }
    this.#by = next;
    this.#loadedAt = now;
    return rows.length;
  }

  /** Points of one instrument and kind, oldest first (hourly, the newest exact). */
  series(exchange: string, symbol: string, kind: LongShortKind): readonly LongShortPointRow[] {
    return this.#by.get(`${exchange}:${symbol}:${kind}`) ?? [];
  }
}

export function prismaLongShortSource(prisma: PrismaClient): LongShortSource {
  return {
    async load(since, recentSince) {
      const rows = await prisma.$queryRaw<
        { exchange: string; symbol: string; kind: string; ts: Date; ratio: number; longShare: number }[]
      >`
        SELECT DISTINCT ON ("exchange", "symbol", "kind", date_trunc('hour', "ts"))
          "exchange", "symbol", "kind", "ts", "ratio", "longShare"
        FROM "long_short_ratios" WHERE "ts" >= ${new Date(since)}
        ORDER BY "exchange", "symbol", "kind", date_trunc('hour', "ts"), "ts" DESC`;
      const recent = await prisma.longShortRatio.findMany({ where: { ts: { gte: new Date(recentSince) } } });
      return [...rows, ...recent].map((r) => ({
        exchange: r.exchange,
        symbol: r.symbol,
        kind: r.kind as LongShortKind,
        ts: r.ts.getTime(),
        ratio: r.ratio,
        longShare: r.longShare,
      }));
    },
  };
}
