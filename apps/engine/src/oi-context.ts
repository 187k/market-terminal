import type { TradeBuffer } from '@mip/bus';
import type { ExchangeId, LiquidationFeedInfo } from '@mip/core';
import { Prisma, type PrismaClient } from '@mip/db';
import type { OiContextSource } from './scanners/open-interest.js';

/**
 * Context for Open Interest messages (Stage 7, Phase 2A): candle volume (Phase 1C storage),
 * reported liquidations with the feed's connected minutes, and the trade buffer for CVD.
 * Queried only for the scanner's candidates, a handful per 30 s evaluation.
 */
export function prismaOiContext(
  prisma: PrismaClient,
  trades: TradeBuffer,
  tradeWindowMs: () => number,
  feeds: Readonly<Record<ExchangeId, LiquidationFeedInfo>>,
  minTradeUsd: (exchange: string, symbol: string) => number,
): OiContextSource {
  return {
    async candleVolume(exchange, symbol, from, to) {
      const [r] = await prisma.$queryRaw<
        { volume: number | null; minutes: number; known: number; last: Date | null }[]
      >(Prisma.sql`
        SELECT sum("volume") AS volume, count(*)::int AS minutes, count("volume")::int AS known,
          max("openTime") AS last
        FROM "candles_1m"
        WHERE "exchange" = ${exchange} AND "symbol" = ${symbol}
          AND "openTime" >= ${new Date(from)} AND "openTime" < ${new Date(to)}`);
      if (!r || r.minutes === 0) return { volume: null, minutes: 0, lastOpenTime: null };
      return {
        // A minute without a volume (unknown unit) makes the sum unknown.
        volume: r.known === r.minutes && r.volume !== null ? Number(r.volume) : null,
        minutes: Number(r.minutes),
        lastOpenTime: r.last?.getTime() ?? null,
      };
    },
    async liquidations(exchange, symbol, from, to) {
      const coverage = feeds[exchange as ExchangeId]?.coverage ?? 'none';
      if (coverage === 'none') return { feed: 'none' };
      const range = { gte: new Date(from), lt: new Date(to) };
      const [bySide, covered] = await Promise.all([
        prisma.liquidation.groupBy({
          by: ['side'],
          where: { exchange, symbol, ts: range },
          _sum: { notional: true },
          _count: { _all: true },
        }),
        prisma.liquidationFeedMinute.count({ where: { exchange, ts: range } }),
      ]);
      const sum = (side: string) => bySide.find((r) => r.side === side)?._sum.notional ?? 0;
      return {
        feed: coverage,
        longUsd: sum('long'),
        shortUsd: sum('short'),
        count: bySide.reduce((n, r) => n + r._count._all, 0),
        coveredMinutes: covered,
      };
    },
    trades: (exchange, symbol) => trades.get(exchange, symbol),
    tradeWindowMs,
    minTradeUsd,
  };
}
