import { median, moveStats, strengthBucket } from '@mip/analytics';
import {
  OUTCOME_HORIZONS,
  type HorizonStatsDto,
  type OutcomeHorizon,
  type PaperStatsDto,
  type PerformanceDto,
  type PerformanceGroupBy,
  type PerformanceGroupDto,
  type ScannerId,
} from '@mip/core';
import type { PrismaClient } from '@mip/db';

/**
 * Outcome statistics per scanner for the Performance window (Stage 7, task 1.10): hit rate, moves,
 * MFE / MAE per horizon, time until the edge disappears, and Spread paper P&L. The engine records
 * the outcomes (`signal_outcomes`, `paper_trades`); this module only reads and aggregates them.
 */

export interface PerformanceQuery {
  scanner: ScannerId;
  from: number;
  to: number;
  groupBy: PerformanceGroupBy;
  exchange?: string;
  asset?: string;
}

export interface PerformanceSource {
  performance(q: PerformanceQuery): Promise<PerformanceDto>;
}

export interface PerformanceRow {
  exchange: string | null;
  asset: string;
  firstSeenAt: number;
  resolvedAt: number | null;
  strength: number | null;
  /** Exchange or "long/short" exchanges from the outcome state; null when not tracked. */
  venue: string | null;
  tracked: boolean;
  outcomes: {
    horizon: string;
    status: string;
    movePct: number | null;
    maxFavourablePct: number | null;
    maxAdversePct: number | null;
    metric: number | null;
    reason: string | null;
  }[];
  paper: {
    status: string;
    netUsd: number | null;
    netPct: number | null;
    feesUsd: number | null;
    fundingUsd: number | null;
    notes: string[];
  } | null;
}

export const DIRECTION_NOTES: Record<ScannerId, string> = {
  'fair-price': 'Last price moved in the signal direction (LONG up, SHORT down).',
  'open-interest':
    'Price continued in the direction it moved during the OI change (trend-continuation reading; OI itself has no price direction).',
  funding:
    'Extremes: price moved in favour of the side that receives funding (short when funding is positive). Arbitrage: the long leg gained against the short leg.',
  spread: 'The long leg (cheaper venue) gained against the short leg (dearer venue), before fees.',
  twap: 'Last price moved in the direction of the executions (BUY up, SELL down).',
  liquidations:
    'Cascade: price continued against the liquidated side (longs liquidated → down). Exhausting: price reversed (longs liquidated → up).',
  carry: 'The long leg gained against the short leg (price only; funding is not in the move).',
  activity: 'Price continued in the direction it moved during the anomaly (continuation reading).',
  crowd:
    'Crowded side: price moved against the crowd (contrarian reading). Divergence: price moved the way the top traders lean.',
  listings: 'No direction: the price move of the new instrument is recorded without a hit / miss.',
  whales:
    'Open / increase: price moved the way the wallet is positioned. Near liquidation: price moved further against the position. Reductions have no direction.',
  'lead-lag': 'The lagging venue moved the way the leader had moved.',
};

export const METRIC_LABELS: Record<ScannerId, string | null> = {
  'fair-price': 'Deviation of last from mark, %',
  'open-interest': 'OI change since opening, %',
  funding: 'Funding per 24 h, % (arbitrage: short − long leg)',
  spread: 'Gross spread between the two venues, %',
  twap: null,
  liquidations: 'OI change since opening, %',
  carry: 'Funding per 24 h, short − long leg, %',
  activity: 'OI change since opening, %',
  crowd: 'Funding per 24 h, %',
  listings: null,
  whales: null,
  'lead-lag': null,
};

/** The standard note on every closed paper trade; anything else makes the result preliminary. */
const STANDARD_NOTE = 'funding inferred from stored snapshots';

function groupKey(r: PerformanceRow, by: PerformanceGroupBy): string {
  if (by === 'exchange') return r.venue ?? r.exchange ?? 'unknown';
  if (by === 'asset') return r.asset;
  if (by === 'threshold') return strengthBucket(r.strength);
  return 'all';
}

function mostCommon(values: (string | null)[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | null = null;
  let n = 0;
  for (const [v, c] of counts) if (c > n) [best, n] = [v, c];
  return best;
}

function horizonStats(rows: PerformanceRow[], horizon: OutcomeHorizon): HorizonStatsDto {
  const all = rows.flatMap((r) => r.outcomes.filter((o) => o.horizon === horizon));
  const done = all.filter((o) => o.status === 'done');
  const missing = all.filter((o) => o.status === 'missing');
  const metrics = done.map((o) => o.metric).filter((v): v is number => v !== null);
  return {
    horizon,
    count: done.length,
    missing: missing.length,
    missingReason: mostCommon(missing.map((o) => o.reason)),
    pending: all.filter((o) => o.status === 'pending').length,
    ...(({ count: _c, ...rest }) => rest)(moveStats(done)),
    medianMetric: median(metrics),
  };
}

function paperStats(rows: PerformanceRow[]): PaperStatsDto {
  const trades = rows.map((r) => r.paper).filter((p) => p !== null);
  const closed = trades.filter((t) => t.status === 'closed' && t.netUsd !== null);
  const sum = (xs: (number | null)[]) => (xs.length ? xs.reduce<number>((a, b) => a + (b ?? 0), 0) : null);
  const netPcts = closed.map((t) => t.netPct).filter((v): v is number => v !== null);
  return {
    trades: trades.length,
    open: trades.filter((t) => t.status === 'open').length,
    closed: closed.length,
    failed: trades.filter((t) => t.status === 'failed').length,
    winRate: closed.length ? closed.filter((t) => t.netUsd! > 0).length / closed.length : null,
    totalNetUsd: sum(closed.map((t) => t.netUsd)),
    meanNetPct: netPcts.length ? netPcts.reduce((a, b) => a + b, 0) / netPcts.length : null,
    medianNetPct: median(netPcts),
    totalFeesUsd: sum(closed.map((t) => t.feesUsd)),
    totalFundingUsd: sum(closed.map((t) => t.fundingUsd)),
    preliminary: closed.filter((t) => t.notes.some((n) => !n.startsWith(STANDARD_NOTE))).length,
  };
}

function group(key: string, rows: PerformanceRow[], withPaper: boolean): PerformanceGroupDto {
  const lifetimes = rows.filter((r) => r.resolvedAt !== null).map((r) => r.resolvedAt! - r.firstSeenAt);
  return {
    key,
    signals: rows.length,
    tracked: rows.filter((r) => r.tracked).length,
    medianLifetimeMs: median(lifetimes),
    resolved: lifetimes.length,
    horizons: OUTCOME_HORIZONS.map((h) => horizonStats(rows, h)),
    paper: withPaper ? paperStats(rows) : null,
  };
}

/** Pure aggregation of the loaded rows into the API response. */
export function buildPerformance(
  q: PerformanceQuery,
  rows: PerformanceRow[],
  trackingSince: number | null,
): PerformanceDto {
  const filtered = rows.filter(
    (r) =>
      (!q.asset || r.asset === q.asset) &&
      (!q.exchange || r.exchange === q.exchange || (r.venue ?? '').split('/').includes(q.exchange)),
  );
  const withPaper = q.scanner === 'spread';
  const groups = new Map<string, PerformanceRow[]>();
  if (q.groupBy !== 'none')
    for (const r of filtered) {
      const k = groupKey(r, q.groupBy);
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
  return {
    scanner: q.scanner,
    from: q.from,
    to: q.to,
    groupBy: q.groupBy,
    directionNote: DIRECTION_NOTES[q.scanner],
    metricLabel: METRIC_LABELS[q.scanner],
    total: group('all', filtered, withPaper),
    groups: [...groups]
      .map(([k, rs]) => group(k, rs, withPaper))
      .sort((a, b) => b.signals - a.signals || a.key.localeCompare(b.key)),
    trackingSince,
  };
}

export function createPerformanceSource(prisma: PrismaClient): PerformanceSource {
  return {
    async performance(q) {
      const [signals, first] = await Promise.all([
        prisma.signal.findMany({
          where: {
            scanner: q.scanner,
            firstSeenAt: { gte: new Date(q.from), lte: new Date(q.to) },
            ...(q.asset ? { asset: q.asset } : {}),
          },
          select: {
            exchange: true,
            asset: true,
            firstSeenAt: true,
            resolvedAt: true,
            strength: true,
            outcome: true,
            outcomes: {
              select: {
                horizon: true,
                status: true,
                movePct: true,
                maxFavourablePct: true,
                maxAdversePct: true,
                metric: true,
                reason: true,
              },
            },
            paperTrade: {
              select: {
                status: true,
                netUsd: true,
                netPct: true,
                feesUsd: true,
                fundingUsd: true,
                notes: true,
              },
            },
          },
        }),
        prisma.signalOutcome.findFirst({
          where: { signal: { scanner: q.scanner } },
          orderBy: { id: 'asc' },
          select: { signal: { select: { firstSeenAt: true } } },
        }),
      ]);
      const rows: PerformanceRow[] = signals.map((s) => {
        const state = s.outcome as { venue?: unknown } | null;
        return {
          exchange: s.exchange,
          asset: s.asset,
          firstSeenAt: s.firstSeenAt.getTime(),
          resolvedAt: s.resolvedAt?.getTime() ?? null,
          strength: s.strength,
          venue: state && typeof state.venue === 'string' ? state.venue : null,
          tracked: state !== null,
          outcomes: s.outcomes,
          paper: s.paperTrade
            ? {
                ...s.paperTrade,
                notes: Array.isArray(s.paperTrade.notes) ? (s.paperTrade.notes as string[]) : [],
              }
            : null,
        };
      });
      return buildPerformance(q, rows, first?.signal.firstSeenAt.getTime() ?? null);
    },
  };
}
