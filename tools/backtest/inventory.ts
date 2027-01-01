// What is really stored, day by day: the first thing the backtest prints, because it decides which
// strategies can be judged at all.
import type { PrismaClient } from '@mip/db';

export interface DayRow {
  kind: string;
  day: string;
  minutes: number;
  instruments: number;
  exchanges: number;
}

/** A run of minutes with complete market snapshots (prices, book tops, open interest, funding). */
export interface Session {
  from: number;
  to: number;
  minutes: number;
}

const MINUTE = 60_000;

export async function dataByDay(prisma: PrismaClient): Promise<DayRow[]> {
  const rows = await prisma.$queryRaw<
    { kind: string; day: string; minutes: bigint; instruments: bigint; exchanges: bigint }[]
  >`
    SELECT 'candles' AS kind, to_char("openTime" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      count(DISTINCT "openTime") AS minutes, count(DISTINCT ("exchange", "symbol")) AS instruments,
      count(DISTINCT "exchange") AS exchanges
    FROM "candles_1m" GROUP BY 2
    UNION ALL
    SELECT 'full snapshots', to_char("ts" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), count(DISTINCT "ts"),
      count(DISTINCT ("exchange", "symbol")), count(DISTINCT "exchange")
    FROM "market_snapshots" WHERE "last" IS NOT NULL GROUP BY 2
    UNION ALL
    SELECT 'open interest (5 min)', to_char("ts" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), count(DISTINCT "ts"),
      count(DISTINCT ("exchange", "symbol")), count(DISTINCT "exchange")
    FROM "market_bars" WHERE "resolution" = 5 AND "openInterest" IS NOT NULL GROUP BY 2
    UNION ALL
    SELECT 'trade flow', to_char("openTime" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), count(DISTINCT "openTime"),
      count(DISTINCT ("exchange", "symbol")), count(DISTINCT "exchange")
    FROM "trade_flow_1m" GROUP BY 2
    UNION ALL
    SELECT 'liquidation feed', to_char("ts" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), count(DISTINCT "ts"), 0,
      count(DISTINCT "exchange")
    FROM "liquidation_feed_minutes" GROUP BY 2
    UNION ALL
    SELECT 'funding settlements', to_char("ts" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), count(DISTINCT "ts"),
      count(DISTINCT ("exchange", "symbol")), count(DISTINCT "exchange")
    FROM "funding_settlements" GROUP BY 2
    ORDER BY 1, 2`;
  return rows.map((r) => ({
    kind: r.kind,
    day: r.day,
    minutes: Number(r.minutes),
    instruments: Number(r.instruments),
    exchanges: Number(r.exchanges),
  }));
}

/** Groups minutes into sessions; a hole longer than `maxGapMs` begins a new one. */
export function sessionsOf(minutes: readonly number[], maxGapMs = 10 * MINUTE): Session[] {
  const out: Session[] = [];
  for (const t of [...minutes].sort((a, b) => a - b)) {
    const s = out.at(-1);
    if (s && t - s.to <= maxGapMs) {
      s.to = t;
      s.minutes++;
    } else out.push({ from: t, to: t, minutes: 1 });
  }
  return out;
}

export async function snapshotMinutes(prisma: PrismaClient, from: number, to: number): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ ts: Date }[]>`
    SELECT DISTINCT "ts" FROM "market_snapshots"
    WHERE "last" IS NOT NULL AND "ts" >= ${new Date(from)} AND "ts" <= ${new Date(to)} ORDER BY 1`;
  return rows.map((r) => r.ts.getTime());
}
