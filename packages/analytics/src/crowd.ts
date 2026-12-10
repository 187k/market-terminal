import { medianMad, robustZ, type ZScore } from './baseline.js';

/**
 * Crowd positioning (Stage 7, Phase 3, Bot 12): how far the exchange's long/short figures are from
 * what is usual for that coin, and whether the top traders lean differently from everyone else.
 * Shares are long fractions 0–1.
 */

/** z-score of the newest value against the earlier ones (the newest excluded from its own baseline). */
export function latestZ(series: readonly number[], minSamples: number): ZScore {
  if (series.length === 0) return { available: false, reason: 'warming_up' };
  const last = series[series.length - 1]!;
  return robustZ(last, medianMad(series.slice(0, -1)), minSamples);
}

/** Top traders' long share minus all accounts' long share, per aligned point (by time). */
export function shareDivergence(
  top: readonly { ts: number; longShare: number }[],
  accounts: readonly { ts: number; longShare: number }[],
): { ts: number; value: number }[] {
  const byTs = new Map(accounts.map((a) => [a.ts, a.longShare]));
  const out: { ts: number; value: number }[] = [];
  for (const t of top) {
    const a = byTs.get(t.ts);
    if (a !== undefined) out.push({ ts: t.ts, value: t.longShare - a });
  }
  return out;
}

/** Which side is crowded given the accounts z-score, funding and OI change, or null. */
export function crowdedSide(x: {
  z: number;
  zThreshold: number;
  funding24h: number | null;
  minFunding24h: number;
  oiChangePct: number | null;
  minOiRisePct: number;
}): 'long' | 'short' | null {
  if (x.funding24h === null || x.oiChangePct === null || x.oiChangePct < x.minOiRisePct) return null;
  if (x.z >= x.zThreshold && x.funding24h >= x.minFunding24h) return 'long';
  if (x.z <= -x.zThreshold && x.funding24h <= -x.minFunding24h) return 'short';
  return null;
}
