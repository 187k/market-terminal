import { mean, median } from './basic.js';

/**
 * Signal outcome math (Stage 7, Phase 1B). Pure functions: what happened after a signal opened,
 * paper trades of spread signals, and the statistics behind the Performance window.
 */

/** Price move from `entry` to `now` in the direction `side` (+1 long, −1 short), percent. */
export function directionalMovePct(entry: number, now: number, side: 1 | -1): number | null {
  if (!(entry > 0) || !(now > 0)) return null;
  return ((now - entry) / entry) * 100 * side;
}

/**
 * Move of a long/short pair, percent of one leg's notional: long-leg return − short-leg return.
 * Positive when the position (long the cheaper venue, short the dearer one) gained.
 */
export function pairMovePct(
  longEntry: number,
  longNow: number,
  shortEntry: number,
  shortNow: number,
): number | null {
  if (!(longEntry > 0) || !(longNow > 0) || !(shortEntry > 0) || !(shortNow > 0)) return null;
  return ((longNow - longEntry) / longEntry - (shortNow - shortEntry) / shortEntry) * 100;
}

/** Running best and worst move since opening (MFE / MAE), percent. */
export interface Excursion {
  /** Largest favourable move seen (≥ 0 once a sample exists). */
  mfe: number;
  /** Largest adverse move seen, as a non-positive number. */
  mae: number;
}

/** Adds one sampled move to the running excursion (starts at 0 / 0: the entry itself). */
export function updateExcursion(x: Excursion, move: number): Excursion {
  return { mfe: Math.max(x.mfe, move), mae: Math.min(x.mae, move) };
}

/** One per-minute history point, as far as settlement detection needs it. */
export interface FundingPoint {
  ts: number;
  fundingRate: number | null;
  nextFundingTime: number | null;
  mark: number | null;
}

/** A funding payment inferred from history: time, rate applied, mark just before it. */
export interface InferredSettlement {
  at: number;
  rate: number;
  mark: number | null;
}

/**
 * Settlements visible in a series of snapshots (oldest first): wherever the published next-funding
 * time moves forward, the rate just before is taken as the one applied at the old time. This
 * assumes the live rate is the estimate for the upcoming settlement ([O], Stage 1 §3.4) until
 * exchange settlement history is stored (task 1.13).
 */
export function inferSettlements(points: readonly FundingPoint[]): InferredSettlement[] {
  const out: InferredSettlement[] = [];
  for (let i = 1; i < points.length; i++) {
    const before = points[i - 1]!;
    const after = points[i]!;
    if (
      before.nextFundingTime !== null &&
      after.nextFundingTime !== null &&
      after.nextFundingTime > before.nextFundingTime &&
      before.fundingRate !== null
    )
      out.push({ at: before.nextFundingTime, rate: before.fundingRate, mark: before.mark });
  }
  return out;
}

/** Longest time between consecutive points, or between the range edges and the first/last point. */
export function largestGapMs(points: readonly { ts: number }[], from: number, to: number): number {
  if (points.length === 0) return to - from;
  let gap = Math.max(points[0]!.ts - from, to - points[points.length - 1]!.ts);
  for (let i = 1; i < points.length; i++) gap = Math.max(gap, points[i]!.ts - points[i - 1]!.ts);
  return gap;
}

/**
 * Funding cost of one leg between `from` (exclusive) and `to` (inclusive), USD; positive = paid.
 * A long pays `rate × notional` at each settlement, a short receives it (negative rates reverse
 * both). Notional = `qty` asset units × mark per asset unit (`mark ÷ multiplier`). Null when a
 * settlement has no mark.
 */
export function legFundingUsd(
  settlements: readonly InferredSettlement[],
  from: number,
  to: number,
  qty: number,
  multiplier: number,
  side: 1 | -1,
): number | null {
  let total = 0;
  for (const s of settlements) {
    if (s.at <= from || s.at > to) continue;
    if (s.mark === null) return null;
    total += side * s.rate * qty * (s.mark / multiplier);
  }
  return total;
}

export interface PaperTradeInput {
  /** Asset units per leg. */
  qty: number;
  /** Prices per asset unit: bought long, sold short at entry; sold long, bought back short at exit. */
  entryLong: number;
  entryShort: number;
  exitLong: number;
  exitShort: number;
  longFeeRate: number;
  shortFeeRate: number;
  /** Funding paid by both legs together, USD (negative = received); null = unknown. */
  fundingUsd: number | null;
}

export interface PaperTradeResult {
  grossUsd: number;
  feesUsd: number;
  fundingUsd: number | null;
  /** Gross − fees − funding (funding counted as 0 when unknown; the trade is then preliminary). */
  netUsd: number;
  /** Net ÷ entry notional of the long leg, percent. */
  netPct: number;
}

/** Round trip of a two-leg spread position: taker fees on all four fills. */
export function paperTradeResult(x: PaperTradeInput): PaperTradeResult {
  const grossUsd = x.qty * (x.exitLong - x.entryLong) + x.qty * (x.entryShort - x.exitShort);
  const feesUsd =
    x.qty * (x.entryLong + x.exitLong) * x.longFeeRate +
    x.qty * (x.entryShort + x.exitShort) * x.shortFeeRate;
  const netUsd = grossUsd - feesUsd - (x.fundingUsd ?? 0);
  const notional = x.qty * x.entryLong;
  return {
    grossUsd,
    feesUsd,
    fundingUsd: x.fundingUsd,
    netUsd,
    netPct: notional > 0 ? (netUsd / notional) * 100 : 0,
  };
}

/** Statistics of the moves observed at one horizon. */
export interface MoveStats {
  /** Outcomes with a value. */
  count: number;
  /** Share of moves in the signal's direction (> 0); null without values. */
  hitRate: number | null;
  meanMovePct: number | null;
  medianMovePct: number | null;
  medianMfePct: number | null;
  medianMaePct: number | null;
}

export function moveStats(
  rows: readonly { movePct: number | null; maxFavourablePct: number | null; maxAdversePct: number | null }[],
): MoveStats {
  const moves = rows.map((r) => r.movePct).filter((v): v is number => v !== null && Number.isFinite(v));
  const mfe = rows.map((r) => r.maxFavourablePct).filter((v): v is number => v !== null);
  const mae = rows.map((r) => r.maxAdversePct).filter((v): v is number => v !== null);
  return {
    count: moves.length,
    hitRate: moves.length > 0 ? moves.filter((m) => m > 0).length / moves.length : null,
    meanMovePct: mean(moves),
    medianMovePct: median(moves),
    medianMfePct: median(mfe),
    medianMaePct: median(mae),
  };
}

/** Bucket of the opening strength (figure ÷ open threshold) for grouping by threshold. */
export function strengthBucket(strength: number | null): string {
  if (strength === null || !Number.isFinite(strength)) return 'unknown';
  if (strength < 1.5) return '1–1.5×';
  if (strength < 2) return '1.5–2×';
  if (strength < 3) return '2–3×';
  return '≥3×';
}
