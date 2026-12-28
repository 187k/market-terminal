import { mean, median } from './basic.js';
import { levelHit, type Side } from './sim.js';

/**
 * Stage 8, phase 3: statistics of the demo trades. Trades opened close together react to the same
 * market move, so they are grouped into clusters and the uncertainty is taken over clusters, not over
 * trades. Everything random is seeded, so the same trades always give the same figures.
 */

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** Small seeded generator (mulberry32): numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Holding horizon used for clusters: at least one hour, at most a day. */
export const clusterHorizon = (horizonMs: number): number => Math.min(24 * HOUR, Math.max(HOUR, horizonMs));

/**
 * Cluster number of each trade: a cluster holds the trades opened within the horizon of its first one.
 * The order of the input does not matter.
 */
export function clusterIds(openedAt: readonly number[], horizonMs: number): number[] {
  const span = clusterHorizon(horizonMs);
  const order = openedAt.map((t, i) => ({ t, i })).sort((a, b) => a.t - b.t);
  const out = new Array<number>(openedAt.length).fill(0);
  let id = -1;
  let start = Number.NEGATIVE_INFINITY;
  for (const { t, i } of order) {
    if (t - start > span) {
      id++;
      start = t;
    }
    out[i] = id;
  }
  return out;
}

export interface MeanEstimate {
  mean: number;
  /** 90 % interval; its lower end is the one-sided 95 % bound. Null with fewer than two clusters. */
  low: number | null;
  high: number | null;
  /** One-sided: chance of a mean this good if the true mean were not above zero. */
  pValue: number | null;
}

/** Mean per trade with a bootstrap over whole clusters. */
export function clusterMean(
  values: readonly number[],
  clusters: readonly number[],
  options: { draws?: number; seed?: number } = {},
): MeanEstimate | null {
  if (values.length === 0) return null;
  const sums = new Map<number, { sum: number; n: number }>();
  values.forEach((v, i) => {
    const c = sums.get(clusters[i]!) ?? { sum: 0, n: 0 };
    c.sum += v;
    c.n++;
    sums.set(clusters[i]!, c);
  });
  const groups = [...sums.values()];
  const total = mean(values)!;
  if (groups.length < 2) return { mean: total, low: null, high: null, pValue: null };
  const draws = options.draws ?? 2_000;
  const random = seededRandom(options.seed ?? 1);
  const means = new Float64Array(draws);
  let notAbove = 0;
  for (let d = 0; d < draws; d++) {
    let sum = 0;
    let n = 0;
    for (let k = 0; k < groups.length; k++) {
      const g = groups[Math.floor(random() * groups.length)]!;
      sum += g.sum;
      n += g.n;
    }
    means[d] = sum / n;
    if (means[d]! <= 0) notAbove++;
  }
  means.sort();
  const at = (q: number) => means[Math.min(draws - 1, Math.max(0, Math.floor(q * draws)))]!;
  return { mean: total, low: at(0.05), high: at(0.95), pValue: (notAbove + 1) / (draws + 1) };
}

/** Holm's step-down adjustment: p-values that keep the error over all tests together. */
export function holm(pValues: readonly (number | null)[]): (number | null)[] {
  const known = pValues.map((p, i) => ({ p, i })).filter((x): x is { p: number; i: number } => x.p !== null);
  known.sort((a, b) => a.p - b.p);
  const out: (number | null)[] = pValues.map(() => null);
  let running = 0;
  known.forEach(({ p, i }, k) => {
    running = Math.max(running, Math.min(1, p * (known.length - k)));
    out[i] = running;
  });
  return out;
}

export interface StatTrade {
  openedAt: number;
  closedAt: number;
  net: number;
  gross: number;
  slippage: number;
  fees: number;
  funding: number;
  mfePct: number;
  maePct: number;
}

export interface TradeSummary {
  trades: number;
  clusters: number;
  net: number;
  mean: MeanEstimate | null;
  median: number | null;
  winRate: number | null;
  /** Gains ÷ losses; null without a loss. */
  profitFactor: number | null;
  /** Largest fall of the closed result from its high, percent of the start balance. */
  drawdownPct: number;
  /** Parts of the result: price at mid prices, fees, slippage (both as costs) and funding. */
  price: number;
  fees: number;
  slippage: number;
  funding: number;
  medianMfePct: number | null;
  medianMaePct: number | null;
}

export function maxDrawdownPct(
  trades: readonly Pick<StatTrade, 'closedAt' | 'net'>[],
  start: number,
): number {
  let value = 0;
  let high = 0;
  let worst = 0;
  for (const t of [...trades].sort((a, b) => a.closedAt - b.closedAt)) {
    value += t.net;
    high = Math.max(high, value);
    worst = Math.max(worst, high - value);
  }
  return (worst / start) * 100;
}

export function summarizeTrades(
  trades: readonly StatTrade[],
  horizonMs: number,
  startBalance: number,
  seed = 1,
): TradeSummary {
  const nets = trades.map((t) => t.net);
  const ids = clusterIds(
    trades.map((t) => t.openedAt),
    horizonMs,
  );
  const total = (f: (t: StatTrade) => number) => trades.reduce((n, t) => n + f(t), 0);
  const gains = nets.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const losses = -nets.filter((v) => v < 0).reduce((a, b) => a + b, 0);
  return {
    trades: trades.length,
    clusters: new Set(ids).size,
    net: total((t) => t.net),
    mean: clusterMean(nets, ids, { seed }),
    median: median(nets),
    winRate: nets.length ? nets.filter((v) => v > 0).length / nets.length : null,
    profitFactor: losses > 0 ? gains / losses : null,
    drawdownPct: maxDrawdownPct(trades, startBalance),
    price: total((t) => t.gross + t.slippage),
    fees: total((t) => t.fees),
    slippage: total((t) => t.slippage),
    funding: total((t) => t.funding),
    medianMfePct: median(trades.map((t) => t.mfePct)),
    medianMaePct: median(trades.map((t) => t.maePct)),
  };
}

// --- Controls -----------------------------------------------------------------------------------

export interface ControlCandle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ControlLeg {
  side: Side;
  /** Notional relative to the first leg (1 for the first). */
  weight: number;
  candles: readonly ControlCandle[];
  feeRate: number;
  /** Slippage against the mid price of both fills together, percent. */
  slippagePct: number;
  funding: readonly { at: number; rate: number }[];
}

export interface ControlResult {
  entryAt: number;
  exitAt: number;
  reason: 'stop' | 'target' | 'time';
  /** Net result after fees, slippage and funding, percent of the first leg's notional. */
  netPct: number;
}

/** The first candle that opens at or after a time (within a few minutes); its open is the price then. */
function candleAt(candles: readonly ControlCandle[], at: number, toleranceMs: number): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid]!.openTime < at) lo = mid + 1;
    else hi = mid;
  }
  return lo < candles.length && candles[lo]!.openTime - at <= toleranceMs ? lo : -1;
}

/**
 * A trade recomputed on one-minute candles alone. Real trades, random entries, late and flipped ones
 * all go through this same function, so they can be compared: entry at the open of the next minute, a
 * stop at the worst price of its minute, the target at its price, the time limit at the next open. The
 * stop and target belong to the first leg. Null when candles are missing at the entry or the exit.
 */
export function controlTrade(
  legs: readonly ControlLeg[],
  x: { entryAt: number; holdMs: number; stopPct: number | null; targetPct: number | null },
  toleranceMs = 10 * MINUTE,
): ControlResult | null {
  const first = legs[0];
  if (!first) return null;
  const starts = legs.map((l) => candleAt(l.candles, x.entryAt, toleranceMs));
  if (starts.includes(-1)) return null;
  const entry = first.candles[starts[0]!]!.open;
  const level = (pct: number | null, dir: 1 | -1) =>
    pct === null ? null : entry * (1 + (dir * first.side * pct) / 100);
  const stop = level(x.stopPct, -1);
  const target = level(x.targetPct, 1);
  const end = x.entryAt + x.holdMs;
  let exitAt = 0;
  let price = 0;
  let reason: ControlResult['reason'] | null = null;
  for (let i = starts[0]!; i < first.candles.length; i++) {
    const c = first.candles[i]!;
    if (c.openTime >= end) {
      if (c.openTime - end > toleranceMs) return null;
      [exitAt, price, reason] = [c.openTime, c.open, 'time'];
      break;
    }
    const hit = levelHit(first.side, c.low, c.high, stop, target);
    if (hit) {
      [exitAt, reason] = [c.openTime + MINUTE, hit];
      price = hit === 'target' ? target! : first.side === 1 ? c.low : c.high;
      break;
    }
  }
  if (reason === null) return null;
  let net = 0;
  for (const [i, l] of legs.entries()) {
    const from = l.candles[starts[i]!]!.open;
    let to = price;
    if (i > 0) {
      const j = candleAt(l.candles, exitAt, toleranceMs);
      if (j === -1) return null;
      to = l.candles[j]!.open;
    }
    const move = l.side * (to / from - 1) * 100;
    const costs = l.feeRate * (1 + to / from) * 100 + l.slippagePct;
    const paid = l.funding
      .filter((f) => f.at > x.entryAt && f.at <= exitAt)
      .reduce((n, f) => n + l.side * f.rate * 100, 0);
    net += l.weight * (move - costs - paid);
  }
  return { entryAt: x.entryAt, exitAt, reason, netPct: net };
}

/** Start of the UTC calendar week (Monday) a moment belongs to. */
export function weekStart(at: number): number {
  const day = Math.floor(at / 86_400_000);
  // 1970-01-01 was a Thursday.
  return (day - ((day + 3) % 7)) * 86_400_000;
}

/** Distinct random minutes in [from, to), at least `minGapMs` away from every signal. */
export function randomMoments(x: {
  from: number;
  to: number;
  signals: readonly number[];
  minGapMs: number;
  count: number;
  seed: number;
}): number[] {
  const random = seededRandom(x.seed);
  const minutes = Math.floor((x.to - x.from) / MINUTE);
  const out = new Set<number>();
  // Dense signals can leave few or no free minutes, so the number of tries is limited.
  for (let tries = 0; tries < x.count * 200 && out.size < x.count; tries++) {
    const t = x.from + Math.floor(random() * minutes) * MINUTE;
    if (!x.signals.some((s) => Math.abs(s - t) < x.minGapMs)) out.add(t);
  }
  return [...out].sort((a, b) => a - b);
}

// --- Verdict ------------------------------------------------------------------------------------

export const VERDICT_RULES = {
  minTrades: 50,
  minClusters: 20,
  maxP: 0.05,
  maxDrawdownPct: 10,
  maxFailedShare: 0.05,
  minPositiveThirds: 2,
} as const;

export type Verdict = 'insufficient_data' | 'failed' | 'passed';

export interface VerdictInput {
  /** Only `confirmation` can pass or fail; before it the rules may still be dropped or kept. */
  stage: 'exploration' | 'confirmation';
  /** Main delay (30 s), trades opened since the stage began and with a final result. */
  trades: number;
  clusters: number;
  /** p-value of the mean after Holm's adjustment over the variants in confirmation. */
  adjustedP: number | null;
  /** Lower bound of "better than its control" (random entries; unselected carry for group A). */
  controlLow: number | null;
  /** Difference of the means against entering one hour later; null for group A. */
  lateDiff: number | null;
  needsLate: boolean;
  /** Net result in each third of the period. */
  thirds: readonly number[];
  /** Mean at the 5-minute delay. */
  slowMean: number | null;
  drawdownPct: number;
  failedShare: number;
  assumedFees: number;
}

export interface VerdictCheck {
  id: 'stage' | 'sample' | 'mean' | 'control' | 'late' | 'thirds' | 'delay' | 'drawdown' | 'failed' | 'fees';
  /** Null = cannot be judged yet. */
  ok: boolean | null;
}

/**
 * The verdict of a variant. `passed` needs everything at once. `failed` needs a full sample in
 * confirmation and a condition that is really broken; what is only missing (controls not computed yet,
 * assumed fees) leaves it at `insufficient_data`.
 */
export function judge(x: VerdictInput): { verdict: Verdict; checks: VerdictCheck[] } {
  const R = VERDICT_RULES;
  const enough = x.trades >= R.minTrades && x.clusters >= R.minClusters;
  const checks: VerdictCheck[] = [
    { id: 'stage', ok: x.stage === 'confirmation' ? true : null },
    { id: 'sample', ok: enough ? true : null },
    { id: 'mean', ok: x.adjustedP === null ? null : x.adjustedP <= R.maxP },
    { id: 'control', ok: x.controlLow === null ? null : x.controlLow > 0 },
    ...(x.needsLate ? [{ id: 'late' as const, ok: x.lateDiff === null ? null : x.lateDiff > 0 }] : []),
    { id: 'thirds', ok: x.trades === 0 ? null : x.thirds.filter((t) => t > 0).length >= R.minPositiveThirds },
    { id: 'delay', ok: x.slowMean === null ? null : x.slowMean > 0 },
    // Without a finished trade these say nothing yet.
    { id: 'drawdown', ok: x.trades === 0 ? null : x.drawdownPct <= R.maxDrawdownPct },
    { id: 'failed', ok: x.trades === 0 && x.failedShare === 0 ? null : x.failedShare <= R.maxFailedShare },
    { id: 'fees', ok: x.trades > 0 && x.assumedFees === 0 ? true : null },
  ];
  if (x.stage !== 'confirmation' || !enough) return { verdict: 'insufficient_data', checks };
  if (checks.some((c) => c.ok === false)) return { verdict: 'failed', checks };
  return { verdict: checks.every((c) => c.ok) ? 'passed' : 'insufficient_data', checks };
}

/** Sum of the values in each of three equal parts of [from, to]. */
export function thirdsOf(
  trades: readonly Pick<StatTrade, 'openedAt' | 'net'>[],
  from: number,
  to: number,
): number[] {
  const out = [0, 0, 0];
  const span = Math.max(1, to - from);
  for (const t of trades)
    out[Math.min(2, Math.max(0, Math.floor(((t.openedAt - from) / span) * 3)))]! += t.net;
  return out;
}
