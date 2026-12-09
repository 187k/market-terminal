import { median } from './basic.js';
import type { InferredSettlement } from './outcomes.js';

/** A settlement from the exchange's own history (stored in `funding_settlements`). */
export interface StoredSettlement {
  at: number;
  rate: number;
  /** Mark per base unit at settlement when the exchange reports it, else null. */
  mark: number | null;
}

/** A per-minute observation with the mark price, for settlements stored without one. */
export interface MarkPoint {
  ts: number;
  mark: number | null;
}

export interface MergedSettlements {
  settlements: InferredSettlement[];
  /** How many came from the exchange's history (the rest were inferred from snapshots). */
  fromHistory: number;
  inferred: number;
}

/** Latest mark at or before `at`, at most `maxAgeMs` old. */
export function markBefore(points: readonly MarkPoint[], at: number, maxAgeMs: number): number | null {
  let best: MarkPoint | null = null;
  for (const p of points)
    if (p.mark !== null && p.ts <= at && at - p.ts <= maxAgeMs && (best === null || p.ts > best.ts)) best = p;
  return best?.mark ?? null;
}

/**
 * Settlements for a funding calculation: the exchange's settled rates wherever they are stored,
 * and the snapshot inference only for settlements the history does not contain (yet). A stored
 * settlement within `toleranceMs` of an inferred one replaces it. Marks: the exchange's, else the
 * inferred settlement's (mark just before), else the latest snapshot mark within `maxMarkAgeMs`.
 */
export function mergeSettlements(
  stored: readonly StoredSettlement[],
  inferred: readonly InferredSettlement[],
  marks: readonly MarkPoint[],
  toleranceMs = 60_000,
  maxMarkAgeMs = 5 * 60_000,
): MergedSettlements {
  const out: InferredSettlement[] = [];
  const used = new Set<InferredSettlement>();
  for (const s of stored) {
    const match = inferred.find((i) => !used.has(i) && Math.abs(i.at - s.at) <= toleranceMs);
    if (match) used.add(match);
    out.push({
      at: s.at,
      rate: s.rate,
      mark: s.mark ?? match?.mark ?? markBefore(marks, s.at, maxMarkAgeMs),
    });
  }
  const rest = inferred.filter((i) => !used.has(i));
  out.push(...rest);
  out.sort((a, b) => a.at - b.at);
  return { settlements: out, fromHistory: stored.length, inferred: rest.length };
}

/** One settled rate next to the live rate observed shortly before the settlement. */
export interface LiveVsSettled {
  settled: number;
  live: number;
}

export interface LiveVsSettledStats {
  count: number;
  /** Share of settlements where the last live rate equals the settled rate (to `epsilon`). */
  exactShare: number | null;
  /** Median |live − settled|, as a fraction. */
  medianAbsDiff: number | null;
  /** Share where live and settled have the same sign (or are both zero). */
  sameSignShare: number | null;
}

/**
 * How well the last live rate before each settlement predicts the settled rate: answers whether an
 * exchange's live `fundingRate` is the estimate for the upcoming settlement (Stage 3 open question).
 */
export function liveVsSettledStats(pairs: readonly LiveVsSettled[], epsilon = 1e-9): LiveVsSettledStats {
  if (pairs.length === 0) return { count: 0, exactShare: null, medianAbsDiff: null, sameSignShare: null };
  let exact = 0;
  let sameSign = 0;
  const diffs: number[] = [];
  for (const p of pairs) {
    const d = Math.abs(p.live - p.settled);
    diffs.push(d);
    if (d <= epsilon) exact++;
    if (Math.sign(p.live) === Math.sign(p.settled)) sameSign++;
  }
  return {
    count: pairs.length,
    exactShare: exact / pairs.length,
    medianAbsDiff: median(diffs),
    sameSignShare: sameSign / pairs.length,
  };
}
