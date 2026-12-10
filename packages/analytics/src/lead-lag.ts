// Stage 7, Phase 4.4 (Bot 11): which venue moves first. Inputs are mid prices with event times
// (exchange time, or receive time minus the venue's measured feed delay), oldest first.

import { median } from './basic.js';

export interface MidSample {
  t: number;
  mid: number;
}

/** The last sample at or before `t`; null when every sample is newer. */
export function midAt(samples: readonly MidSample[], t: number): MidSample | null {
  let lo = 0;
  let hi = samples.length - 1;
  let found: MidSample | null = null;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (samples[m]!.t <= t) {
      found = samples[m]!;
      lo = m + 1;
    } else hi = m - 1;
  }
  return found;
}

/** Move of the mid from the value at `from` to the last sample, percent; null without both. */
export function moveSince(samples: readonly MidSample[], from: number): number | null {
  const ref = midAt(samples, from);
  const last = samples[samples.length - 1];
  if (!ref || !last || last.t <= from || !(ref.mid > 0)) return null;
  return ((last.mid - ref.mid) / ref.mid) * 100;
}

/**
 * First time after `from` the mid had moved at least `thresholdPct` in `dir` from `ref`; null when it
 * has not (yet). Resolution is the sampling of the input.
 */
export function firstCrossing(
  samples: readonly MidSample[],
  from: number,
  ref: number,
  dir: 1 | -1,
  thresholdPct: number,
): number | null {
  if (!(ref > 0)) return null;
  for (const s of samples) {
    if (s.t <= from) continue;
    if (((s.mid - ref) / ref) * 100 * dir >= thresholdPct) return s.t;
  }
  return null;
}

export interface VenueCrossing {
  exchange: string;
  /** First crossing time; null = did not move far enough. */
  crossAt: number | null;
}

/** Leader (earliest crossing) and every venue's delay behind it, ms; null without any crossing. */
export function leadOrder(
  venues: readonly VenueCrossing[],
): { leader: string; leaderAt: number; delays: Record<string, number | null> } | null {
  let leader: VenueCrossing | null = null;
  for (const v of venues) if (v.crossAt !== null && (!leader || v.crossAt < leader.crossAt!)) leader = v;
  if (!leader) return null;
  const delays: Record<string, number | null> = {};
  for (const v of venues) delays[v.exchange] = v.crossAt === null ? null : v.crossAt - leader.crossAt!;
  return { leader: leader.exchange, leaderAt: leader.crossAt!, delays };
}

export interface LeadLagMoveInput {
  leader: string;
  /** Delay per venue taking part; null = it never moved far enough within the window. */
  delays: Record<string, number | null>;
}

export interface LeadLagVenueStats {
  exchange: string;
  moves: number;
  led: number;
  /** Median delay behind the leader over the moves it followed (not led), ms. */
  medianDelayMs: number | null;
}

/** Per-venue statistics over a set of moves of one coin, most often leading first. */
export function leadLagStats(moves: readonly LeadLagMoveInput[]): LeadLagVenueStats[] {
  const by = new Map<string, { moves: number; led: number; delays: number[] }>();
  for (const m of moves)
    for (const [ex, d] of Object.entries(m.delays)) {
      const x = by.get(ex) ?? { moves: 0, led: 0, delays: [] };
      x.moves++;
      if (ex === m.leader) x.led++;
      else if (d !== null) x.delays.push(d);
      by.set(ex, x);
    }
  return [...by]
    .map(([exchange, x]) => ({ exchange, moves: x.moves, led: x.led, medianDelayMs: median(x.delays) }))
    .sort((a, b) => b.led / b.moves - a.led / a.moves || a.exchange.localeCompare(b.exchange));
}

export interface LeadLagMoveRecord {
  assetId: string;
  asset: string;
  leader: string;
  venues: readonly { exchange: string; delayMs: number | null }[];
}

/** leadLagStats per coin over stored moves (engine bot, Spread notes and the API share it). */
export function leadLagStatsByAsset(
  rows: readonly LeadLagMoveRecord[],
): Map<string, { asset: string; moves: number; venues: LeadLagVenueStats[] }> {
  const by = new Map<string, { asset: string; moves: LeadLagMoveInput[] }>();
  for (const r of rows) {
    const x = by.get(r.assetId) ?? { asset: r.asset, moves: [] };
    x.moves.push({
      leader: r.leader,
      delays: Object.fromEntries(r.venues.map((v) => [v.exchange, v.delayMs])),
    });
    by.set(r.assetId, x);
  }
  const out = new Map<string, { asset: string; moves: number; venues: LeadLagVenueStats[] }>();
  for (const [id, x] of by)
    out.set(id, { asset: x.asset, moves: x.moves.length, venues: leadLagStats(x.moves) });
  return out;
}
