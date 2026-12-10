/**
 * Funding normalised to 24 hours: rate × 24 / interval. The interval is per contract and
 * changes (exchanges shorten it during extremes), so it must come from live data, never be
 * assumed to be 8 h.
 */
export function funding24h(rate: number, intervalHours: number): number | null {
  if (!Number.isFinite(rate) || !(intervalHours > 0)) return null;
  return (rate * 24) / intervalHours;
}

// --- Stage 7, Phase 2C ---------------------------------------------------------------------------

/** Funding intervals the exchanges use, hours. A settlement gap outside these is not an interval. */
const KNOWN_INTERVALS = [1, 2, 4, 8];

export interface FundingPersistence {
  /** Settlements looked at (the most recent ones, up to the requested number). */
  n: number;
  /** Of those, settled with the same sign as the current rate. */
  sameSign: number;
  /** sameSign / n. */
  share: number;
  /** Of those, at or beyond the extreme threshold (per 24 h) on the same side. */
  extreme: number;
  /** Median settled rate per 24 h, fraction. */
  median24h: number | null;
}

/**
 * How persistent the current funding is: the last `count` settled rates (oldest first in
 * `settled`), each normalised to 24 h by the gap to the settlement before it when that gap is a
 * known interval, else by `fallbackIntervalHours` (the live interval). Null without settlements.
 */
export function fundingPersistence(
  settled: readonly { at: number; rate: number }[],
  currentRate24h: number,
  extreme24h: number,
  count: number,
  fallbackIntervalHours: number,
): FundingPersistence | null {
  const per24h: number[] = [];
  for (let i = 0; i < settled.length; i++) {
    const gapH = i > 0 ? Math.round((settled[i]!.at - settled[i - 1]!.at) / 3_600_000) : NaN;
    const interval = KNOWN_INTERVALS.includes(gapH) ? gapH : fallbackIntervalHours;
    const r = funding24h(settled[i]!.rate, interval);
    if (r !== null) per24h.push(r);
  }
  const last = per24h.slice(-Math.max(1, count));
  if (last.length === 0) return null;
  const sign = Math.sign(currentRate24h);
  const sameSign = last.filter((r) => sign !== 0 && Math.sign(r) === sign).length;
  const extreme = last.filter((r) => sign !== 0 && Math.sign(r) === sign && Math.abs(r) >= extreme24h).length;
  const sorted = [...last].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    n: last.length,
    sameSign,
    share: sameSign / last.length,
    extreme,
    median24h: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
  };
}

export interface IntervalChange {
  from: number;
  to: number;
  /** First point with the new interval. */
  at: number;
}

/**
 * The latest change of the funding interval in a series (oldest first): the new value must hold on
 * every point since the change for at least `minNewMs`, and the old value on every point for at
 * least `minOldMs` before it, so a single odd reading is not a change. Missing values are skipped.
 */
export function intervalChange(
  points: readonly { ts: number; interval: number | null }[],
  minOldMs: number,
  minNewMs: number,
): IntervalChange | null {
  const xs = points.filter(
    (p): p is { ts: number; interval: number } => p.interval !== null && p.interval > 0,
  );
  if (xs.length < 2) return null;
  const to = xs[xs.length - 1]!.interval;
  let i = xs.length - 1;
  while (i > 0 && xs[i - 1]!.interval === to) i--;
  if (i === 0) return null;
  const at = xs[i]!.ts;
  const from = xs[i - 1]!.interval;
  let j = i - 1;
  while (j > 0 && xs[j - 1]!.interval === from) j--;
  if (xs[i - 1]!.ts - xs[j]!.ts < minOldMs) return null;
  if (xs[xs.length - 1]!.ts - at < minNewMs) return null;
  return { from, to, at };
}
