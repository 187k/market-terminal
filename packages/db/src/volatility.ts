import { stdevFromMoments, type Moments } from '@mip/analytics';
import { Prisma, type PrismaClient } from './generated/prisma/client.js';

/** σ of 1-minute log returns, percent, over the last 24 h. */
export interface Volatility {
  sigmaPct: number;
  /** Consecutive-minute returns behind it. */
  minutes: number;
}

export interface VolatilitySource {
  /** 1-minute log-return moments (percent) per instrument in [from, to), consecutive minutes only. */
  moments(from: number, to: number): Promise<({ exchange: string; symbol: string } & Moments)[]>;
}

/** Below this many returns in the 24 h, σ is not reported (half a day of candles). */
export const MIN_VOLATILITY_MINUTES = 720;
const VOL_WINDOW_MS = 86_400_000;

/**
 * Stage 7, Phase 2.0: each instrument's volatility (σ of 1-minute returns over 24 h) from the
 * stored candles (Phase 1C), refreshed hourly. Used to express price moves in the coin's own units.
 */
export class VolatilityBook {
  #by = new Map<string, Volatility>();
  #at = 0;

  constructor(private readonly source: VolatilitySource) {}

  get refreshedAt(): number {
    return this.#at;
  }

  async refresh(now: number): Promise<number> {
    const rows = await this.source.moments(now - VOL_WINDOW_MS, now);
    const next = new Map<string, Volatility>();
    for (const r of rows) {
      const sigma = stdevFromMoments(r);
      if (sigma !== null && sigma > 0 && r.n >= MIN_VOLATILITY_MINUTES)
        next.set(`${r.exchange}:${r.symbol}`, { sigmaPct: sigma, minutes: r.n });
    }
    this.#by = next;
    this.#at = now;
    return next.size;
  }

  sigma(exchange: string, symbol: string): Volatility | null {
    return this.#by.get(`${exchange}:${symbol}`) ?? null;
  }
}

export function prismaVolatilitySource(prisma: PrismaClient): VolatilitySource {
  return {
    async moments(from, to) {
      const rows = await prisma.$queryRaw<
        { exchange: string; symbol: string; n: number; sum: number; sumSq: number }[]
      >(Prisma.sql`
        SELECT "exchange", "symbol", count(*)::int AS n, sum(r) AS sum, sum(r * r) AS "sumSq"
        FROM (
          SELECT "exchange", "symbol", ln("close" / lag("close") OVER w) * 100 AS r,
            "openTime" - lag("openTime") OVER w AS gap
          FROM "candles_1m" WHERE "openTime" >= ${new Date(from)} AND "openTime" < ${new Date(to)} AND "close" > 0
          WINDOW w AS (PARTITION BY "exchange", "symbol" ORDER BY "openTime")
        ) x
        WHERE gap = interval '1 minute'
        GROUP BY 1, 2`);
      return rows.map((r) => ({ ...r, n: Number(r.n), sum: Number(r.sum), sumSq: Number(r.sumSq) }));
    },
  };
}
