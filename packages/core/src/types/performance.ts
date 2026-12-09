import type { ScannerId } from './scanners.js';

/** Horizons at which a signal's outcome is recorded (Stage 7, task 1.7). */
export const OUTCOME_HORIZONS = ['1m', '5m', '15m', '1h', '4h', '24h', 'funding'] as const;
export type OutcomeHorizon = (typeof OUTCOME_HORIZONS)[number];

export const PERFORMANCE_GROUPS = ['none', 'exchange', 'asset', 'threshold'] as const;
export type PerformanceGroupBy = (typeof PERFORMANCE_GROUPS)[number];

/** Moves observed at one horizon. Percent values; MAE is non-positive. */
export interface HorizonStatsDto {
  horizon: OutcomeHorizon;
  /** Outcomes recorded with a value. */
  count: number;
  /** Outcomes due but without a value (stale or missing data), with the most common reason. */
  missing: number;
  missingReason: string | null;
  /** Not yet due. */
  pending: number;
  hitRate: number | null;
  meanMovePct: number | null;
  medianMovePct: number | null;
  medianMfePct: number | null;
  medianMaePct: number | null;
  /** Median of the scanner's key figure at the horizon (see `PerformanceDto.metricLabel`). */
  medianMetric: number | null;
}

/** Paper trades of spread signals in a group. USD and percent of the long-leg notional. */
export interface PaperStatsDto {
  trades: number;
  open: number;
  closed: number;
  failed: number;
  winRate: number | null;
  totalNetUsd: number | null;
  meanNetPct: number | null;
  medianNetPct: number | null;
  totalFeesUsd: number | null;
  totalFundingUsd: number | null;
  /** Closed trades whose result is preliminary (top-of-book prices, funding gaps, …). */
  preliminary: number;
}

export interface PerformanceGroupDto {
  key: string;
  /** Signals opened in the period (tracked or not). */
  signals: number;
  /** Signals with outcome tracking. */
  tracked: number;
  /** Median time from opening to resolution ("until the edge disappears"), resolved signals only. */
  medianLifetimeMs: number | null;
  resolved: number;
  horizons: HorizonStatsDto[];
  paper: PaperStatsDto | null;
}

/** GET /api/performance */
export interface PerformanceDto {
  scanner: ScannerId;
  from: number;
  to: number;
  groupBy: PerformanceGroupBy;
  /** What "in the signal's direction" means for this scanner. */
  directionNote: string;
  /** What `medianMetric` is for this scanner, or null when it has none. */
  metricLabel: string | null;
  total: PerformanceGroupDto;
  groups: PerformanceGroupDto[];
  /** First signal with outcome tracking, or null when none yet. */
  trackingSince: number | null;
}
