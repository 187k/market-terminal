import type { Logger } from '@mip/core';
import type { PrismaClient } from '@mip/db';

const DAY = 86_400_000;
/** Partitions are created this many days ahead, so a missed hourly run never sends rows to DEFAULT. */
const DAYS_AHEAD = 2;

/** Tables partitioned by UTC day (migrations 20261210100000_history_storage, 20261211090000_phase3_data, 20270101180000_spot). */
export type PartitionedTable = 'market_snapshots' | 'candles_1m' | 'trade_flow_1m' | 'spot_candles_1m';

/** Time column of each partitioned table. */
const TIME_COLUMN: Readonly<Record<PartitionedTable, string>> = {
  market_snapshots: 'ts',
  candles_1m: 'openTime',
  trade_flow_1m: 'openTime',
  spot_candles_1m: 'openTime',
};

export interface PartitionPlan {
  /** Days (UTC midnight, Unix ms) whose partition must exist. */
  create: number[];
  /** Partition names to drop: every row in them is older than the retention period. */
  drop: string[];
  /** Rows before this time are expired (also deleted from the DEFAULT partition). */
  cutoff: number;
}

export const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;

/** `market_snapshots_p20261210` for the day starting at `day`. */
export function partitionName(table: PartitionedTable, day: number): string {
  return `${table}_p${new Date(day).toISOString().slice(0, 10).replaceAll('-', '')}`;
}

/** Day start of a partition name, or null for DEFAULT and anything unexpected. */
export function partitionDay(table: PartitionedTable, name: string): number | null {
  const m = new RegExp(`^${table}_p(\\d{4})(\\d{2})(\\d{2})$`).exec(name);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : t;
}

/**
 * Daily partitions to create (every retained day up to DAYS_AHEAD) and to drop (a day's partition
 * goes once its end is older than the retention period, so up to one extra day is kept).
 */
export function partitionPlan(
  table: PartitionedTable,
  existing: readonly string[],
  now: number,
  retentionDays: number,
): PartitionPlan {
  const cutoff = now - retentionDays * DAY;
  const have = new Set(existing.map((n) => partitionDay(table, n)).filter((d): d is number => d !== null));
  const create: number[] = [];
  for (let d = dayStart(cutoff); d <= dayStart(now) + DAYS_AHEAD * DAY; d += DAY)
    if (!have.has(d)) create.push(d);
  const drop = existing.filter((n) => {
    const d = partitionDay(table, n);
    return d !== null && d + DAY <= cutoff;
  });
  return { create, drop, cutoff };
}

/**
 * Task 1.15: keeps the daily partitions of the minute tables. Creates the coming days' partitions
 * and drops expired ones (much cheaper than deleting rows), hourly, from the collector, which
 * writes both tables.
 */
export class PartitionMaintenance {
  readonly #log: Logger;

  constructor(
    private readonly prisma: PrismaClient,
    logger: Logger,
    private readonly tables: readonly { table: PartitionedTable; retentionDays: number }[],
    private readonly now: () => number = Date.now,
  ) {
    this.#log = logger.child({ component: 'partitions' });
  }

  async run(): Promise<void> {
    for (const { table, retentionDays } of this.tables) {
      try {
        await this.#table(table, retentionDays);
      } catch (err) {
        this.#log.warn({ table, err: (err as Error).message }, 'partition maintenance failed');
      }
    }
  }

  async #table(table: PartitionedTable, retentionDays: number): Promise<void> {
    const rows = await this.prisma.$queryRaw<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE p.relname = ${table} AND n.nspname = 'partitions' AND c.relkind = 'r'`;
    const plan = partitionPlan(
      table,
      rows.map((r) => r.name),
      this.now(),
      retentionDays,
    );
    for (const day of plan.create) {
      try {
        await this.prisma
          .$executeRaw`SELECT "partitions"."ensure_day"(${table}, ${new Date(day).toISOString().slice(0, 10)}::date)`;
      } catch (err) {
        // Rows for that day already sit in DEFAULT; they stay there until they expire.
        this.#log.warn(
          { table, day: new Date(day).toISOString().slice(0, 10), err: (err as Error).message },
          'creating a partition failed',
        );
      }
    }
    for (const name of plan.drop) {
      // `name` matched the strict pattern in partitionDay, so it is safe to interpolate.
      await this.prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "partitions"."${name}"`);
    }
    const expired = await this.prisma.$executeRawUnsafe(
      `DELETE FROM "partitions"."${table}_default" WHERE "${TIME_COLUMN[table]}" < $1`,
      new Date(plan.cutoff),
    );
    if (plan.drop.length > 0 || expired > 0)
      this.#log.info(
        { table, dropped: plan.drop, expiredDefaultRows: expired },
        'expired minute data removed',
      );
  }
}
