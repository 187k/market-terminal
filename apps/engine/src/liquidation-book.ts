import { liqScale, medianMad, type Baseline, type LiqEvent, type LiqSide } from '@mip/analytics';
import { Prisma, type PrismaClient } from '@mip/db';

const MINUTE = 60_000;
const BUCKET_MS = 300_000;

export interface AssetLiqEvent extends LiqEvent {
  asset: string;
  symbol: string;
}

export interface LiquidationSource {
  /** Events with id > `afterId` (or since `since` on the first call), oldest first. */
  events(afterId: bigint | null, since: number): Promise<{ id: bigint; event: AssetLiqEvent }[]>;
  /** Feed minutes (exchange, minute start) since `since`. */
  feedMinutes(since: number): Promise<{ exchange: string; ts: number }[]>;
  /**
   * 5-minute totals per asset and side since `since`, and the 5-minute buckets in which at least
   * one exchange's feed was connected throughout (a covered bucket without events is a zero).
   */
  buckets(since: number): Promise<{
    covered: number[];
    totals: { asset: string; side: LiqSide; ts: number; usd: number }[];
  }>;
}

/**
 * Stage 7, Phase 3 (Bot 6): reported liquidations in memory for rolling windows (the last hour,
 * topped up every few seconds from `liquidations`), feed coverage per exchange and minute, and each
 * coin's 5-minute totals per side over the baseline period on log10(1 + USD).
 */
export class LiquidationBook {
  #events: AssetLiqEvent[] = [];
  #lastId: bigint | null = null;
  #feed = new Map<string, Set<number>>();
  #baseline = new Map<string, Baseline | null>();
  #baselineAt = 0;
  #loaded = false;

  constructor(
    private readonly source: LiquidationSource,
    private readonly keepMs = 60 * MINUTE,
  ) {}

  get loaded(): boolean {
    return this.#loaded;
  }

  async refresh(now: number): Promise<void> {
    const rows = await this.source.events(this.#lastId, now - this.keepMs);
    for (const r of rows) {
      this.#events.push(r.event);
      this.#lastId = r.id;
    }
    const cutoff = now - this.keepMs;
    if (this.#events.length > 0 && this.#events[0]!.ts < cutoff)
      this.#events = this.#events.filter((e) => e.ts >= cutoff);
    const minutes = await this.source.feedMinutes(cutoff);
    const feed = new Map<string, Set<number>>();
    for (const m of minutes) {
      const s = feed.get(m.exchange) ?? new Set<number>();
      s.add(m.ts);
      feed.set(m.exchange, s);
    }
    this.#feed = feed;
    this.#loaded = true;
  }

  /** Re-reads the baselines (every 15 minutes is plenty: they span days). */
  async refreshBaselines(now: number, days: number): Promise<void> {
    const { covered, totals } = await this.source.buckets(now - days * 86_400_000);
    const byKey = new Map<string, Map<number, number>>();
    for (const t of totals) {
      const k = `${t.asset}|${t.side}`;
      const m = byKey.get(k) ?? new Map<number, number>();
      m.set(t.ts, (m.get(t.ts) ?? 0) + t.usd);
      byKey.set(k, m);
    }
    const next = new Map<string, Baseline | null>();
    for (const [k, m] of byKey) next.set(k, medianMad(covered.map((ts) => liqScale(m.get(ts) ?? 0))));
    this.#coveredBuckets = covered.length;
    this.#baseline = next;
    this.#baselineAt = now;
  }

  #coveredBuckets = 0;

  /** Covered 5-minute buckets behind the baselines (0 before the first load). */
  get coveredBuckets(): number {
    return this.#coveredBuckets;
  }

  get baselineAt(): number {
    return this.#baselineAt;
  }

  /**
   * Baseline of one coin's side. A coin without any liquidation in a covered period has a baseline
   * of all zeros (median 0, MAD 0); null before the first load.
   */
  baseline(asset: string, side: LiqSide): Baseline | null {
    if (this.#baselineAt === 0) return null;
    return (
      this.#baseline.get(`${asset}|${side}`) ??
      (this.#coveredBuckets > 0 ? { median: 0, mad: 0, n: this.#coveredBuckets } : null)
    );
  }

  events(asset: string, from: number, to: number): AssetLiqEvent[] {
    return this.#events.filter((e) => e.asset === asset && e.ts >= from && e.ts < to);
  }

  /** Completed minutes in [from, to) during which the exchange's feed was connected throughout. */
  coveredMinutes(exchange: string, from: number, to: number): number {
    const s = this.#feed.get(exchange);
    if (!s) return 0;
    let n = 0;
    for (let t = Math.ceil(from / MINUTE) * MINUTE; t + MINUTE <= to; t += MINUTE) if (s.has(t)) n++;
    return n;
  }
}

export { BUCKET_MS as LIQ_BUCKET_MS };

export function prismaLiquidationSource(prisma: PrismaClient): LiquidationSource {
  return {
    async events(afterId, since) {
      const rows = await prisma.liquidation.findMany({
        where: afterId === null ? { ts: { gte: new Date(since) } } : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: 20_000,
      });
      return rows.map((r) => ({
        id: r.id,
        event: {
          ts: r.ts.getTime(),
          exchange: r.exchange,
          symbol: r.symbol,
          asset: r.asset,
          side: r.side === 'short' ? 'short' : 'long',
          notional: r.notional,
        },
      }));
    },
    async feedMinutes(since) {
      const rows = await prisma.liquidationFeedMinute.findMany({ where: { ts: { gte: new Date(since) } } });
      return rows.map((r) => ({ exchange: r.exchange, ts: r.ts.getTime() }));
    },
    async buckets(since) {
      const sinceD = new Date(since);
      const origin = Prisma.raw(`TIMESTAMPTZ '2000-01-01 00:00:00+00'`);
      const covered = await prisma.$queryRaw<{ ts: Date }[]>(Prisma.sql`
        SELECT b AS ts FROM (
          SELECT "exchange", date_bin('5 minutes'::interval, "ts", ${origin}) AS b, count(*) AS n
          FROM "liquidation_feed_minutes" WHERE "ts" >= ${sinceD} GROUP BY 1, 2
        ) x WHERE n >= 5 GROUP BY b ORDER BY b`);
      const totals = await prisma.$queryRaw<
        { asset: string; side: string; ts: Date; usd: number }[]
      >(Prisma.sql`
        SELECT "asset", "side", date_bin('5 minutes'::interval, "ts", ${origin}) AS ts, sum("notional") AS usd
        FROM "liquidations" WHERE "ts" >= ${sinceD} GROUP BY 1, 2, 3`);
      return {
        covered: covered.map((r) => r.ts.getTime()),
        totals: totals.map((t) => ({
          asset: t.asset,
          side: t.side === 'short' ? 'short' : 'long',
          ts: t.ts.getTime(),
          usd: Number(t.usd),
        })),
      };
    },
  };
}
