import { median } from './basic.js';

/** One stored minute of an instrument (Stage 7, 2B backtest). Missing values are null. */
export interface BacktestMinute {
  ts: number;
  last: number | null;
  mark: number | null;
  bid: number | null;
  ask: number | null;
}

export interface FairPriceEpisode {
  startTs: number;
  endTs: number;
  direction: 'LONG' | 'SHORT';
  /** Deviation (last − mark) / mark × 100 when it opened. */
  entryDeviationPct: number;
  /** Largest |deviation| while it lasted, signed. */
  peakDeviationPct: number;
  /** Entry price: the ask (LONG) / bid (SHORT) when stored, else the last price (proxy). */
  entryPrice: number;
  entryFromBook: boolean;
  /**
   * Return in the signal's direction after each horizon (minutes), percent, exiting at the bid
   * (LONG) / ask (SHORT) of that minute when stored, else its last price. Null when that minute
   * is missing: never interpolated.
   */
  forward: Record<number, number | null>;
  /** Minutes until |deviation| fell below half the entry deviation; null if not within the data. */
  minutesToHalf: number | null;
}

export interface BacktestOptions {
  minDeviationPct: number;
  /** Book edge vs mark required when bid/ask are stored (null = not required). */
  minExecutableEdgePct: number | null;
  /** An episode ends when |deviation| drops below this share of the threshold (resolveRatio). */
  resolveRatio: number;
  horizonsMin: readonly number[];
}

const MINUTE = 60_000;

/**
 * Replays the Fair Price threshold over an instrument's stored minutes (sorted by time) and lists
 * the episodes it would have opened, with what happened next. A gap in the data ends an episode.
 */
export function fairPriceEpisodes(
  minutes: readonly BacktestMinute[],
  o: BacktestOptions,
): FairPriceEpisode[] {
  const byTs = new Map(minutes.map((m) => [m.ts, m]));
  const dev = (m: BacktestMinute) =>
    m.last !== null && m.mark !== null && m.mark > 0 ? ((m.last - m.mark) / m.mark) * 100 : null;
  const out: FairPriceEpisode[] = [];
  let open: FairPriceEpisode | null = null;
  let prevTs = -Infinity;
  for (const m of minutes) {
    const d = dev(m);
    if (
      open &&
      (d === null ||
        m.ts - prevTs > MINUTE ||
        Math.sign(d) !== Math.sign(open.entryDeviationPct) ||
        Math.abs(d) < o.minDeviationPct * o.resolveRatio)
    ) {
      out.push(open);
      open = null;
    }
    prevTs = m.ts;
    if (d === null) continue;
    if (open) {
      open.endTs = m.ts;
      if (Math.abs(d) > Math.abs(open.peakDeviationPct)) open.peakDeviationPct = d;
      continue;
    }
    if (Math.abs(d) < o.minDeviationPct || o.minDeviationPct <= 0) continue;
    const direction = d < 0 ? 'LONG' : 'SHORT';
    const book = direction === 'LONG' ? m.ask : m.bid;
    if (o.minExecutableEdgePct !== null && book !== null) {
      const edge =
        direction === 'LONG' ? ((m.mark! - book) / m.mark!) * 100 : ((book - m.mark!) / m.mark!) * 100;
      if (edge < o.minExecutableEdgePct) continue;
    }
    const entryPrice = book ?? m.last!;
    const forward: Record<number, number | null> = {};
    for (const h of o.horizonsMin) {
      const x = byTs.get(m.ts + h * MINUTE);
      const exit = x ? ((direction === 'LONG' ? x.bid : x.ask) ?? x.last) : null;
      forward[h] =
        exit === null
          ? null
          : direction === 'LONG'
            ? ((exit - entryPrice) / entryPrice) * 100
            : ((entryPrice - exit) / entryPrice) * 100;
    }
    let minutesToHalf: number | null = null;
    for (let t = m.ts + MINUTE; byTs.has(t); t += MINUTE) {
      const dt = dev(byTs.get(t)!);
      if (dt === null) break;
      if (Math.abs(dt) < Math.abs(d) / 2) {
        minutesToHalf = (t - m.ts) / MINUTE;
        break;
      }
    }
    open = {
      startTs: m.ts,
      endTs: m.ts,
      direction,
      entryDeviationPct: d,
      peakDeviationPct: d,
      entryPrice,
      entryFromBook: book !== null,
      forward,
      minutesToHalf,
    };
  }
  if (open) out.push(open);
  return out;
}

export interface BacktestSummary {
  episodes: number;
  fromBook: number;
  /** Per horizon: median return, share above zero, number with data. */
  horizons: Record<number, { median: number | null; positive: number | null; n: number }>;
  medianMinutesToHalf: number | null;
  medianDurationMin: number | null;
}

export function summarizeEpisodes(
  episodes: readonly FairPriceEpisode[],
  horizonsMin: readonly number[],
): BacktestSummary {
  const horizons: BacktestSummary['horizons'] = {};
  for (const h of horizonsMin) {
    const xs = episodes.map((e) => e.forward[h]).filter((x): x is number => x !== null && x !== undefined);
    horizons[h] = {
      median: median(xs),
      positive: xs.length ? xs.filter((x) => x > 0).length / xs.length : null,
      n: xs.length,
    };
  }
  const halves = episodes.map((e) => e.minutesToHalf).filter((x): x is number => x !== null);
  return {
    episodes: episodes.length,
    fromBook: episodes.filter((e) => e.entryFromBook).length,
    horizons,
    medianMinutesToHalf: median(halves),
    medianDurationMin: median(episodes.map((e) => (e.endTs - e.startTs) / MINUTE + 1)),
  };
}
