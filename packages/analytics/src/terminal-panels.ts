import { median } from './basic.js';
import { cvdOf } from './flow.js';
import { funding24h } from './funding.js';

/**
 * Data panels under the terminal chart: open interest and its change, CVD, funding and the
 * long/short ratio, bucketed to the chart's candles, for one exchange or summed over all.
 * The inputs are stored values (minute snapshots, trade flow, published ratios), already
 * bucketed; this only combines them. Missing values stay missing.
 */

/** One instrument in one bucket. Null = nothing stored for that bucket. */
export interface PanelBucket {
  /** Bucket start, Unix ms (a candle open time). */
  t: number;
  /** Last open interest in the bucket: one side, base units. */
  openInterest: number | null;
  /** Last funding rate in the bucket (fraction per interval) and its interval in hours. */
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  /** Trade flow summed over the bucket (base units); null when no minute was recorded. */
  flowVolume: number | null;
  flowBuyVolume: number | null;
  /** Recorded flow minutes behind the sums. */
  flowMinutes: number;
  /** Last published long share (0–1): all accounts, and top traders by position where published. */
  longShare: number | null;
  topLongShare: number | null;
}

/** One exchange's instrument and its buckets (any order, at most one per time). */
export interface PanelLeg {
  key: string;
  /** Asset units per base unit, to add sizes across exchanges. */
  multiplier: number;
  /** False when it is unknown whether the exchange's OI counts one side: left out of OI sums. */
  oiOneSide: boolean;
  buckets: readonly PanelBucket[];
}

export interface PanelSeries {
  /** Bucket start times, oldest first, without gaps. Every array below has one value per time. */
  times: number[];
  /** Single exchange: base units. All exchanges: asset units, summed over the exchanges with a value. */
  openInterest: (number | null)[];
  /** Exchanges behind each open-interest value; fewer than `oiKeys.length` = a partial sum. */
  oiCount: number[];
  /** Change against the previous bucket, over the legs that have both values (same units). */
  oiChange: (number | null)[];
  /** Taker buys − sells in the bucket (same units); null when no flow was recorded. */
  cvdDelta: (number | null)[];
  /** Recorded share of the bucket's trade-flow minutes over the legs with flow, 0–1. */
  flowCoverage: number[];
  /**
   * Single exchange: the rate per funding interval, percent. All exchanges: the median of the
   * rates normalised to 24 h, percent (intervals differ between exchanges).
   */
  funding: (number | null)[];
  /** Single exchange: its interval, hours. All exchanges: null. */
  fundingIntervalHours: (number | null)[];
  /** Long share of all accounts, percent (median over exchanges for all). */
  longShare: (number | null)[];
  /** Long share of top traders by position, percent (median over exchanges for all). */
  topLongShare: (number | null)[];
  /** Legs in the OI sum, and legs left out because their OI side convention is unconfirmed. */
  oiKeys: string[];
  oiExcludedKeys: string[];
  /** Legs that contributed trade flow, funding and long/short values somewhere in the range. */
  flowKeys: string[];
  fundingKeys: string[];
  longShortKeys: string[];
}

const MINUTE = 60_000;

/**
 * Builds the panel series for buckets `from ≤ t < to` of length `bucketMs` aligned to `origin`.
 * With one leg the values keep that exchange's units; with several they are added in asset
 * units (or, for funding and long/short, the median is taken). `now` limits how many flow
 * minutes the forming bucket can have so far.
 */
export function buildPanels(
  legs: readonly PanelLeg[],
  range: { from: number; to: number; bucketMs: number; origin: number },
  now: number,
): PanelSeries {
  const { bucketMs, origin } = range;
  const first = origin + Math.ceil((range.from - origin) / bucketMs) * bucketMs;
  const times: number[] = [];
  for (let t = first; t < range.to; t += bucketMs) times.push(t);
  const single = legs.length === 1;
  const byLeg = legs.map((l) => new Map(l.buckets.map((b) => [b.t, b])));
  const mult = (i: number) => (single ? 1 : legs[i]!.multiplier);
  const oiLegs = legs.map((l, i) => i).filter((i) => single || legs[i]!.oiOneSide);
  const has = (i: number, f: (b: PanelBucket) => boolean) => legs[i]!.buckets.some(f);
  const oiExpected = oiLegs.filter((i) => has(i, (b) => b.openInterest !== null));
  const flowExpected = legs.map((_, i) => i).filter((i) => has(i, (b) => b.flowVolume !== null));

  const oiAt = (i: number, t: number) => {
    const v = byLeg[i]!.get(t)?.openInterest;
    return v === null || v === undefined ? null : v * mult(i);
  };

  const out: PanelSeries = {
    times,
    openInterest: [],
    oiCount: [],
    oiChange: [],
    cvdDelta: [],
    flowCoverage: [],
    funding: [],
    fundingIntervalHours: [],
    longShare: [],
    topLongShare: [],
    oiKeys: oiExpected.map((i) => legs[i]!.key),
    oiExcludedKeys: single ? [] : legs.filter((l) => !l.oiOneSide).map((l) => l.key),
    flowKeys: flowExpected.map((i) => legs[i]!.key),
    fundingKeys: legs.filter((l) => l.buckets.some((b) => b.fundingRate !== null)).map((l) => l.key),
    longShortKeys: legs.filter((l) => l.buckets.some((b) => b.longShare !== null)).map((l) => l.key),
  };

  for (const t of times) {
    // Open interest: the sum of the exchanges that have a value. A total that misses an exchange
    // reads as a drop, so the count goes with it and the chart marks such buckets as partial.
    let oi: number | null = null;
    let count = 0;
    for (const i of oiExpected) {
      const v = oiAt(i, t);
      if (v === null) continue;
      oi = (oi ?? 0) + v;
      count++;
    }
    out.openInterest.push(oi);
    out.oiCount.push(count);

    let change: number | null = null;
    for (const i of oiLegs) {
      const cur = oiAt(i, t);
      const prev = oiAt(i, t - bucketMs);
      if (cur === null || prev === null) continue;
      change = (change ?? 0) + (cur - prev);
    }
    out.oiChange.push(change);

    let cvd: number | null = null;
    let minutes = 0;
    for (const i of flowExpected) {
      const b = byLeg[i]!.get(t);
      if (!b || b.flowVolume === null || b.flowBuyVolume === null) continue;
      cvd = (cvd ?? 0) + cvdOf(b.flowBuyVolume, b.flowVolume) * mult(i);
      minutes += b.flowMinutes;
    }
    const elapsed = Math.max(1, Math.min(bucketMs, now - t) / MINUTE);
    const expectedMinutes = Math.floor(elapsed) * flowExpected.length;
    out.cvdDelta.push(cvd);
    out.flowCoverage.push(expectedMinutes > 0 ? Math.min(1, minutes / expectedMinutes) : 0);

    if (single) {
      const b = byLeg[0]!.get(t);
      out.funding.push(b?.fundingRate === null || b?.fundingRate === undefined ? null : b.fundingRate * 100);
      out.fundingIntervalHours.push(b?.fundingIntervalHours ?? null);
      out.longShare.push(b?.longShare === null || b?.longShare === undefined ? null : b.longShare * 100);
      out.topLongShare.push(
        b?.topLongShare === null || b?.topLongShare === undefined ? null : b.topLongShare * 100,
      );
      continue;
    }
    const rates: number[] = [];
    const shares: number[] = [];
    const tops: number[] = [];
    for (const m of byLeg) {
      const b = m.get(t);
      if (!b) continue;
      if (b.fundingRate !== null && b.fundingIntervalHours !== null) {
        const r = funding24h(b.fundingRate, b.fundingIntervalHours);
        if (r !== null) rates.push(r * 100);
      }
      if (b.longShare !== null) shares.push(b.longShare * 100);
      if (b.topLongShare !== null) tops.push(b.topLongShare * 100);
    }
    out.funding.push(median(rates));
    out.fundingIntervalHours.push(null);
    out.longShare.push(median(shares));
    out.topLongShare.push(median(tops));
  }
  return out;
}

/** Start of the bucket of length `bucketMs`, aligned to `origin`, that contains `ts`. */
export function bucketOf(ts: number, origin: number, bucketMs: number): number {
  return origin + Math.floor((ts - origin) / bucketMs) * bucketMs;
}
