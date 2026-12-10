import { pctDiff } from './basic.js';

export type Direction = 'LONG' | 'SHORT';

export interface FairPriceInput {
  last: number;
  mark: number;
  index: number | null;
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
}

export interface FairPriceMetrics {
  /** (last − mark) / mark × 100, the specified deviation. */
  deviationPct: number;
  /** Market below fair → LONG, above → SHORT. An analytical signal, not a recommendation. */
  direction: Direction;
  /**
   * What can actually be traded now, relative to the mark: for LONG (mark − ask) / mark × 100,
   * for SHORT (bid − mark) / mark × 100. Positive = the book still offers the deviation.
   */
  executableEdgePct: number | null;
  /** (mark − index) / index × 100. */
  fairVsIndexPct: number | null;
  /** (ask − bid) / mid × 100. */
  spreadPct: number | null;
  /** Notional at the best level on the side you would take (ask for LONG, bid for SHORT), quote currency. */
  topOfBookUsd: number | null;
}

/**
 * Fair-price deviation as specified for bot #1 plus the figures that tell whether it is
 * tradable. Returns null when the deviation is undefined (zero or invalid mark).
 */
export function fairPriceMetrics(x: FairPriceInput): FairPriceMetrics | null {
  const deviationPct = pctDiff(x.last, x.mark);
  if (deviationPct === null) return null;
  const direction: Direction = deviationPct < 0 ? 'LONG' : 'SHORT';
  let executableEdgePct: number | null = null;
  if (direction === 'LONG' && x.ask !== null) executableEdgePct = ((x.mark - x.ask) / x.mark) * 100;
  if (direction === 'SHORT' && x.bid !== null) executableEdgePct = ((x.bid - x.mark) / x.mark) * 100;
  const mid = x.bid !== null && x.ask !== null ? (x.bid + x.ask) / 2 : null;
  const spreadPct = mid !== null && mid > 0 ? ((x.ask! - x.bid!) / mid) * 100 : null;
  const side = direction === 'LONG' ? [x.ask, x.askSize] : [x.bid, x.bidSize];
  const topOfBookUsd = side[0] !== null && side[1] !== null ? side[0]! * side[1]! : null;
  return {
    deviationPct,
    direction,
    executableEdgePct,
    fairVsIndexPct: x.index === null ? null : pctDiff(x.mark, x.index),
    spreadPct,
    topOfBookUsd,
  };
}

// --- Stage 7, Phase 2B: executable premium and cross-exchange consensus ------------------------

/**
 * Executable premium vs the mark, percent: what you would pay over the mark to buy now (ask) and
 * receive over it to sell now (bid). LONG looks at the ask (negative = below fair), SHORT at the bid.
 */
export function executablePremium(
  mark: number,
  bid: number | null,
  ask: number | null,
): { askPct: number | null; bidPct: number | null } {
  if (!(mark > 0)) return { askPct: null, bidPct: null };
  return {
    askPct: ask !== null && ask > 0 ? ((ask - mark) / mark) * 100 : null,
    bidPct: bid !== null && bid > 0 ? ((bid - mark) / mark) * 100 : null,
  };
}

/** Weighted median: the value where the cumulative weight (sorted by value) reaches half. */
export function weightedMedian(points: readonly { value: number; weight: number }[]): number | null {
  const xs = points.filter((p) => Number.isFinite(p.value) && p.weight > 0).sort((a, b) => a.value - b.value);
  if (xs.length === 0) return null;
  const total = xs.reduce((s, p) => s + p.weight, 0);
  let acc = 0;
  for (let i = 0; i < xs.length; i++) {
    acc += xs[i]!.weight;
    // Exactly half: midway between this value and the next (the unweighted median of two).
    if (Math.abs(acc - total / 2) < total * 1e-12 && i + 1 < xs.length)
      return (xs[i]!.value + xs[i + 1]!.value) / 2;
    if (acc > total / 2) return xs[i]!.value;
  }
  return xs[xs.length - 1]!.value;
}

/** One venue's quote for the consensus, already normalised to the same unit and quote currency. */
export interface ConsensusQuote {
  key: string;
  bid: number;
  ask: number;
  /** Best-level depth, quote currency: (bid × bidSize + ask × askSize) / 2. */
  depthUsd: number;
}

/**
 * Cross-exchange consensus price: the depth-weighted median of the venues' mid prices. With
 * `exclude`, that venue is left out (leave-one-out), so a venue is compared with the others and
 * the deepest book cannot become the consensus it is measured against. Null with fewer than
 * `minVenues` venues.
 */
export function consensusPrice(
  quotes: readonly ConsensusQuote[],
  minVenues: number,
  exclude?: string,
): { price: number; venues: number } | null {
  const used = quotes.filter((q) => q.key !== exclude && q.bid > 0 && q.ask >= q.bid && q.depthUsd > 0);
  if (used.length < Math.max(1, minVenues)) return null;
  const price = weightedMedian(used.map((q) => ({ value: (q.bid + q.ask) / 2, weight: q.depthUsd })));
  return price === null ? null : { price, venues: used.length };
}

/**
 * A venue's executable price vs the consensus, percent: for LONG how far its ask is below the
 * consensus (positive = cheaper), for SHORT how far its bid is above it (positive = dearer).
 */
export function consensusEdge(
  bid: number,
  ask: number,
  consensus: number,
): { longPct: number; shortPct: number } {
  return { longPct: ((consensus - ask) / consensus) * 100, shortPct: ((bid - consensus) / consensus) * 100 };
}
