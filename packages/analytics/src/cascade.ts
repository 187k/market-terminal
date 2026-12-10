/**
 * Liquidation cascades (Stage 7, Phase 3, Bot 6): forced closes of one side, summed across
 * exchanges in a rolling window, with open interest falling and the price moving against the
 * liquidated side. Values in the quote currency (USDT; Hyperliquid publishes none).
 */

export type LiqSide = 'long' | 'short';

export interface LiqEvent {
  ts: number;
  exchange: string;
  side: LiqSide;
  /** price × size, quote currency. */
  notional: number;
}

export interface LiqTotals {
  long: number;
  short: number;
  count: number;
  byExchange: Map<string, { long: number; short: number; count: number }>;
}

/** Sums the events with ts in [from, to) by side and exchange. */
export function liquidationTotals(events: readonly LiqEvent[], from: number, to: number): LiqTotals {
  const out: LiqTotals = { long: 0, short: 0, count: 0, byExchange: new Map() };
  for (const e of events) {
    if (e.ts < from || e.ts >= to || !(e.notional > 0)) continue;
    out[e.side] += e.notional;
    out.count++;
    const x = out.byExchange.get(e.exchange) ?? { long: 0, short: 0, count: 0 };
    x[e.side] += e.notional;
    x.count++;
    out.byExchange.set(e.exchange, x);
  }
  return out;
}

/** One side's total per minute over [from, to), oldest first (a minute without events is 0). */
export function perMinute(events: readonly LiqEvent[], side: LiqSide, from: number, to: number): number[] {
  const n = Math.max(0, Math.ceil((to - from) / 60_000));
  const out = new Array<number>(n).fill(0);
  for (const e of events) {
    if (e.side !== side || e.ts < from || e.ts >= to) continue;
    out[Math.floor((e.ts - from) / 60_000)]! += e.notional;
  }
  return out;
}

/**
 * Liquidation totals are heavy-tailed and mostly zero, so their baseline is taken on
 * log10(1 + USD): a z-score then reads "how many robust deviations above the usual order of size".
 */
export const liqScale = (usd: number): number => Math.log10(1 + Math.max(0, usd));

/** The price direction that liquidates a side: longs are liquidated as the price falls. */
export const pushesPrice = (side: LiqSide): 1 | -1 => (side === 'long' ? -1 : 1);

/**
 * A cascade is exhausting when, after a peak, the side's liquidations in the recent minutes fell
 * below `ratio` × the peak minute and the price barely moved over those minutes.
 */
export function cascadeExhausted(x: {
  peakPerMinute: number;
  recentPerMinute: readonly number[];
  ratio: number;
  recentMovePct: number | null;
  stableMovePct: number;
}): boolean {
  if (!(x.peakPerMinute > 0) || x.recentPerMinute.length === 0 || x.recentMovePct === null) return false;
  const quiet = x.recentPerMinute.every((v) => v < x.ratio * x.peakPerMinute);
  return quiet && Math.abs(x.recentMovePct) <= x.stableMovePct;
}
